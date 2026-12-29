/*
 * File-Path: supabase/functions/api/_core/procurement/po12_math.ts
 * Domain: PROCUREMENT / PO12 + AC01
 * Purpose: Pure money maths shared by PO12 Settlement, CRCP Add Component and
 *          Bulk Component Map. Landed cost total mirrors save_ac01_grn_cost.
 * Authority: Backend
 */

type Row = Record<string, unknown>;

export function consideredQtyBase(grn: Row): number {
  const perPackQty = grn.per_pack_qty != null ? Number(grn.per_pack_qty) : null;
  const qty = Number(grn.considered_qty ?? grn.received_qty ?? 0);
  return perPackQty != null && perPackQty > 0 ? qty * perPackQty : qty;
}

export function computeLandedCostTotal(costLines: Row[], deductionLines: Row[], qtyBase: number): number {
  const charges = costLines.reduce((sum, line) => {
    if (line.cost_type === "ADDITIONAL_DUTY_IGST") return sum;
    let net = Number(line.amount ?? 0);
    if (line.entry_mode === "PER_UOM") net *= qtyBase;
    const gstRate = Number(line.gst_rate ?? 0);
    if (line.has_gst === true && gstRate > 0 && line.gst_treatment === "INCLUSIVE") net /= 1 + gstRate / 100;
    return sum + net;
  }, 0);
  const deductions = deductionLines
    .filter((line) => line.in_landed === true && line.amount != null)
    .reduce((sum, line) => sum + Number(line.amount) + Number(line.round_off ?? 0), 0);
  return charges + deductions;
}

// Settlement: the entered rate either already contains GST or has it added on top.
export function settlementTax(quantity: number, rate: number, gstRate: number, treatment: unknown) {
  const divisor = treatment === "INCLUSIVE" ? 1 + gstRate / 100 : 1;
  const taxableRate = rate / divisor;
  const taxableValue = quantity * taxableRate;
  return { taxableRate, taxableValue, gstAmount: taxableValue * (gstRate / 100) };
}
