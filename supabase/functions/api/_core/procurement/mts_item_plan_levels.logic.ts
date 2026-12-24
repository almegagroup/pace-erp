/*
 * PO22 Item Plan (owner 2026-11-30, docs/superpowers/specs/2026-11-30-po22-item-plan-level-blocks-design.md):
 * per-level daily records for the Item Plan's level blocks. Pure: it only re-shapes what the family planner already
 * produced (`level_days`, `level_policies`) plus the family's own demand series. No planning rule lives here.
 */
import type { FamilyGroupDemand, FamilyOwnDemand, FamilyResult } from "./mts_family_planner.logic.ts";

export type LevelDailyDay = { day: string; use: number; reserve: number; cover_days: number | null; max_cover_days: number | null };
export type LevelDaily = {
  level_kind: "OWN" | "GROUP"; label: string; members: string[];
  target_days: number | null; max_days: number | null; critical_days: number | null;
  days: LevelDailyDay[];
};
export type PoolDaily = { day: string; qty: number };

export type LevelsDailyInput = {
  level_days: FamilyResult["level_days"];
  level_policies: FamilyResult["level_policies"];
  own_demand: readonly FamilyOwnDemand[];
  group_demand: readonly FamilyGroupDemand[];
  /** Names only; no UUID leaves the server. */
  materialLabel: (materialId: string) => string;
  groupLabel: (groupId: string) => string;
};

const round = (value: number) => Math.round(value * 1000) / 1000;

export function buildLevelsDaily(input: LevelsDailyInput): { levels: LevelDaily[]; pool: PoolDaily[] } {
  const ownUse = new Map<string, number>();
  for (const d of input.own_demand) ownUse.set(`${d.material_id}|${d.required_by}`, (ownUse.get(`${d.material_id}|${d.required_by}`) ?? 0) + d.qty_base);
  const groupUse = new Map<string, number>();
  for (const d of input.group_demand) groupUse.set(`${d.group_id}|${d.required_by}`, (groupUse.get(`${d.group_id}|${d.required_by}`) ?? 0) + d.qty_base);

  const levels: LevelDaily[] = input.level_policies.map((policy) => {
    const useOf = (day: string) => (policy.level_kind === "OWN" ? ownUse.get(`${policy.level_id}|${day}`) : groupUse.get(`${policy.level_id}|${day}`)) ?? 0;
    const days: LevelDailyDay[] = [];
    for (const record of input.level_days) {
      const mine = record.levels.find((l) => l.level_kind === policy.level_kind && l.level_id === policy.level_id);
      if (!mine) continue;
      days.push({ day: record.day, use: round(useOf(record.day)), reserve: round(mine.reserve_qty), cover_days: mine.cover_days, max_cover_days: mine.max_cover_days });
    }
    return {
      level_kind: policy.level_kind,
      label: policy.level_kind === "OWN" ? `Exclusive — ${input.materialLabel(policy.level_id)}` : input.groupLabel(policy.level_id),
      members: policy.members.map(input.materialLabel),
      target_days: policy.target_days, max_days: policy.desired_days, critical_days: policy.critical_days, days,
    };
  });
  const pool = input.level_days.map((record) => ({ day: record.day, qty: round(record.pool_qty) }));
  return { levels, pool };
}
