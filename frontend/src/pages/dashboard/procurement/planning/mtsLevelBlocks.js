/*
 * PO22 Item Plan level blocks (owner 2026-11-30): turns the server's `levels_daily` + the waterfall events and what the user typed
 * into one table per level and one for the Pool. Pure; the instant numbers come from mtsLevelSim.js (approximate by design).
 */
import { simulateLevels } from "./mtsLevelSim.js";
import { distributeLots } from "./mtsLotDistribution.js";

const EPS = 0.0005;

/**
 * @param {{ levelsDaily: {levels: any[], pool: any[]}|null|undefined, events: any[], typedLots: Record<string, number>,
 *           plannedByDay: Record<string, number>, materialLabel: string|null }} input
 */
/** The stock before the plan, per material: what the first snapshot's pool holds plus what the opening reserve already set aside. */
export function openingPoolByMaterial(waterfall) {
  const out = {};
  for (const p of waterfall?.matrix?.[0]?.pool ?? []) out[p.material] = (out[p.material] ?? 0) + Number(p.qty || 0);
  for (const e of waterfall?.events ?? []) {
    if (e.kind !== "OPENING_RESERVE") continue;
    for (const m of e.by_material ?? []) out[m.material] = (out[m.material] ?? 0) + Number(m.qty || 0);
  }
  return out;
}

export function levelBlocks({ levelsDaily, events, typedLots, plannedByDay, materialLabel, extraLots = [], openingByMaterial = {} }) {
  if (!levelsDaily?.levels?.length) return { blocks: [], pool: [], note: null, approximate: false };
  const lots = Object.entries(typedLots ?? {})
    .map(([day, typed]) => ({ day, qty: Number(typed) - Number(plannedByDay?.[day] ?? 0), material: materialLabel ?? undefined }))
    .concat(extraLots.map((l) => ({ ...l, material: materialLabel ?? undefined })))
    .filter((l) => Math.abs(l.qty) > EPS);
  const sim = simulateLevels({
    levels: levelsDaily.levels.map((l) => ({ label: l.label, members: l.members, target_days: l.target_days ?? undefined, max_days: l.max_days ?? undefined, days: l.days })),
    pool: levelsDaily.pool,
    events: (events ?? []).filter((e) => e.kind === "TOP_UP" || e.kind === "WAITING" || e.kind === "OPENING_RESERVE")
      .map((e) => ({ day: e.day, level: e.level, kind: e.kind, qty: e.qty, wanted: e.wanted, shortfall: e.shortfall, pool_before: e.pool_before, by_material: e.by_material })),
    lots,
  });
  // The level's own Min and Max in KG: its Min / Max days × its coming daily use (what the engine compares a level with).
  const ahead = (rows, i, n) => rows.slice(i, i + Math.floor(Number(n) || 0)).reduce((sum, r) => sum + r.use, 0);
  const withThresholds = (l, rows) => rows.map((r, i) => {
    const minKg = ahead(rows, i, l.target_days);
    return { ...r, min_days_target: l.target_days ?? null, max_days_target: l.max_days ?? null, min_kg: Math.round(minKg * 1000) / 1000 + 0, max_kg: Math.round(ahead(rows, i, l.max_days) * 1000) / 1000 + 0, at_min: minKg > 0 && r.closing <= minKg + EPS };
  });
  const blocks = levelsDaily.levels.map((l, i) => ({
    label: l.label, kind: l.level_kind, members: l.members,
    min_days: l.target_days, max_days: l.max_days, critical_days: l.critical_days,
    rows: withThresholds(l, sim.levels[i].rows),
  }));
  const fmt = (n) => Math.round(Number(n) || 0).toLocaleString("en-IN");
  // Which lot fed which level: the engine's receipts + the user's lots, drawn FEFO by the sim's draws (mtsLotDistribution.js).
  const receipts = (events ?? []).filter((e) => e.kind === "RECEIPT" && e.qty > 0.5)
    .map((e, i) => ({ key: `R|${e.day}|${i}`, label: e.references?.length ? e.references.join(", ") : "Receipt", day: e.day, material: e.material, qty: Number(e.qty) }));
  for (const l of lots) {
    if (l.qty > EPS) receipts.push({ key: `Y|${l.day}|${receipts.length}`, label: "Your lot", day: l.day, material: l.material, qty: l.qty });
    else if (l.qty < -EPS) {
      const hit = receipts.find((r) => r.day === l.day && r.qty > 0 && (!l.material || r.material === l.material));
      if (hit) hit.qty = Math.max(0, hit.qty + l.qty);
    }
  }
  const distribution = distributeLots({ openingByMaterial, receipts, draws: sim.draws ?? [] });
  const sourceText = (day, level) => distribution.attributions.filter((a) => a.day === day && a.level === level).map((a) => `${a.label} ${fmt(a.qty)}`).join(" · ");
  const poolRows = sim.pool.map((row) => {
    const landed = [
      ...(events ?? []).filter((e) => e.kind === "RECEIPT" && e.day === row.day && e.qty > 0.5)
        .map((e) => `${e.material ?? ""} ${fmt(e.qty)}${e.references?.length ? ` — ${e.references.join(", ")}` : ""}`.trim()),
      ...lots.filter((l) => l.day === row.day && l.qty > 0.5).map((l) => `Your lot ${l.material ?? ""} ${fmt(l.qty)}`.replace(/\s+/g, " ").trim()),
      ...lots.filter((l) => l.day === row.day && l.qty < -0.5).map((l) => `Removed ${fmt(-l.qty)}`),
    ];
    const gave = blocks.flatMap((b) => {
      const r = b.rows.find((x) => x.day === row.day);
      if (!r || !(r.lot > 0.5)) return [];
      const from = sourceText(row.day, b.label);
      return [`${b.label} +${fmt(r.lot)}${from ? ` ← ${from}` : ""}`];
    });
    return { ...row, landed: landed.join(" · "), gave: gave.join(" · ") };
  });
  return { blocks, pool: poolRows, note: sim.note, approximate: lots.length > 0, distribution };
}
