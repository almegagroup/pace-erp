import { buildQaLots, coverDaysFromQa } from "./mts_qa_lots.logic.ts";

const eq = (actual: unknown, expected: unknown, message: string) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
};
const base = {
  grnById: new Map([["g1", { grn_number: "2000001932", grn_date: "2026-12-01" }], ["g2", { grn_number: "2000001933", grn_date: "2026-12-02" }]]),
  poNumberById: new Map([["p1", "ASCP2627-0096"]]), csnNumberByGrn: new Map([["g1", "3000000555"]]),
  toBase: (_id: string, qty: number, uom: string) => (uom === "MT" ? qty * 1000 : uom === "KG" ? qty : null), asOf: "2026-12-03",
};

Deno.test("an open QA document becomes a lot with its QA / GRN / PO / CSN numbers, the quantity still in QA and its age", () => {
  const lots = buildQaLots({ ...base, decidedByDoc: new Map(), docs: [{ id: "d1", qa_number: "5000001900", qa_created_at: "2026-12-01 06:30:00+00", grn_id: "g1", po_id: "p1", material_id: "m", qa_stock_qty: 2000, uom_code: "KG" }] });
  eq(lots, [{ material_id: "m", qa_number: "5000001900", grn_number: "2000001932", grn_date: "2026-12-01", in_qa_since: "2026-12-01", age_days: 2, po_number: "ASCP2627-0096", csn_number: "3000000555", qty_base: 2000 }], "one lot");
});

Deno.test("a part-decided document counts only what is still in QA; a fully decided one, an unknown unit and a bulk GRN with no CSN are handled", () => {
  const lots = buildQaLots({ ...base, decidedByDoc: new Map([["d1", 1500], ["d2", 25]]), docs: [
    { id: "d1", qa_number: "A", qa_created_at: "2026-12-02", grn_id: "g1", po_id: "p1", material_id: "m", qa_stock_qty: 2000, uom_code: "KG" },
    { id: "d2", qa_number: "B", qa_created_at: "2026-12-02", grn_id: "g2", po_id: null, material_id: "m", qa_stock_qty: 25, uom_code: "MT" },
    { id: "d3", qa_number: "C", qa_created_at: "2026-12-02", grn_id: "g2", po_id: null, material_id: "m", qa_stock_qty: 10, uom_code: "BAG" },
    { id: "d4", qa_number: "D", qa_created_at: "2026-12-03", grn_id: "g2", po_id: null, material_id: "m", qa_stock_qty: 3, uom_code: "MT" },
  ] });
  eq(lots.map((l) => [l.qa_number, l.qty_base, l.csn_number, l.po_number]), [["A", 500, "3000000555", "ASCP2627-0096"], ["D", 3000, null, null]], "A 500 left; B fully decided; C has no conversion (not guessed); D a bulk GRN without CSN");
});

Deno.test("cover days: quantity ÷ the average daily use, whole days, blank when there is no use or no quantity", () => {
  eq([coverDaysFromQa(6000, 684.381), coverDaysFromQa(6000, 0), coverDaysFromQa(0, 100)], [8, null, null], "days");
});
