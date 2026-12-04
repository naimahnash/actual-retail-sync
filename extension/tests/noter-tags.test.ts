import { describe, expect, it } from "vitest";
import { noterDate, noterParentNotes } from "../src/sync/noter-tags";
import { alreadyProcessed, type ActualTxn } from "../src/sync/plan";

// The exact regexes actual-ai (rr4444 fork, src/prompt-generator.ts) uses to pull product names
// out of noter-format notes. If these stop matching, actual-ai silently falls back to raw notes.
const AI_SINGLE = /#Amazon-Product-Name\s+(.*?)(?=\s*#[A-Za-z-]+|$)/;
const AI_SPLIT = /#Amazon-Product-Name-Split-\d+\s+(.*?)(?=\s*#[A-Za-z-]+|$)/g;
const link = "https://www.amazon.com/gp/your-account/order-details?orderID=111-1";

describe("noter-format parent notes", () => {
	it("formats dates like the noter", () => {
		expect(noterDate("2026-10-20")).toBe("10-20-2026");
		expect(noterDate(null)).toBeNull();
	});

	it("matches the noter's tag layout for a multi-item order", () => {
		const notes = noterParentNotes({
			orderNumber: "111-1",
			orderPlacedDate: "2026-10-20",
			splits: [
				{ title: "Diapers, Size 4", amountCents: -4599 },
				{ title: "USB-C cable", amountCents: -1201 },
			],
			link,
		});
		expect(notes).toBe(
			`${link} #Amazon-Order-ID 111-1 #Amazon-Order-Date 10-20-2026 #Amazon-Product-Name-Split-1 Diapers, Size 4 #Amazon-Cost-Split-1 USD 45.99 #Amazon-Product-Name-Split-2 USB-C cable #Amazon-Cost-Split-2 USD 12.01`,
		);
		const names = [...notes.matchAll(AI_SPLIT)].map((m) => m[1].trim());
		expect(names).toEqual(["Diapers, Size 4", "USB-C cable"]);
	});

	it("uses the single-item tag, readable by actual-ai, and strips '#' from titles", () => {
		const notes = noterParentNotes({ orderNumber: "111-1", orderPlacedDate: null, splits: [{ title: "Pens #2 pencil", amountCents: -500 }], link });
		expect(AI_SINGLE.exec(notes)?.[1]).toBe("Pens No.2 pencil");
	});

	it("treats transactions the CSV noter already handled as done", () => {
		const t: ActualTxn = {
			id: "t", account: "a", date: "2026-10-20", amount: -500, payeeName: "Amazon",
			notes: "#Amazon-Order-ID 111-1 #Amazon-Product-Name Book", category: null,
			isParent: false, isChild: false, transferId: null, cleared: true,
		};
		expect(alreadyProcessed(t)).toBe(true);
	});
});
