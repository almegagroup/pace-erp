/*
 * File-Path: supabase/functions/api/_core/procurement/landed_duplicates.ts
 * Domain: PROCUREMENT / AC01
 * Purpose: One rule for "the same component entered twice". An exact copy
 *          (component, amount, entry mode, party, bill no.) is refused; the
 *          same component with anything different is allowed after a confirm.
 * Authority: Backend
 */

type Row = Record<string, unknown>;

const text = (value: unknown) => String(value ?? "").trim();

// save_ac01_grn_cost fills a blank bill no. with AC01-<date>; treat that as blank.
const billNo = (value: unknown) => text(value).replace(/^AC01-\d{8}$/, "").toUpperCase();

export function costKey(line: Row): string {
  const party = text(line.party_type) || "VENDOR";
  return [
    text(line.cost_type),
    Number(line.amount ?? 0).toFixed(4),
    text(line.entry_mode) || "AD_HOC",
    party,
    party === "CHA" ? text(line.cha_id) : "",
    billNo(line.bill_reference),
  ].join("|");
}

export function deductionKey(line: Row): string {
  return [text(line.deduction_type_id), Number(line.amount ?? 0).toFixed(4), text(line.party_type) || "VENDOR"].join("|");
}

// First line of `added` that repeats an existing line or an earlier added one.
export function findExactCopy(added: Row[], existing: Row[], key: (line: Row) => string): Row | null {
  const seen = new Set(existing.map(key));
  for (const line of added) {
    const value = key(line);
    if (seen.has(value)) return line;
    seen.add(value);
  }
  return null;
}

export function componentLabel(costType: unknown): string {
  const words = text(costType).toLowerCase().replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
