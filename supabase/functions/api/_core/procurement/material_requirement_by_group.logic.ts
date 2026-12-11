/**
 * File-Path: supabase/functions/api/_core/procurement/material_requirement_by_group.logic.ts
 * Pure helpers for the "Material Requirement by Group" report (RM / PM / INT per child group).
 * No DB access here: handlers load rows, these functions only compute.
 */
import { roundQty } from "./mts_requirement.logic.ts";

export type StrokeShare = { strokeId: string; mt: number };
export type DosageLine = { materialId: string; dosagePct: number };
export type GroupRow = {
  childGroupId: string;
  prodshadeId: string;
  mt: number;
  /** materialId -> weighted average dosage % (RM / INT). */
  avgDosage: Map<string, number>;
  /** materialId -> quantity in the material's own base UoM (PM). */
  pm: Map<string, number>;
};
/** materialId -> childGroupId -> quantity (MT for RM/INT, base UoM for PM). */
export type RequirementTable = Map<string, Map<string, number>>;

/** Σ(MT × dosage) ÷ Σ MT per material; a material absent from a stroke counts 0% there. */
export function weightedAverageDosage(shares: StrokeShare[], linesByStroke: Map<string, DosageLine[]>): Map<string, number> {
  const totalMt = shares.reduce((sum, s) => sum + (s.mt > 0 ? s.mt : 0), 0);
  const out = new Map<string, number>();
  if (totalMt <= 0) return out;
  for (const share of shares) {
    if (!(share.mt > 0)) continue;
    for (const line of linesByStroke.get(share.strokeId) ?? []) {
      out.set(line.materialId, (out.get(line.materialId) ?? 0) + share.mt * line.dosagePct);
    }
  }
  for (const [materialId, weighted] of out) out.set(materialId, roundQty(weighted / totalMt));
  return out;
}

/** Sum of per-day demand for ISO dates inside [from, to] (inclusive). ISO dates compare as strings. */
export function planQtyInRange(dailyByDate: Map<string, number>, from: string, to: string): number {
  let total = 0;
  for (const [date, qty] of dailyByDate) if (date >= from && date <= to) total += qty;
  return roundQty(total);
}

export function rollUpRequirement(input: { rows: GroupRow[] }): RequirementTable {
  const table: RequirementTable = new Map();
  const add = (materialId: string, groupId: string, qty: number) => {
    const byGroup = table.get(materialId) ?? new Map<string, number>();
    byGroup.set(groupId, roundQty((byGroup.get(groupId) ?? 0) + qty));
    table.set(materialId, byGroup);
  };
  for (const row of input.rows) {
    for (const [materialId, avgPct] of row.avgDosage) add(materialId, row.childGroupId, (row.mt * avgPct) / 100);
    for (const [materialId, qty] of row.pm) add(materialId, row.childGroupId, qty);
  }
  return table;
}
