// A saved count shown in the qty + UoM it was typed in on IN08/IN09, with the base qty alongside.
const trim = (value) => Number(Number(value).toFixed(4));

export function formatCountedQty(row) {
  if (row.physical_qty === null || row.physical_qty === undefined) return "Not counted";
  const base = row.base_uom_code ?? "";
  const physical = Number(row.physical_qty);
  const baseText = `${trim(physical)} ${base}`.trim();
  if (physical === 0) return baseText;

  // Pack-PO lines are counted as packs x per-pack qty; only show packs when it divides exactly.
  const perPack = Number(row.packing_order_fill_qty_per_pack);
  if (perPack > 0) {
    const packs = trim(physical / perPack);
    return Number.isInteger(packs) ? `${packs} × ${trim(perPack)} ${base} = ${baseText}` : baseText;
  }

  if (row.entered_uom_code && row.entered_uom_code !== row.base_uom_code && Number(row.entered_qty) > 0) {
    return `${trim(row.entered_qty)} ${row.entered_uom_code} = ${baseText}`;
  }
  return baseText;
}
