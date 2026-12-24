/*
 * PO22 Item Plan (owner 2026-12-03): stock already in QA after a GRN is not counted, but it is listed — QA / GRN / PO / CSN, the quantity,
 * how long it has been there and the days of cover it adds if it passes. Pure.
 */
const fmt = (n) => Math.round(Number(n) || 0).toLocaleString("en-IN");

export function qaLotRows(plan) {
  const lots = plan?.qa_lots ?? [];
  const rows = lots.map((l, i) => ({
    key: `${l.qa_number}|${i}`, material: l.material, uom: l.uom ?? "", qa_number: l.qa_number,
    grn: l.grn_number ? `${l.grn_number}${l.grn_date ? ` (${l.grn_date})` : ""}` : "—", po: l.po_number ?? "—", csn: l.csn_number ?? "—",
    qty: l.qty, in_qa: l.in_qa_since ? `since ${l.in_qa_since}${l.age_days !== null && l.age_days !== undefined ? ` (${l.age_days} d)` : ""}` : "—",
    days: l.days_added !== null && l.days_added !== undefined ? `+${l.days_added} d` : "—",
  }));
  const total = lots.reduce((sum, l) => sum + Number(l.qty || 0), 0);
  const unit = lots[0]?.uom ?? "";
  const effect = plan?.qa_total_days !== null && plan?.qa_total_days !== undefined ? `If it all passes, the cover grows by about ${plan.qa_total_days} d.` : "Cover effect not shown: no planned use.";
  return { rows, total_qty: total, summary: lots.length ? `${fmt(total)} ${unit} in QA — not counted. ${effect}`.replace("  ", " ") : "" };
}
