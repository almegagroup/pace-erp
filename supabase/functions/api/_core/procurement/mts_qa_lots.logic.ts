/*
 * PO22 (owner 2026-12-03): stock that a GRN has already put into QA is not counted by the plan (correct), but it must never be silent.
 * This lists every QA document still open, with the QA / GRN / PO / CSN numbers, the quantity still in QA (document qty − decided qty), how
 * long it has been there and what it would add to the cover if it passed. Pure; the loader is in mts_qa_lots.handlers.ts.
 */
export type QaDocRow = { id: string; qa_number: string; qa_created_at: string | null; grn_id: string | null; po_id: string | null; material_id: string; qa_stock_qty: number; uom_code: string };
export type QaLot = {
  material_id: string; qa_number: string; grn_number: string | null; grn_date: string | null; in_qa_since: string | null; age_days: number | null;
  po_number: string | null; csn_number: string | null; qty_base: number;
};

const round = (n: number) => Math.round(n * 1000) / 1000;
const dayOf = (iso: string | null) => (iso ? String(iso).slice(0, 10) : null);

export function buildQaLots(input: {
  docs: readonly QaDocRow[]; decidedByDoc: ReadonlyMap<string, number>;
  grnById: ReadonlyMap<string, { grn_number: string; grn_date: string | null }>; poNumberById: ReadonlyMap<string, string>; csnNumberByGrn: ReadonlyMap<string, string>;
  toBase: (materialId: string, qty: number, uom: string) => number | null; asOf: string;
}): QaLot[] {
  const out: QaLot[] = [];
  for (const d of input.docs) {
    const pending = Number(d.qa_stock_qty) - (input.decidedByDoc.get(d.id) ?? 0);
    if (!(pending > 0)) continue;
    const base = input.toBase(d.material_id, pending, d.uom_code);
    if (base === null || base <= 0.5) continue;
    const grn = d.grn_id ? input.grnById.get(d.grn_id) : undefined;
    const since = dayOf(d.qa_created_at);
    out.push({
      material_id: d.material_id, qa_number: d.qa_number, grn_number: grn?.grn_number ?? null, grn_date: dayOf(grn?.grn_date ?? null), in_qa_since: since,
      age_days: since ? Math.max(0, Math.round((Date.parse(`${input.asOf}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86_400_000)) : null,
      po_number: d.po_id ? input.poNumberById.get(d.po_id) ?? null : null, csn_number: d.grn_id ? input.csnNumberByGrn.get(d.grn_id) ?? null : null, qty_base: round(base),
    });
  }
  return out.sort((a, b) => String(a.in_qa_since ?? "").localeCompare(String(b.in_qa_since ?? "")) || a.qa_number.localeCompare(b.qa_number));
}

/** Whole days of cover `qty` adds at the family's average daily use over its demand days (the same basis the Excel already used). */
export function coverDaysFromQa(qty: number, dailyUse: number): number | null {
  return qty > 0.5 && dailyUse > 0.000001 ? Math.floor(qty / dailyUse + 1e-9) : null;
}
