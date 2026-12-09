import type { ItemSplit } from "../splitting/types";

/**
 * Parent-transaction notes in the tag format written by actual-ecommerce-noter, so downstream tools
 * built around it (notably actual-ai's amazonNoterWorkflow, which holds Amazon transactions back
 * until it sees these tags, and reads product names out of them for its prompt) keep working.
 *
 * Format (space-separated, same order as the noter):
 *   <order link> #Amazon-Order-ID <id> #Amazon-Order-Date MM-DD-YYYY
 *   then either  #Amazon-Product-Name <title>                         (one item)
 *   or, per item #Amazon-Product-Name-Split-N <title> #Amazon-Cost-Split-N USD 12.34
 * The link goes first (where the noter would keep existing notes): actual-ai reads a product name up to
 * the next tag or end of string, so anything trailing the last tag would leak into the name.
 */
export const NOTER_ORDER_ID_TAG = "#Amazon-Order-ID";
export const NOTER_ORDER_DATE_TAG = "#Amazon-Order-Date";
export const NOTER_PRODUCT_NAME_TAG = "#Amazon-Product-Name";

/** "2026-10-20" -> "10-20-2026"; anything else passes through unchanged. */
export function noterDate(iso: string | null): string | null {
	if (!iso) return null;
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
	return m ? `${m[2]}-${m[3]}-${m[1]}` : iso;
}

/** Item titles can contain '#', which the noter-format regexes treat as the start of the next tag. */
const clean = (s: string) => s.replace(/#/g, "No.").replace(/\s+/g, " ").trim();

export function noterParentNotes(opts: {
	orderNumber: string;
	orderPlacedDate: string | null;
	splits: ItemSplit[];
	/** Shown first in the notes; omitted when there's no stable page to link to. */
	link?: string | null;
	currency?: string;
	/** Tag prefix: "Amazon" (default, the noter's) or another retailer, e.g. "Target" -> #Target-Order-ID. */
	retailer?: string;
}): string {
	const currency = opts.currency ?? "USD";
	const r = (opts.retailer ?? "Amazon").replace(/[^A-Za-z0-9]/g, "");
	const parts: string[] = [];
	if (opts.link) parts.push(opts.link);
	parts.push(`#${r}-Order-ID`, opts.orderNumber);
	const date = noterDate(opts.orderPlacedDate);
	if (date) parts.push(`#${r}-Order-Date`, date);
	if (opts.splits.length === 1) {
		parts.push(`#${r}-Product-Name`, clean(opts.splits[0].title));
	} else {
		opts.splits.forEach((s, i) => {
			parts.push(`#${r}-Product-Name-Split-${i + 1}`, clean(s.title));
			parts.push(`#${r}-Cost-Split-${i + 1}`, `${currency} ${(Math.abs(s.amountCents) / 100).toFixed(2)}`);
		});
	}
	return parts.join(" ");
}
