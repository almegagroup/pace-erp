import test from "node:test";
import assert from "node:assert/strict";
import { qaLotRows } from "./mtsQaLots.js";

const plan = {
  qa_total_days: 7,
  qa_lots: [
    { material: "RM-00083 GABROSA M700", uom: "KG", qty: 2000, qa_number: "5000001900", grn_number: "2000001932", grn_date: "2026-12-01", in_qa_since: "2026-12-01", age_days: 2, po_number: "ASCP2627-0096", csn_number: "3000000555", days_added: 3 },
    { material: "RM-00098 COMBIZELL", uom: "KG", qty: 3000, qa_number: "5000001901", grn_number: null, grn_date: null, in_qa_since: null, age_days: null, po_number: null, csn_number: null, days_added: null },
  ],
};

test("one row per QA lot with its numbers, quantity, age and the days it adds if it passes; blanks are dashes, not invented", () => {
  const out = qaLotRows(plan);
  assert.deepEqual(out.rows.map((r) => [r.qa_number, r.grn, r.po, r.csn, r.qty, r.in_qa, r.days]), [
    ["5000001900", "2000001932 (2026-12-01)", "ASCP2627-0096", "3000000555", 2000, "since 2026-12-01 (2 d)", "+3 d"],
    ["5000001901", "—", "—", "—", 3000, "—", "—"],
  ]);
  assert.equal(out.total_qty, 5000);
  assert.equal(out.summary, "5,000 KG in QA — not counted. If it all passes, the cover grows by about 7 d.");
});

test("no QA lot: nothing to show", () => {
  assert.deepEqual(qaLotRows({ qa_lots: [] }).rows, []);
  assert.deepEqual(qaLotRows(null).rows, []);
  assert.equal(qaLotRows({ qa_lots: plan.qa_lots, qa_total_days: null }).summary, "5,000 KG in QA — not counted. Cover effect not shown: no planned use.");
});
