/*
 * PO22 Item Plan level blocks (owner 2026-11-30): turns the server's `levels_daily` + the waterfall events and what the user typed
 * into one table per level and one for the Pool. Pure; the instant numbers come from mtsLevelSim.js (approximate by design).
 */
import { simulateLevels } from "./mtsLevelSim.js";

const EPS = 0.0005;

/**
 * @param {{ levelsDaily: {levels: any[], pool: any[]}|null|undefined, events: any[], typedLots: Record<string, number>,
 *           plannedByDay: Record<string, number>, materialLabel: string|null }} input
 */
export function levelBlocks({ levelsDaily, events, typedLots, plannedByDay, materialLabel, extraLots = [] }) {
  if (!levelsDaily?.levels?.length) return { blocks: [], pool: [], note: null, approximate: false };
  const lots = Object.entries(typedLots ?? {})
    .map(([day, typed]) => ({ day, qty: Number(typed) - Number(plannedByDay?.[day] ?? 0), material: materialLabel ?? undefined }))
    .concat(extraLots.map((l) => ({ ...l, material: materialLabel ?? undefined })))
    .filter((l) => Math.abs(l.qty) > EPS);
  const sim = simulateLevels({
    levels: levelsDaily.levels.map((l) => ({ label: l.label, members: l.members, target_days: l.target_days ?? undefined, max_days: l.max_days ?? undefined, days: l.days })),
    pool: levelsDaily.pool,
    events: (events ?? []).filter((e) => e.kind === "TOP_UP" || e.kind === "WAITING" || e.kind === "OPENING_RESERVE")
      .map((e) => ({ day: e.day, level: e.level, kind: e.kind, qty: e.qty, wanted: e.wanted, shortfall: e.shortfall, pool_before: e.pool_before })),
    lots,
  });
  const blocks = levelsDaily.levels.map((l, i) => ({
    label: l.label, kind: l.level_kind, members: l.members,
    min_days: l.target_days, max_days: l.max_days, critical_days: l.critical_days,
    rows: sim.levels[i].rows,
  }));
  return { blocks, pool: sim.pool, note: sim.note, approximate: lots.length > 0 };
}
