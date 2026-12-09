import { allocateProportional } from "../../splitting/allocate-proportional";
import type { ItemSplit } from "../../splitting/types";
import type { TargetPackage, TargetPurchase } from "./parse";

/**
 * Matches Target purchases to bank charges and splits each charge into its items.
 *
 * How Target bills, from real data:
 *   - A store receipt is one charge for its grand total, posting a few days later.
 *   - An online order is charged as packages ship -- often one charge per package, but packages
 *     shipped together can be billed as one charge. The charges for an order always add up to its
 *     grand total. Target doesn't expose per-package amounts (discounts like Buy-2-Get-1 apply to
 *     specific items), so a package's share can only be estimated.
 *
 * So: a store receipt matches a charge of exactly its total. An online order matches the set of
 * charges that add up to exactly its total; each package is then assigned to one of those charges
 * by best fit of the estimated package amounts (and ship dates). Within a charge, its amount is
 * spread over its items in proportion to their prices, so the lines always sum to the charge.
 */

export interface TargetTxn {
	id: string;
	date: string; // ISO
	/** Cents, Actual's sign: negative = spend. */
	amount: number;
}

export type TargetRowStatus = "ready" | "single-item" | "ambiguous";

export interface TargetMatch {
	purchase: TargetPurchase;
	/** One entry per charge the purchase was billed as. */
	charges: { txn: TargetTxn; splits: ItemSplit[] }[];
	status: TargetRowStatus;
	detail: string | null;
}

export interface TargetPlan {
	matches: TargetMatch[];
	/** Purchases with no charge set that fits (not posted yet, paid another way, or already itemized). */
	unmatched: TargetPurchase[];
}

const STORE_POST_DAYS = 6;
const ONLINE_WINDOW_DAYS = 21;
const MAX_CHARGES_PER_ORDER = 6;
const MAX_PACKAGES_FOR_ASSIGNMENT = 9;

function daysBetween(a: string, b: string): number {
	const [ya, ma, da] = a.split("-").map(Number);
	const [yb, mb, db] = b.split("-").map(Number);
	return Math.round((Date.UTC(ya, ma - 1, da) - Date.UTC(yb, mb - 1, db)) / 86_400_000);
}

const lineBase = (l: TargetPackage["items"][number]) => (l.unitPriceCents ?? 0) * l.quantity;
const packageBase = (p: TargetPackage) => p.items.reduce((a, l) => a + lineBase(l), 0);

/** Spreads a charge (negative cents) over the items of the given packages, by price. */
export function splitCharge(amountCents: number, packages: TargetPackage[]): ItemSplit[] {
	const items = packages.flatMap((p) => p.items);
	if (items.length === 0) return [];
	const shares = allocateProportional(items.map(lineBase), amountCents);
	return items.map((l, i) => ({ title: l.quantity > 1 ? `${l.title} (x${l.quantity})` : l.title, amountCents: shares[i] }));
}

/** Each package's estimated share of the order total, in positive cents. */
function estimatePackages(purchase: TargetPurchase): number[] {
	return allocateProportional(purchase.packages.map(packageBase), purchase.grandTotalCents);
}

/** All index subsets of `pool` (size 1..maxSize) whose amounts sum to `target` (positive cents). */
function subsetsSumming(pool: TargetTxn[], target: number, maxSize: number): number[][] {
	const found: number[][] = [];
	const amounts = pool.map((t) => -t.amount);
	const walk = (start: number, size: number, sum: number, picked: number[]) => {
		if (Math.abs(sum - target) <= 1 && picked.length > 0) {
			found.push([...picked]);
			return;
		}
		if (size === maxSize || sum > target + 1 || found.length > 50) return;
		for (let i = start; i < pool.length; i++) {
			picked.push(i);
			walk(i + 1, size + 1, sum + amounts[i], picked);
			picked.pop();
		}
	};
	walk(0, 0, 0, []);
	return found;
}

interface Assignment {
	/** packageGroups[k] = indices of packages billed as charges[k]. */
	packageGroups: number[][];
	cost: number;
}

/**
 * Assigns every package to exactly one charge so that each charge gets at least one package,
 * minimizing the gap between each charge and its packages' estimated total; a charge posting
 * well before a package shipped is penalized.
 */
function assignPackages(purchase: TargetPurchase, charges: TargetTxn[]): Assignment[] {
	const pkgs = purchase.packages;
	const est = estimatePackages(purchase);
	const n = pkgs.length;
	const k = charges.length;
	if (k > n) return [];
	if (k === 1) return [{ packageGroups: [pkgs.map((_, i) => i)], cost: 0 }];
	if (n > MAX_PACKAGES_FOR_ASSIGNMENT) return [];

	const results: Assignment[] = [];
	const owner = new Array<number>(n).fill(0);
	const rec = (i: number) => {
		if (i === n) {
			const groups: number[][] = Array.from({ length: k }, () => []);
			owner.forEach((o, p) => groups[o].push(p));
			if (groups.some((g) => g.length === 0)) return;
			let cost = 0;
			groups.forEach((g, c) => {
				const total = g.reduce((a, p) => a + est[p], 0);
				cost += Math.abs(total + charges[c].amount); // amount is negative
				for (const p of g) {
					const ship = pkgs[p].shipDate;
					if (ship && daysBetween(charges[c].date, ship) < -1) cost += 500; // charged before it shipped
				}
			});
			results.push({ packageGroups: groups, cost });
			return;
		}
		for (let c = 0; c < k; c++) {
			owner[i] = c;
			rec(i + 1);
		}
	};
	rec(0);
	return results.sort((a, b) => a.cost - b.cost);
}

/** Two assignments that put the same items on the same charge amounts are the same split. */
function sameSplit(a: Assignment, b: Assignment, purchase: TargetPurchase): boolean {
	const key = (x: Assignment) =>
		x.packageGroups.map((g) => g.flatMap((p) => purchase.packages[p].items.map((l) => `${l.title}|${lineBase(l)}`)).sort().join(",")).join(";");
	return key(a) === key(b);
}

function matchStore(purchase: TargetPurchase, pool: TargetTxn[], used: Set<string>): TargetMatch | null {
	const fits = pool.filter((t) => {
		if (used.has(t.id) || Math.abs(-t.amount - purchase.grandTotalCents) > 1) return false;
		const d = daysBetween(t.date, purchase.placedDate);
		return d >= 0 && d <= STORE_POST_DAYS;
	});
	if (fits.length === 0) return null;
	fits.sort((a, b) => daysBetween(a.date, purchase.placedDate) - daysBetween(b.date, purchase.placedDate));
	const ambiguous = fits.length > 1 && daysBetween(fits[0].date, fits[1].date) === 0;
	const txn = fits[0];
	const splits = splitCharge(txn.amount, purchase.packages);
	if (!ambiguous) used.add(txn.id);
	return {
		purchase,
		charges: [{ txn, splits }],
		status: ambiguous ? "ambiguous" : splits.length > 1 ? "ready" : "single-item",
		detail: ambiguous ? `${fits.length} Target charges of this amount posted the same day; pick which one by hand` : null,
	};
}

function matchOnline(purchase: TargetPurchase, pool: TargetTxn[], used: Set<string>): TargetMatch | null {
	const window = pool.filter((t) => {
		if (used.has(t.id) || t.amount >= 0) return false;
		const d = daysBetween(t.date, purchase.placedDate);
		return d >= 0 && d <= ONLINE_WINDOW_DAYS;
	});
	const maxCharges = Math.min(MAX_CHARGES_PER_ORDER, Math.max(1, purchase.packages.length));
	const subsets = subsetsSumming(window, purchase.grandTotalCents, maxCharges);
	if (subsets.length === 0) return null;

	// Score each candidate charge set by how well the packages fit it.
	const scored = subsets
		.map((s) => {
			const charges = s.map((i) => window[i]).sort((a, b) => a.date.localeCompare(b.date) || a.amount - b.amount);
			const [best, second] = assignPackages(purchase, charges);
			return best ? { charges, best, second } : null;
		})
		.filter((x): x is NonNullable<typeof x> => x !== null)
		.sort((a, b) => a.best.cost - b.best.cost);
	if (scored.length === 0) return null;

	const top = scored[0];
	const setTie = scored.length > 1 && scored[1].best.cost === top.best.cost;
	const assignTie = top.second !== undefined && top.second.cost === top.best.cost && !sameSplit(top.best, top.second, purchase);
	const ambiguous = setTie || assignTie;

	const charges = top.charges.map((txn, c) => ({
		txn,
		splits: splitCharge(txn.amount, top.best.packageGroups[c].map((p) => purchase.packages[p])),
	}));
	if (!ambiguous) for (const c of top.charges) used.add(c.id);
	const itemCount = purchase.packages.reduce((a, p) => a + p.items.length, 0);
	return {
		purchase,
		charges,
		status: ambiguous ? "ambiguous" : itemCount > 1 || charges.length > 1 ? "ready" : "single-item",
		detail: setTie
			? "More than one set of Target charges adds up to this order; pick by hand"
			: assignTie
				? "The packages could be split across these charges more than one way; check the lines"
				: null,
	};
}

/**
 * `txns`: candidate Actual transactions (Target payee, not yet itemized). Store receipts are matched
 * first (exact, one charge each), then online orders oldest first, so each charge is used once.
 */
export function planTarget(purchases: TargetPurchase[], txns: TargetTxn[]): TargetPlan {
	const used = new Set<string>();
	const matches: TargetMatch[] = [];
	const unmatched: TargetPurchase[] = [];
	const ordered = [...purchases]
		.filter((p) => p.grandTotalCents > 0 && p.packages.length > 0)
		.sort((a, b) => (a.kind === b.kind ? a.placedDate.localeCompare(b.placedDate) : a.kind === "store" ? -1 : 1));
	for (const p of ordered) {
		const m = p.kind === "store" ? matchStore(p, txns, used) : matchOnline(p, txns, used);
		if (m) matches.push(m);
		else unmatched.push(p);
	}
	return { matches, unmatched };
}
