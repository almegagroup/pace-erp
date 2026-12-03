import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { buildItemPlanWorkbook } from "./mtsItemPlanExcel.js";

const levelModel = {
  blocks: [
    { label: "Exclusive — A", min_days: 30, max_days: 60, critical_days: 20, rows: [{ day: "2026-12-01", opening: 100, lot: 0, use: 10, closing: 90, max_days: 9, min_stock: 90, min_days: 9 }] },
    { label: "Group G / long name that is far longer than thirty-one characters", min_days: 25, max_days: 45, critical_days: 12, rows: [{ day: "2026-12-01", opening: 200, lot: 0, use: 20, closing: 180, max_days: 9, min_stock: 180, min_days: 9 }] },
  ],
  pool: [{ day: "2026-12-01", before: 500, after: 500 }],
};
const lotRows = [{ key: "Y|2026-12-03", source: "You", plant_eta: "2026-12-03", import_etd: "2026-11-08", port_eta: "2026-11-27", qty: 60, pro_rata: 10, max_days: 15, min_days: 8, material: "A", vendor: "Shandong", po_csn: null, levels: [{ label: "Exclusive — A", before: 80, after: 150 }], pool: { before: 500, after: 440 } }];
const input = {
  title: [["Company", "ACPL"], ["Item", "A"]],
  dayColumns: [{ key: "day", label: "Date" }, { key: "closing", label: "Closing (KG)" }],
  dayRows: [{ day: "2026-12-01", closing: 90 }],
  getDayCell: (row, column) => row[column.key],
  levelModel, lotRows, unitLabel: "KG", unsaved: true, approximate: true,
};

test("one sheet for the day table, one per level, the Pool and the Lots", async () => {
  const wb = buildItemPlanWorkbook(ExcelJS, input);
  const names = wb.worksheets.map((w) => w.name);
  assert.equal(names[0], "Item Plan");
  assert.ok(names.includes("Pool") && names.includes("Lots"));
  assert.equal(names.filter((n) => n.startsWith("Level ")).length, 2);
  assert.ok(names.every((n) => n.length <= 31), "Excel sheet names are at most 31 characters");
  assert.equal(new Set(names).size, names.length, "and unique");
});

test("it says it includes unsaved changes and which numbers are approximate; a saved plan says neither", async () => {
  const cells = (wb) => wb.worksheets.flatMap((w) => { const out = []; w.eachRow((r) => r.eachCell((c) => out.push(String(c.value ?? "")))); return out; });
  const withEdits = cells(buildItemPlanWorkbook(ExcelJS, input));
  assert.ok(withEdits.some((c) => /includes unsaved changes/i.test(c)));
  assert.ok(withEdits.some((c) => /approximate/i.test(c)));
  const saved = cells(buildItemPlanWorkbook(ExcelJS, { ...input, unsaved: false, approximate: false }));
  assert.ok(!saved.some((c) => /unsaved|approximate/i.test(c)));
});

test("the Lots sheet carries every lot with its dates, quantity and each level's before → after, and the Pool", async () => {
  const wb = buildItemPlanWorkbook(ExcelJS, input);
  const rows = []; wb.getWorksheet("Lots").eachRow((r) => rows.push(r.values.slice(1).map((v) => String(v ?? ""))));
  const header = rows.find((r) => r.includes("ETA to Plant"));
  assert.ok(header.includes("Exclusive — A (before → after)") && header.includes("Pool (before → after)"));
  const lot = rows.find((r) => r.includes("2026-12-03"));
  assert.ok(lot.includes("80 → 150") && lot.includes("500 → 440") && lot.includes("Shandong"));
});

test("the one wide Family table is a sheet of its own, with the same columns and values as the screen", async () => {
  const spec = [{ key: "day", label: "Date", width: "100px", value: (r) => r.day }, { key: "pool", label: "Pool before → after", width: "170px", value: (r) => `${r.pool.before} → ${r.pool.after}` }];
  const wb = buildItemPlanWorkbook(ExcelJS, { ...input, levelGrid: { spec, rows: [{ day: "2026-12-02", pool: { before: 500, after: 460 } }] } });
  const sheet = wb.getWorksheet("Family table");
  assert.ok(sheet, "sheet exists");
  const rows = []; sheet.eachRow((r) => rows.push(r.values.slice(1).map((v) => String(v ?? ""))));
  assert.ok(rows.some((r) => r.join("|") === "Date|Pool before → after"));
  assert.ok(rows.some((r) => r.join("|") === "2026-12-02|500 → 460"));
});

test("the Lot distribution is a sheet too: each lot with what every level took and what is left", async () => {
  const distribution = { lots: [{ key: "r1", label: "CSN 111", day: "2026-12-10", material: "A", qty: 100, remaining: 40, byLevel: { "Exclusive — A": 60 }, dates: ["2026-12-13", "2026-12-12"] }], attributions: [], unattributed: 0 };
  const wb = buildItemPlanWorkbook(ExcelJS, { ...input, distribution });
  const sheet = wb.getWorksheet("Lot distribution");
  assert.ok(sheet);
  const rows = []; sheet.eachRow((r) => rows.push(r.values.slice(1).map((v) => String(v ?? ""))));
  const lot = rows.find((r) => r[0] === "CSN 111");
  assert.deepEqual(lot.slice(0, 8), ["CSN 111", "2026-12-10", "A", "100", "60", "0", "40", "2026-12-12, 2026-12-13"]);
});

test("the Item Plan Excel lists the QA lots too: numbers, quantity and the days they would add", async () => {
  const qaLots = { rows: [{ key: "k", material: "RM-00083 GABROSA M700", uom: "KG", qa_number: "5000001900", grn: "2000001932 (2026-12-01)", po: "ASCP2627-0096", csn: "3000000555", qty: 2000, in_qa: "since 2026-12-01 (2 d)", days: "+3 d" }], total_qty: 2000, summary: "2,000 KG in QA — not counted. If it all passes, the cover grows by about 3 d." };
  const wb = buildItemPlanWorkbook(ExcelJS, { ...input, qaLots });
  const sheet = wb.getWorksheet("In QA");
  assert.ok(sheet, "sheet exists");
  const rows = []; sheet.eachRow((r) => rows.push(r.values.slice(1).map((v) => String(v ?? ""))));
  assert.ok(rows.some((r) => r.join("|").includes("2,000 KG in QA — not counted")));
  assert.ok(rows.some((r) => r.join("|") === "5000001900|2000001932 (2026-12-01)|ASCP2627-0096|3000000555|RM-00083 GABROSA M700|2000|since 2026-12-01 (2 d)|+3 d"));
});
