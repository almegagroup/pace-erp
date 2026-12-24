/*
 * PO22 Item Plan Excel = the screen (owner 2026-11-30): one sheet for the day table, one per level, the Pool and the Lots, with the
 * user's typed quantities and the instant numbers exactly as shown. A header line says when it includes unsaved changes and that the
 * instant numbers are approximate. Pure: ExcelJS is passed in (dynamic import in the page).
 */
const HEADER_FILL = "FF1E293B";
const NUM = "#,##0.###";

const arrow = (h) => (h ? `${Number(h.before).toLocaleString("en-IN", { maximumFractionDigits: 3 })} → ${Number(h.after).toLocaleString("en-IN", { maximumFractionDigits: 3 })}` : "—");

function sheetName(base, used) {
  let name = base.replace(/[\\/?*[\]:]/g, " ").slice(0, 31).trim() || "Sheet";
  let n = 2;
  while (used.has(name.toLowerCase())) { const suffix = ` ${n++}`; name = `${base.replace(/[\\/?*[\]:]/g, " ").slice(0, 31 - suffix.length).trim()}${suffix}`; }
  used.add(name.toLowerCase());
  return name;
}

function addTable(sheet, header, rows, numericFrom = new Set()) {
  const head = sheet.addRow(header);
  head.eachCell((cell) => { cell.font = { bold: true, color: { argb: "FFFFFFFF" } }; cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_FILL } }; });
  for (const values of rows) {
    const row = sheet.addRow(values);
    row.eachCell((cell, i) => { if (numericFrom.has(i - 1) && typeof cell.value === "number") cell.numFmt = NUM; });
  }
  sheet.columns.forEach((column, i) => { column.width = Math.max(12, Math.min(40, String(header[i] ?? "").length + 4)); });
}

function preamble(sheet, input) {
  for (const [label, value] of input.title ?? []) { const r = sheet.addRow([label, value]); r.getCell(1).font = { bold: true }; }
  if (input.unsaved) { const r = sheet.addRow(["Note", "This file includes unsaved changes (your typed quantities / chosen CSN)."]); r.getCell(1).font = { bold: true }; r.getCell(2).font = { bold: true, color: { argb: "FFB45309" } }; }
  if (input.approximate) { const r = sheet.addRow(["Note", "Level, Pool and Lots numbers on your quantities are approximate (instant calculation); Preview changes in the app gives the exact engine result."]); r.getCell(1).font = { bold: true }; }
  sheet.addRow([]);
}

export function buildItemPlanWorkbook(ExcelJS, input) {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const used = new Set();
  const uom = input.unitLabel ? ` (${input.unitLabel})` : "";

  const day = wb.addWorksheet(sheetName("Item Plan", used));
  preamble(day, input);
  addTable(day, input.dayColumns.map((c) => c.label), input.dayRows.map((r) => input.dayColumns.map((c) => input.getDayCell(r, c))), new Set(input.dayColumns.map((_, i) => i)));

  if (input.levelGrid?.spec?.length) {
    const sheet = wb.addWorksheet(sheetName("Family table", used));
    preamble(sheet, { ...input, title: [["Family table", "Every level side by side with the Pool and the day's PO / CSN (same columns as the screen)"]] });
    addTable(sheet, input.levelGrid.spec.map((c) => c.label), input.levelGrid.rows.map((r) => input.levelGrid.spec.map((c) => c.value(r) ?? "")),
      new Set(input.levelGrid.spec.map((c, i) => (c.align === "right" ? i : -1)).filter((i) => i >= 0)));
  }

  for (const block of input.levelModel?.blocks ?? []) {
    const sheet = wb.addWorksheet(sheetName(`Level ${block.label}`, used));
    preamble(sheet, { ...input, title: [["Level", block.label], ["Min / Max / Critical days", `${block.min_days ?? "—"} / ${block.max_days ?? "—"} / ${block.critical_days ?? "—"}`], ["Members", (block.members ?? []).join("; ")]] });
    addTable(sheet, ["Date", `Opening${uom}`, `Received (top-up / lot)${uom}`, `Pro-rata Use${uom}`, `Closing${uom}`, "Max Days", `Min Stock${uom}`, "Min Days"],
      block.rows.map((r) => [r.day, r.opening, r.lot || null, r.use, r.closing, r.max_days, r.min_stock, r.min_days]), new Set([1, 2, 3, 4, 6]));
  }

  if ((input.levelModel?.pool ?? []).length) {
    const sheet = wb.addWorksheet(sheetName("Pool", used));
    preamble(sheet, { ...input, title: [["Pool", "Stock not held by any level"]] });
    addTable(sheet, ["Date", `Pool before${uom}`, `Pool after${uom}`], input.levelModel.pool.map((p) => [p.day, p.before, p.after]), new Set([1, 2]));
  }

  if (input.distribution?.lots?.length) {
    const labels = (input.levelModel?.blocks ?? []).map((b) => b.label);
    const sheet = wb.addWorksheet(sheetName("Lot distribution", used));
    preamble(sheet, { ...input, title: [["Lot distribution", "Which lot fed which level (FEFO attribution of the draws; the engine's own rule)"]] });
    addTable(sheet, ["Lot", "Landed", "Material", `Qty${uom}`, ...labels.map((l) => `${l} took${uom}`), `Not drawn yet${uom}`, "Drawn on"],
      input.distribution.lots.map((l) => [l.label, l.day ?? "before the plan", l.material ?? "", l.qty, ...labels.map((label) => l.byLevel[label] ?? 0), l.remaining, [...l.dates].sort().join(", ")]),
      new Set([3, ...labels.map((_, i) => 4 + i), 4 + labels.length]));
  }

  if (input.qaLots?.rows?.length) {
    const sheet = wb.addWorksheet(sheetName("In QA", used));
    preamble(sheet, { ...input, title: [["In QA — NOT COUNTED in the plan", input.qaLots.summary]] });
    addTable(sheet, ["QA no.", "GRN", "PO", "CSN", "Material", `Qty${uom}`, "In QA", "If it passes (days of cover)"],
      input.qaLots.rows.map((r) => [r.qa_number, r.grn, r.po, r.csn, r.material, r.qty, r.in_qa, r.days]), new Set([5]));
  }

  const lots = wb.addWorksheet(sheetName("Lots", used));
  preamble(lots, { ...input, title: [["Lots", "Every Quantity to Dispatch: engine, yours, and existing CSN / PO brought to a date"]] });
  const labels = (input.levelModel?.blocks ?? []).map((b) => b.label);
  addTable(lots,
    ["Source", "ETA to Plant", "Import ETD", "ETA to Port", `Quantity to Dispatch${uom}`, `Pro-rata${uom}`, "Max Days", "Min Days", "Material", "Vendor", "PO / CSN", "PO by", "Check", ...labels.map((l) => `${l} (before → after)`), "Pool (before → after)"],
    (input.lotRows ?? []).map((r) => [r.source, r.plant_eta, r.import_etd ?? "", r.port_eta ?? "", r.qty, r.pro_rata, r.max_days, r.min_days, r.material ?? "", r.vendor ?? "", r.po_csn ?? "", r.po_by ?? "", [r.too_early ? "Too early for this vendor" : "", r.note ?? ""].filter(Boolean).join(" · "),
      ...labels.map((l) => arrow(r.levels.find((h) => h.label === l))), arrow(r.pool)]),
    new Set([4, 5]));
  return wb;
}
