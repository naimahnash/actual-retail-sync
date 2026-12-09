/**
 * Normalizes Target's purchase-history API responses (api.target.com/post_orders/v1/...) into the
 * shape the Target planner needs. Two endpoints matter:
 *   - order details, for online orders (`/post_orders/v1/orders/{order_number}`): items with unit
 *     prices, grouped into packages; Target charges the card per shipment, so packages are what
 *     line up with bank charges.
 *   - store receipt details (`/post_orders/v1/store_orders/{receipt_id}` or similar): one receipt,
 *     one card charge.
 * The history (list) endpoints carry no item prices; they're only used to know what to fetch.
 */

export interface TargetLine {
	title: string;
	/** Price per unit in cents, after any per-item price adjustment Target shows; null if absent. */
	unitPriceCents: number | null;
	quantity: number;
	/** Returned later (a separate refund transaction); still part of the original charge. */
	refunded: boolean;
}

export interface TargetPackage {
	key: string;
	/** Local ISO date the package shipped / was picked up; null if not yet. */
	shipDate: string | null;
	items: TargetLine[];
}

export interface TargetPurchase {
	/** Online order number, or store receipt id. */
	id: string;
	kind: "online" | "store";
	/** Local ISO date (YYYY-MM-DD) it was placed / rung up. */
	placedDate: string;
	/** What the card was charged in total, in cents (positive). */
	grandTotalCents: number;
	packages: TargetPackage[];
	storeName: string | null;
}

/** A row from either history endpoint: enough to decide what to fetch details for. */
export interface TargetHistoryEntry {
	id: string;
	kind: "online" | "store";
	placedDate: string;
	grandTotalCents: number;
	/** Exchanges and $0 receipts never produce a charge worth itemizing. */
	itemizable: boolean;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Target HTML-escapes item descriptions ("Boys&#39; ... Cat &#38; Jack&#8482;"). */
export function decodeEntities(s: string): string {
	return s
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
		.replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m)
		.replace(/ /g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** "2026-12-02T14:21:44-06:00" (rung up in Central time) -> the date where the person is. */
export function localDate(iso: string, timeZone?: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) throw new Error(`bad Target date: ${iso}`);
	// en-CA formats as YYYY-MM-DD.
	return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

const toCents = (v: unknown): number | null => {
	const n = typeof v === "string" ? Number.parseFloat(v) : typeof v === "number" ? v : Number.NaN;
	return Number.isFinite(n) ? Math.round(n * 100) : null;
};

// Minimal shapes of the fields read; the responses carry far more.
interface ApiItem {
	description?: string;
	unit_price?: number | string;
	tcin?: string;
}
interface ApiLine {
	quantity?: number;
	original_quantity?: number;
	item?: ApiItem;
	grouping?: { key?: string };
	cancellation?: Record<string, unknown>;
}
interface ApiPackage {
	unique_key?: string;
	grouping_metadata?: { status?: string; status_date?: string };
	fulfillment?: { status?: { key?: string; date?: string }; fulfillment_dates?: { fulfilled_date?: string } };
	order_lines?: ApiLine[];
}

const CANCELED = new Set(["STAT_CANCELED", "STAT_CANCELLED"]);

function lineFrom(l: ApiLine): TargetLine {
	return {
		title: decodeEntities(l.item?.description ?? `Target item ${l.item?.tcin ?? ""}`.trim()),
		unitPriceCents: toCents(l.item?.unit_price),
		quantity: l.quantity ?? l.original_quantity ?? 1,
		refunded: (l.grouping?.key ?? "").startsWith("REFUND"),
	};
}

function packageFrom(p: ApiPackage, i: number, timeZone?: string): TargetPackage | null {
	const status = p.fulfillment?.status?.key ?? p.grouping_metadata?.status ?? "";
	if (CANCELED.has(status)) return null; // never charged
	const lines = (p.order_lines ?? []).filter((l) => !l.cancellation || Object.keys(l.cancellation).length === 0);
	if (lines.length === 0) return null;
	const shipped = p.fulfillment?.fulfillment_dates?.fulfilled_date ?? p.fulfillment?.status?.date ?? p.grouping_metadata?.status_date;
	return { key: p.unique_key ?? String(i), shipDate: shipped ? localDate(shipped, timeZone) : null, items: lines.map(lineFrom) };
}

interface ApiOrderDetails {
	order_number?: string;
	store_receipt_id?: string;
	order_date?: string;
	order_type?: string;
	summary?: { grand_total?: number | string };
	packages?: ApiPackage[];
	addresses?: { type?: string; first_name?: string }[];
}

/** Online order details (`order_number`) or a store receipt (`store_receipt_id`). */
export function parseTargetDetails(json: ApiOrderDetails, timeZone?: string): TargetPurchase {
	const kind = json.store_receipt_id ? "store" : "online";
	const id = json.store_receipt_id ?? json.order_number;
	if (!id || !json.order_date) throw new Error("not a Target order/receipt response");
	const grand = toCents(json.summary?.grand_total);
	if (grand === null) throw new Error(`Target ${kind} ${id} has no grand total`);
	const packages = (json.packages ?? []).map((p, i) => packageFrom(p, i, timeZone)).filter((p): p is TargetPackage => p !== null);
	const placedDate = localDate(json.order_date, timeZone);
	if (kind === "store") for (const p of packages) p.shipDate = placedDate;
	return {
		id,
		kind,
		placedDate,
		grandTotalCents: grand,
		packages,
		storeName: kind === "store" ? (json.addresses?.find((a) => a.type === "STORE")?.first_name ?? null) : null,
	};
}

interface ApiOnlineHistory {
	orders?: { order_number?: string; order_date?: string; summary?: { grand_total?: number | string } }[];
}
interface ApiStoreHistory {
	orders?: {
		store_receipt_id?: string;
		placed_date?: string;
		order_type?: string;
		summary?: { grand_total?: number | string };
	}[];
}

/** Either history page (`order_purchase_type=ONLINE` or `STORE`). */
export function parseTargetHistory(json: ApiOnlineHistory | ApiStoreHistory, timeZone?: string): TargetHistoryEntry[] {
	const out: TargetHistoryEntry[] = [];
	for (const o of json.orders ?? []) {
		const rec = o as Record<string, unknown> & { summary?: { grand_total?: number | string } };
		const isStore = typeof rec.store_receipt_id === "string";
		const id = (isStore ? rec.store_receipt_id : rec.order_number) as string | undefined;
		const date = (isStore ? rec.placed_date : rec.order_date) as string | undefined;
		const cents = toCents(rec.summary?.grand_total);
		if (!id || !date || cents === null) continue;
		out.push({
			id,
			kind: isStore ? "store" : "online",
			placedDate: localDate(date, timeZone),
			grandTotalCents: cents,
			itemizable: cents > 0 && rec.order_type !== "EXCHANGE",
		});
	}
	return out;
}
