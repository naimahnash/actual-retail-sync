import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeEntities, localDate, parseTargetDetails, parseTargetHistory, type TargetPurchase } from "../src/retailers/target/parse";
import { planTarget, splitCharge, type TargetTxn } from "../src/retailers/target/plan";
import { noterParentNotes } from "../src/sync/noter-tags";

// Real API responses with item names, product ids, order ids and personal details replaced
// (see fixtures/target). Prices and structure are untouched.
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, "fixtures/target", name), "utf8"));
const TZ = "America/Los_Angeles";

const sum = (xs: { amountCents: number }[]) => xs.reduce((a, s) => a + s.amountCents, 0);

describe("Target parsing", () => {
	it("decodes the HTML entities in item names", () => {
		expect(decodeEntities("Toddler Boys&#39; Jogger - Cat &#38; Jack&#8482; 20&#34;&#160;x")).toBe("Toddler Boys' Jogger - Cat & Jack™ 20\" x");
	});

	it("dates store purchases where the person is, not where Target's server is", () => {
		// Rung up 2:21pm Central = 12:21pm Pacific, same day; 11pm Central the night before would differ.
		expect(localDate("2026-12-02T14:21:44-06:00", TZ)).toBe("2026-12-02");
		expect(localDate("2026-11-25T01:30:00-06:00", TZ)).toBe("2026-11-24");
	});

	it("parses a store receipt: one package, priced items, the charged total", () => {
		const p = parseTargetDetails(fixture("store-receipt.json"), TZ);
		expect(p.kind).toBe("store");
		expect(p.grandTotalCents).toBe(2104);
		expect(p.placedDate).toBe("2026-12-02");
		expect(p.packages).toHaveLength(1);
		expect(p.packages[0].items.map((i) => i.unitPriceCents)).toEqual([500, 1000, 500]);
	});

	it("parses online order details into packages with ship dates", () => {
		const p = parseTargetDetails(fixture("online-order-details.json"), TZ);
		expect(p.kind).toBe("online");
		expect(p.grandTotalCents).toBe(4741);
		expect(p.packages.map((k) => k.shipDate)).toEqual(["2026-11-25", "2026-12-02", "2026-11-26"]);
		expect(p.packages[1].items[0]).toMatchObject({ unitPriceCents: 502, quantity: 2 });
	});

	it("lists both histories, marking exchanges and $0 receipts as not worth itemizing", () => {
		const online = parseTargetHistory(fixture("online-history.json"), TZ);
		expect(online).toHaveLength(10);
		expect(online.every((o) => o.kind === "online" && o.itemizable)).toBe(true);
		const store = parseTargetHistory(fixture("store-history.json"), TZ);
		expect(store.filter((s) => !s.itemizable).map((s) => s.grandTotalCents)).toEqual([0]);
	});
});

describe("Target matching", () => {
	it("matches a store receipt to the charge that posted the next day, lines summing exactly", () => {
		const receipt = parseTargetDetails(fixture("store-receipt.json"), TZ);
		const txns: TargetTxn[] = [
			{ id: "decoy", date: "2026-11-20", amount: -2104 }, // same amount, before the trip
			{ id: "t", date: "2026-12-03", amount: -2104 },
		];
		const { matches } = planTarget([receipt], txns);
		expect(matches[0].charges[0].txn.id).toBe("t");
		expect(sum(matches[0].charges[0].splits)).toBe(-2104);
		expect(matches[0].status).toBe("ready");
	});

	it("finds the per-shipment charges of an online order and which package each one was", () => {
		// The bank charges this order actually produced: one per package as it shipped.
		const order = parseTargetDetails(fixture("online-order-details.json"), TZ);
		const txns: TargetTxn[] = [
			{ id: "ship-1125", date: "2026-11-27", amount: -890 },
			{ id: "ship-1126", date: "2026-11-27", amount: -2899 },
			{ id: "ship-1202", date: "2026-12-02", amount: -952 },
			{ id: "unrelated", date: "2026-11-28", amount: -1513 },
		];
		const { matches, unmatched } = planTarget([order], txns);
		expect(unmatched).toEqual([]);
		const m = matches[0];
		expect(m.status).toBe("ready");
		const byTxn = Object.fromEntries(m.charges.map((c) => [c.txn.id, c.splits]));
		expect(Object.keys(byTxn).sort()).toEqual(["ship-1125", "ship-1126", "ship-1202"]);
		// $28.99 was the two-item package: split 9.86 / 19.13, exactly what Monarch's retail sync wrote.
		expect(byTxn["ship-1126"].map((s) => s.amountCents).sort((a, b) => a - b)).toEqual([-1913, -986]);
		expect(byTxn["ship-1202"]).toHaveLength(1);
		expect(byTxn["ship-1202"][0].title).toMatch(/\(x2\)$/);
		for (const c of m.charges) expect(sum(c.splits)).toBe(c.txn.amount);
	});

	it("handles two packages billed as one charge", () => {
		// Shaped like a real 5-package order billed as 4 charges (two packages shipped together).
		const pkg = (key: string, cents: number, shipDate: string) => ({
			key,
			shipDate,
			items: [{ title: key, unitPriceCents: cents, quantity: 1, refunded: false }],
		});
		const order: TargetPurchase = {
			id: "o2",
			kind: "online",
			placedDate: "2026-11-21",
			grandTotalCents: 5626,
			storeName: null,
			packages: [
				pkg("joggers", 1008, "2026-11-23"),
				pkg("shorts", 560, "2026-11-23"),
				pkg("pajamas", 466, "2026-11-24"),
				pkg("antiseptic", 280, "2026-11-22"),
				pkg("overnight-underwear", 2767, "2026-11-22"),
			],
		};
		const txns: TargetTxn[] = [
			{ id: "a", date: "2026-11-24", amount: -1116 },
			{ id: "b", date: "2026-11-24", amount: -620 },
			{ id: "c", date: "2026-11-24", amount: -3374 },
			{ id: "d", date: "2026-11-25", amount: -516 },
		];
		const m = planTarget([order], txns).matches[0];
		expect(m.status).toBe("ready");
		const c = m.charges.find((x) => x.txn.id === "c")!;
		expect(c.splits.map((s) => s.title).sort()).toEqual(["antiseptic", "overnight-underwear"]);
	});

	it("doesn't guess when two charge sets fit equally", () => {
		const order: TargetPurchase = {
			id: "o3",
			kind: "online",
			placedDate: "2026-11-01",
			grandTotalCents: 1000,
			storeName: null,
			packages: [{ key: "p", shipDate: "2026-11-02", items: [{ title: "x", unitPriceCents: 1000, quantity: 1, refunded: false }] }],
		};
		const txns: TargetTxn[] = [
			{ id: "a", date: "2026-11-03", amount: -1000 },
			{ id: "b", date: "2026-11-03", amount: -1000 },
		];
		expect(planTarget([order], txns).matches[0].status).toBe("ambiguous");
	});

	it("spreads a charge over items by price so the lines sum to the charge", () => {
		const splits = splitCharge(-1001, [{ key: "p", shipDate: null, items: [
			{ title: "a", unitPriceCents: 300, quantity: 1, refunded: false },
			{ title: "b", unitPriceCents: 300, quantity: 2, refunded: false },
		] }]);
		expect(sum(splits)).toBe(-1001);
	});
});

describe("Target notes", () => {
	it("writes #Target-* tags in the noter layout actual-ai reads", () => {
		const notes = noterParentNotes({
			retailer: "Target",
			orderNumber: "6336-2767",
			orderPlacedDate: "2026-12-02",
			splits: [
				{ title: "Paint set", amountCents: -500 },
				{ title: "Candle", amountCents: -604 },
			],
		});
		expect(notes).toBe(
			"#Target-Order-ID 6336-2767 #Target-Order-Date 12-02-2026 #Target-Product-Name-Split-1 Paint set #Target-Cost-Split-1 USD 5.00 #Target-Product-Name-Split-2 Candle #Target-Cost-Split-2 USD 6.04",
		);
	});
});
