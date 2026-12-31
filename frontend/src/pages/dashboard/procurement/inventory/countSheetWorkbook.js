/*
 * countSheetWorkbook — IN08 offline count template (feasibility §149).
 * Pure builder (ExcelJS is passed in), macro free: works in any Excel from 2010.
 * Tab 1 "Count" (entry), tab 2 "Summary" (formula totals), rest are hidden lists.
 */
const FIRST = 4;
const TOTAL = 500;
const MANUAL = 100;
const LAST = FIRST + TOTAL - 1;
const MANUAL_START = LAST - MANUAL + 1;
const MATCH_CAP = 60;
// A cancelled tag is entered as this "item" (§149.6).
const CANCEL = "Cancel";

const HEADER_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
const MANUAL_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF2CC" } };
const THIN = { style: "thin", color: { argb: "FFBFBFBF" } };
const BOX = { top: THIN, left: THIN, bottom: THIN, right: THIN };

function columnLetter(index) {
  let n = index;
  let letters = "";
  while (n > 0) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function fill(argb) {
  return { fill: { type: "pattern", pattern: "solid", bgColor: { argb } } };
}

/** Dropdown keys must be unique; a shared name is told apart by the material's own code. */
function prepareItems(rawItems) {
  const seen = new Map();
  for (const item of rawItems) {
    const upper = item.key.toUpperCase();
    seen.set(upper, (seen.get(upper) ?? 0) + 1);
  }
  return rawItems
    .map((item) => (seen.get(item.key.toUpperCase()) > 1 ? { ...item, key: `${item.key} [${item.pace_code}]` } : item))
    .sort((a, b) => a.key.toUpperCase().localeCompare(b.key.toUpperCase()));
}

export function countSheetFileNames(sheet, date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  const stamp = `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()}`;
  const prefixes = sheet.pid_numbers?.length ? sheet.pid_numbers : [sheet.company_code];
  return prefixes.map((prefix) => `${prefix}_${sheet.location_code}_${stamp}.xlsx`.replace(/[\\/:*?"<>|]/g, "-"));
}

export async function buildCountSheetWorkbook(ExcelJS, sheet, password) {
  const cancelItem = { key: CANCEL, description: CANCEL, item_type: "", uoms: [], batches: [], lots: [] };
  const items = [cancelItem, ...prepareItems(sheet.items ?? [])];
  const count = items.length;
  const location = sheet.location_code;

  const workbook = new ExcelJS.Workbook();
  const main = workbook.addWorksheet("Count", {
    views: [{ state: "frozen", xSplit: 3, ySplit: 3 }],
    pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "3:3" },
  });
  const summary = workbook.addWorksheet("Summary", {
    views: [{ state: "frozen", ySplit: 1 }],
    pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "1:1" },
  });
  const [itemSheet, batchSheet, ppoSheet, lotSheet, helper, factorSheet, fillSheet] = ["Items", "Batches", "PPOs", "Lots", "Helper", "Factors", "BatchFill"]
    .map((name) => workbook.addWorksheet(name, { state: "hidden" }));

  // ── hidden lists ─────────────────────────────────────────────────────────
  const allUoms = [...new Set(items.flatMap((item) => item.uoms))].sort();
  let lotRow = 0;
  let fillRow = 0;
  items.forEach((item, index) => {
    const row = index + 1;
    const ppos = [...new Set(item.lots.map((lot) => lot.ppo))].sort();
    [item.key, item.description, item.item_type, item.uoms.length].forEach((value, col) => {
      itemSheet.getCell(row, col + 1).value = value;
    });
    item.uoms.forEach((uom, k) => { itemSheet.getCell(row, 5 + k).value = uom; });
    itemSheet.getCell(row, 20).value = item.batches.length;
    itemSheet.getCell(row, 21).value = ppos.length;
    itemSheet.getCell(row, 22).value = item.base_uom;
    // Columns X.. hold the pack's outer unit(s); Factors lines up with the item's UoM list.
    (item.outer_uoms ?? []).forEach((uom, k) => { itemSheet.getCell(row, 24 + k).value = uom; });
    item.uoms.forEach((uom, k) => {
      if (item.factors?.[uom]) factorSheet.getCell(row, k + 1).value = item.factors[uom];
    });
    // Packing PO blank: use the batch's fill only when all its Packing POs agree.
    for (const batch of item.batches) {
      const fills = new Set(item.lots.filter((lot) => lot.batch === batch).map((lot) => lot.fill));
      if (fills.size !== 1 || !fills.values().next().value) continue;
      fillRow += 1;
      fillSheet.getCell(fillRow, 1).value = `${item.key}|${batch}`;
      fillSheet.getCell(fillRow, 2).value = [...fills][0];
    }
    item.batches.forEach((batch, k) => { batchSheet.getCell(row, k + 1).value = batch; });
    ppos.forEach((ppo, k) => { ppoSheet.getCell(row, k + 1).value = ppo; });
    for (const lot of item.lots) {
      lotRow += 1;
      lotSheet.getCell(lotRow, 1).value = `${item.key}|${lot.batch}`;
      lotSheet.getCell(lotRow, 2).value = lot.ppo;
      lotSheet.getCell(lotRow, 3).value = `${item.key}|${lot.batch}|${lot.ppo}`;
      if (lot.fill) lotSheet.getCell(lotRow, 4).value = lot.fill;
    }
  });
  allUoms.forEach((uom, k) => { itemSheet.getCell(k + 1, 23).value = uom; });

  const itemList = `Items!$A$1:$A$${count}`;
  const itemColumn = (letter) => `Items!$${letter}$1:$${letter}$${count}`;
  const uomList = `Items!$W$1:$W$${Math.max(allUoms.length, 1)}`;

  // ── Count tab ────────────────────────────────────────────────────────────
  main.mergeCells("A1:C1");
  main.mergeCells("A2:C2");
  main.getCell("A1").value = `${location}  |  To find an item: type a few letters in Item Name > press Ctrl+Enter > press Alt + Down Arrow.  For the full list: click the arrow on an empty cell.`;
  main.getCell("A2").value = `Red cell = fill it next. Cancelled tag: choose "${CANCEL}" in Item Name. Item not in the system: type it in rows ${MANUAL_START - FIRST + 1}-${TOTAL} (yellow area). Do not repeat a Tag Number.`;
  for (const address of ["A1", "A2"]) {
    main.getCell(address).font = { bold: true, size: 9, color: { argb: "FF9C0006" } };
    main.getCell(address).alignment = { wrapText: true, vertical: "middle" };
  }
  main.getRow(1).height = 52;
  main.getRow(2).height = 52;

  const headers = ["Sl No", "Tag Number", "Item Name", "Description", "Batch Number", "Packing PO Number", "Item Type", "SLoc", "Audit Qty", "UoM", "Base Qty", "Base UoM", "Status"];
  const widths = [7, 14, 32, 36, 27, 19, 10, 8, 13, 8, 14, 9, 14];
  headers.forEach((header, index) => {
    const cell = main.getCell(3, index + 1);
    cell.value = header;
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = HEADER_FILL;
    cell.border = BOX;
    main.getColumn(index + 1).width = widths[index];
  });

  for (let n = 0; n < TOTAL; n += 1) {
    const r = FIRST + n;
    const helperRow = n + 1;
    const manual = r >= MANUAL_START;
    const whenItem = (formula) => ({ formula: `IF($N${r}="","",${formula})` });

    for (let col = 1; col <= 13; col += 1) {
      const cell = main.getCell(r, col);
      cell.border = BOX;
      if (manual) cell.fill = MANUAL_FILL;
      const locked = col === 1 || col === 8 || ([4, 7, 11, 12].includes(col) && !manual);
      cell.protection = { locked };
      if ([2, 3, 5, 6].includes(col)) cell.numFmt = "@";
    }
    main.getCell(`A${r}`).value = { formula: `IF($C${r}="","",SUMPRODUCT(--($C$${FIRST}:$C${r}<>"")))` };
    main.getCell(`D${r}`).value = whenItem(`INDEX(${itemColumn("B")},$N${r})&""`);
    main.getCell(`G${r}`).value = whenItem(`INDEX(${itemColumn("C")},$N${r})&""`);
    main.getCell(`H${r}`).value = location;
    main.getCell(`J${r}`).value = whenItem(`IF(INDEX(${itemColumn("D")},$N${r})=1,INDEX(${itemColumn("E")},$N${r}),"")`);
    main.getCell(`N${r}`).value = { formula: `IF($C${r}="","",IFERROR(MATCH($C${r},ItemList,0),""))` };
    main.getCell(`O${r}`).value = { formula: `IF(OR($C${r}="",$C${r}="${CANCEL}"),"",$C${r}&"|"&$E${r}&"|"&$F${r}&"|"&$J${r}&"|"&$M${r})` };
    const escaped = `SUBSTITUTE(SUBSTITUTE(SUBSTITUTE($O${r},"~","~~"),"*","~*"),"?","~?")`;
    // T marks the first row of each group; P is the group's place in ascending order (§149.7).
    main.getCell(`T${r}`).value = { formula: `IF($O${r}="",0,IF(MATCH(${escaped},$O$${FIRST}:$O${r},0)=${n + 1},1,0))` };
    // Column by column (Item, Batch, Packing PO, UoM, Status), so "DYN" comes before "DYN M70".
    const whole = (col) => `$${col}$${FIRST}:$${col}$${LAST}`;
    const before = ["C", "E", "F", "J", "M"].reduceRight(
      (rest, col) => `((${whole(col)}<$${col}${r})+(${whole(col)}=$${col}${r})*${rest})`,
      "0",
    );
    main.getCell(`P${r}`).value = { formula: `IF($O${r}="","",SUMPRODUCT((${whole("T")}=1)*${before})+1)` };
    // Q = base units in one of the chosen UoM: the Packing PO's fill for the outer unit,
    // otherwise the material's own conversion. Blank when neither knows it.
    const generic = `IFERROR(1/(1/INDEX(Factors!$A$1:$R$${count},$N${r},MATCH($J${r},OFFSET(Items!$E$1,$N${r}-1,0,1,INDEX(${itemColumn("D")},$N${r})),0))),"")`;
    const fill = `IFERROR(1/(1/INDEX(Lots!$D:$D,MATCH($C${r}&"|"&$E${r}&"|"&$F${r},Lots!$C:$C,0))),IF($F${r}="",IFERROR(INDEX(BatchFill!$B:$B,MATCH($C${r}&"|"&$E${r},BatchFill!$A:$A,0)),${generic}),${generic}))`;
    main.getCell(`Q${r}`).value = {
      formula: `IF(OR($N${r}="",$J${r}=""),"",IF(COUNTIF(OFFSET(Items!$X$1,$N${r}-1,0,1,3),$J${r})>0,${fill},${generic}))`,
    };
    main.getCell(`K${r}`).value = { formula: `IF(OR($I${r}="",NOT(ISNUMBER($Q${r}))),"",$I${r}*$Q${r})` };
    main.getCell(`L${r}`).value = whenItem(`INDEX(${itemColumn("V")},$N${r})`);
    main.getCell(`R${r}`).value = { formula: `IF(OR($B${r}<>"",$C${r}<>"",$E${r}<>"",$F${r}<>"",$I${r}<>"",$M${r}<>""),1,0)` };
    const isNext = r === FIRST ? "TRUE" : `OR($R${r}=1,AND($R${r - 1}=1,$S${r - 1}=""))`;
    const batches = `IF($N${r}="",0,INDEX(${itemColumn("T")},$N${r}))`;
    main.getCell(`S${r}`).value = {
      formula: `IF(NOT(${isNext}),"",IF($B${r}="","B",IF($C${r}="","C",IF($C${r}="${CANCEL}","",IF(AND(${batches}>0,$E${r}=""),"E",IF(AND($F${r}="",COUNTIF(Lots!$A:$A,$C${r}&"|"&$E${r})>0),"F",IF($I${r}="","I",IF($J${r}="","J",IF($M${r}="","M","")))))))))`,
    };

    helper.getCell(helperRow, 1).value = { formula: `IF(OR(Count!$C${r}="",Count!$N${r}<>""),0,1)` };
    for (let k = 1; k <= MATCH_CAP; k += 1) {
      helper.getCell(helperRow, k + 1).value = {
        formula: `IF($A${helperRow}=0,"",IFERROR(INDEX(${itemList},_xlfn.AGGREGATE(15,6,ROW(${itemList})/ISNUMBER(SEARCH(Count!$C${r},${itemList})),${k}))&"",""))`,
      };
    }
  }
  for (const col of [14, 15, 16, 17, 18, 19, 20]) main.getColumn(col).hidden = true;
  if (!items.some((item) => item.batches.length > 0)) main.getColumn(5).hidden = true;
  if (!items.some((item) => item.lots.length > 0)) main.getColumn(6).hidden = true;

  workbook.definedNames.add(itemList, "ItemList");
  workbook.definedNames.add(uomList, "AllUom");

  const validate = (col, rule) => {
    main.dataValidations.add(`${col}${FIRST}:${col}${LAST}`, { allowBlank: true, showErrorMessage: false, ...rule });
  };
  const list = (formula, extra) => ({ type: "list", formulae: [formula], ...extra });
  const f = FIRST;
  const helperEnd = columnLetter(MATCH_CAP + 1);
  validate("C", list(`IF(OR($C${f}="",$N${f}<>""),ItemList,OFFSET(Helper!$B1,0,0,1,MAX(1,COUNTIF(Helper!$B1:$${helperEnd}1,"?*"))))`));
  validate("E", list(`OFFSET(Batches!$A$1,$N${f}-1,0,1,MAX(1,INDEX(${itemColumn("T")},$N${f})))`));
  validate("F", list(`IF($E${f}="",OFFSET(PPOs!$A$1,$N${f}-1,0,1,MAX(1,INDEX(${itemColumn("U")},$N${f}))),OFFSET(Lots!$B$1,MATCH($C${f}&"|"&$E${f},Lots!$A:$A,0)-1,0,COUNTIF(Lots!$A:$A,$C${f}&"|"&$E${f}),1))`));
  validate("J", list(`IF($N${f}="",AllUom,OFFSET(Items!$E$1,$N${f}-1,0,1,INDEX(${itemColumn("D")},$N${f})))`));
  validate("M", list('"Unrestricted,QA,Blocked"', { showErrorMessage: true, errorTitle: "Status", error: "Select from the list" }));
  validate("I", { type: "decimal", operator: "greaterThanOrEqual", formulae: [0], showErrorMessage: true, errorTitle: "Audit Qty", error: "Enter numbers only" });
  validate("B", { type: "custom", formulae: [`COUNTIF($B$${FIRST}:$B$${LAST},$B${f})=1`], showErrorMessage: true, errorTitle: "Duplicate Tag", error: "This Tag Number is already used" });

  let priority = 1;
  const highlight = (ref, formula, argb) => {
    main.addConditionalFormatting({ ref, rules: [{ type: "expression", priority: priority++, formulae: [formula], style: fill(argb) }] });
  };
  highlight(`B${f}:B${LAST}`, `AND($B${f}<>"",COUNTIF($B$${f}:$B$${LAST},$B${f})>1)`, "FFFF7C80");
  highlight(`A${f}:M${LAST}`, `$C${f}="${CANCEL}"`, "FFFFA500");
  for (const col of ["B", "C", "E", "F", "I", "J", "M"]) highlight(`${col}${f}:${col}${LAST}`, `$S${f}="${col}"`, "FFFF4B4B");
  highlight(`A${f}:M${MANUAL_START - 1}`, `AND($C${f}<>"",$N${f}="")`, "FFF4B6B6");
  highlight(`A${MANUAL_START}:M${LAST}`, `AND($C${MANUAL_START}<>"",$N${MANUAL_START}="")`, "FFF8CBAD");
  highlight(`E${f}:E${LAST}`, `AND($N${f}<>"",$E${f}<>"",ISNA(MATCH($E${f},OFFSET(Batches!$A$1,$N${f}-1,0,1,MAX(1,INDEX(${itemColumn("T")},$N${f}))),0)))`, "FFF4B084");
  highlight(`F${f}:F${LAST}`, `AND($N${f}<>"",$F${f}<>"",ISNA(MATCH($F${f},OFFSET(PPOs!$A$1,$N${f}-1,0,1,MAX(1,INDEX(${itemColumn("U")},$N${f}))),0)))`, "FFF4B084");
  highlight(`J${f}:J${LAST}`, `AND($N${f}<>"",$J${f}<>"",ISNA(MATCH($J${f},OFFSET(Items!$E$1,$N${f}-1,0,1,INDEX(${itemColumn("D")},$N${f})),0)))`, "FFF4B084");
  highlight(`K${f}:K${LAST}`, `AND($I${f}<>"",$N${f}<>"",$C${f}<>"${CANCEL}",$K${f}="")`, "FFF4B084");

  // ── Summary tab ──────────────────────────────────────────────────────────
  const columns = [["Item Name", "C", 32], ["Description", "D", 36], ["Item Type", "G", 10], ["Batch Number", "E", 27], ["Packing PO Number", "F", 19], ["UoM", "J", 8], ["Status", "M", 14], ["Audit Qty", "I", 16], ["Base Qty", "K", 16], ["Base UoM", "L", 10]];
  columns.forEach(([header, , width], index) => {
    const cell = summary.getCell(1, index + 1);
    cell.value = header;
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = HEADER_FILL;
    cell.border = BOX;
    summary.getColumn(index + 1).width = width;
  });
  const countColumn = (letter) => `Count!$${letter}$${FIRST}:$${letter}$${LAST}`;
  for (let n = 1; n <= TOTAL; n += 1) {
    const r = n + 1;
    summary.getCell(`L${r}`).value = { formula: `IFERROR(MATCH(${n},${countColumn("P")},0),"")` };
    columns.forEach(([header, source], index) => {
      let formula = `INDEX(${countColumn(source)},$L${r})&""`;
      if (header === "Audit Qty") formula = `SUMIFS(${countColumn("I")},${countColumn("P")},${n})`;
      // A partial total would mislead: blank while any counted row of the group has no base qty.
      if (header === "Base Qty") {
        formula = `IF(SUMPRODUCT((${countColumn("P")}&""="${n}")*ISNUMBER(${countColumn("I")})*(${countColumn("K")}&""="")),"",SUMIFS(${countColumn("K")},${countColumn("P")},${n}))`;
      }
      summary.getCell(r, index + 1).value = { formula: `IF($L${r}="","",${formula})` };
    });
  }
  summary.getColumn(12).hidden = true;
  summary.addConditionalFormatting({ ref: `A2:J${TOTAL + 1}`, rules: [{ type: "expression", priority: 1, formulae: ['$A2<>""'], style: { border: BOX } }] });
  summary.autoFilter = `A1:J${TOTAL + 1}`;

  await main.protect(password, { formatColumns: true, formatRows: true });
  await summary.protect(password, { formatColumns: true, autoFilter: true });
  return workbook;
}
