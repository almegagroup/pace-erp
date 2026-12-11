/*
 * Vendor delivery-UoM factor helpers for the ASL (MM03) pages.
 *
 * A vendor row's "1 <UoM> = N <base UoM>" is vendor-specific and may differ from the Material
 * Master conversion on purpose (that vendor's roll is 400 m, not 300 m). It must never differ by
 * accident, though: a factor left at 1 for NOS -> MTR made every PO line count 25 NOS as 25 MTR.
 * So the form prefills the master factor and asks for a confirmation when the entered one differs.
 */

/** Master fixed factor "1 uom = N base", 1 for the base unit itself, null when the master has none. */
export function masterFactorOf(conversions, uomCode, baseUomCode) {
  const uom = String(uomCode ?? "").trim().toUpperCase();
  const base = String(baseUomCode ?? "").trim().toUpperCase();
  if (!uom || !base) return null;
  if (uom === base) return 1;
  const hit = (Array.isArray(conversions) ? conversions : []).find((entry) =>
    entry.active !== false
    && !entry.variable_conversion
    && String(entry.from_uom_code ?? "").trim().toUpperCase() === uom
    && String(entry.to_uom_code ?? "").trim().toUpperCase() === base);
  const factor = Number(hit?.conversion_factor);
  return Number.isFinite(factor) && factor > 0 ? factor : null;
}

/** { master, entered } when the row's factor differs from the master's, else null. */
export function factorMismatch(row, conversions, baseUomCode) {
  const master = masterFactorOf(conversions, row?.uom_code, baseUomCode);
  const entered = Number(row?.conversion_factor);
  if (master === null || !(entered > 0)) return null;
  return Math.abs(master - entered) > 1e-9 ? { master, entered } : null;
}

/**
 * Rows the user must still look at: mismatching rows that are new or changed since load and have
 * not been confirmed. Rows saved earlier and left untouched are only shown as a warning.
 */
export function unconfirmedMismatches(rows, conversions, baseUomCode) {
  return rows.filter((row) => {
    if (!row.uom_code || !factorMismatch(row, conversions, baseUomCode)) return false;
    const untouched = row.original_uom === row.uom_code && Number(row.original_factor) === Number(row.conversion_factor);
    return !untouched && row.confirmed !== true;
  });
}
