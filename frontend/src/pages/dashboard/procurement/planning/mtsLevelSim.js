/*
 * PO22 Item Plan (owner 2026-11-30, design: docs/superpowers/specs/2026-11-30-po22-item-plan-level-blocks-design.md):
 * the instant "try it on" replay of the owner's waterfall rules, in the browser. It never calls or changes the engine.
 *
 * It is a DELTA on top of the engine's own saved-plan numbers: the engine's per-level reserve per day and its pool per day are the
 * baseline; the user's typed lots change only what the rules say they change:
 *   - a lot (any sign) lands in the Pool on its day;
 *   - on a day the engine topped levels up (or wanted to), the levels draw from the pool NARROW FIRST, each up to what it wanted;
 *   - whatever a level gains or loses stays in its reserve on every later day; the pool keeps what is left.
 * Not copied (so approximate): the engine's hold-back / refill methods, member split inside a group, and a level that would reach
 * its Min on a different day because it holds more or less. "Check with engine" (Preview changes) gives the exact result.
 */

const EPS = 0.0005;
const round = (n) => Math.round(n * 1000) / 1000 + 0; // + 0 turns -0 into 0

function wholeDays(stock, use) {
  if (!(Number(use) > EPS)) return null;
  return Math.floor(Math.max(0, Number(stock)) / Number(use) + 1e-9);
}

/**
 * @param {{
 *   levels: Array<{ label: string; members?: string[]; target_days?: number; max_days?: number; days: Array<{ day: string; use: number; reserve: number }> }>,
 *   pool: Array<{ day: string; qty: number }>,
 *   events: Array<{ day: string; level: string; kind: string; qty: number; wanted: number; shortfall: number; pool_before?: number }>,
 *   lots: Array<{ day: string; qty: number; material?: string }>,
 * }} input  levels are narrow → broad (the engine's order); events are the engine's own top-up / waiting rows
 */
export function simulateLevels({ levels, pool, events, lots }) {
  const days = pool.map((p) => p.day);
  const eventsByDay = new Map();
  for (const e of events ?? []) {
    if (e.kind === "RECEIPT") continue;
    eventsByDay.set(e.day, [...(eventsByDay.get(e.day) ?? []), e]);
  }
  const order = new Map(levels.map((l, i) => [l.label, i]));
  // A lot of a material can only serve the levels that material is a member of (a material that belongs to one group only is not
  // free for the others). A lot without a material, or a level without a member list, is open to all.
  const eligible = (level, material) => !material || !Array.isArray(level.members) || level.members.includes(material);
  const restrictedness = (material) => levels.filter((l) => eligible(l, material)).length;

  const extraByMat = new Map();   // positive lots the engine did not have: material -> KG waiting in the pool
  let baseDelta = 0;              // change of the engine's own pool (negative lots, gives that differ from the engine's)
  const lotsByDay = new Map();
  for (const l of lots ?? []) lotsByDay.set(l.day, [...(lotsByDay.get(l.day) ?? []), l]);

  const delta = new Map(levels.map((l) => [l.label, 0]));
  const lotOf = new Map(levels.map((l) => [l.label, new Map()]));
  const touched = new Set();
  const lastClosing = new Map();
  const levelClosing = new Map(levels.map((l) => [l.label, new Map()]));
  const poolRows = [];
  let note = null;
  let previousPoolEnd = null;
  const extraSum = () => [...extraByMat.values()].reduce((a, b) => a + b, 0);
  const eligibleExtra = (level) => [...extraByMat].filter(([m]) => eligible(level, m === "*" ? null : m)).reduce((a, [, v]) => a + v, 0);
  // Take `qty` KG of the eligible extra, the most restricted material first (it cannot go anywhere else).
  const takeExtra = (level, qty) => {
    const taken = [];
    let left = qty;
    const mats = [...extraByMat.keys()].filter((m) => eligible(level, m === "*" ? null : m)).sort((a, b) => restrictedness(a === "*" ? null : a) - restrictedness(b === "*" ? null : b));
    for (const m of mats) {
      if (left <= EPS) break;
      const take = Math.min(left, extraByMat.get(m));
      extraByMat.set(m, extraByMat.get(m) - take);
      left -= take;
      if (take > EPS) taken.push({ material: m === "*" ? null : m, qty: take });
    }
    return taken;
  };
  const draws = [];

  for (const day of days) {
    const baselineEnd = pool.find((p) => p.day === day)?.qty ?? 0;
    const poolBefore = previousPoolEnd === null ? (eventsByDay.get(day)?.[0]?.pool_before ?? baselineEnd) + baseDelta + extraSum() : previousPoolEnd;
    for (const l of lotsByDay.get(day) ?? []) {
      const qty = Number(l.qty) || 0;
      if (qty >= 0) extraByMat.set(l.material ?? "*", (extraByMat.get(l.material ?? "*") ?? 0) + qty);
      else baseDelta += qty;
    }
    const todays = [...(eventsByDay.get(day) ?? [])].sort((a, b) => (order.get(a.level) ?? 99) - (order.get(b.level) ?? 99));
    if (todays.length) {
      let baseLeft = Math.max(0, (todays[0].pool_before ?? baselineEnd) + baseDelta);
      for (const e of todays) {
        const level = levels[order.get(e.level)];
        if (!level) continue;
        const wanted = Number(e.wanted) || 0;
        const give = Math.max(0, Math.min(wanted, baseLeft + eligibleExtra(level)));
        const fromBase = Math.min(give, baseLeft);
        baseLeft -= fromBase;
        // The engine's own part of the draw keeps the engine's split by material; the part from the user's lots carries that lot's material.
        const split = (Array.isArray(e.by_material) ? e.by_material : []).filter((m) => m.qty > EPS);
        const splitTotal = split.reduce((sum, m) => sum + m.qty, 0);
        if (fromBase > EPS) {
          if (splitTotal > EPS) for (const m of split) draws.push({ day, level: e.level, material: m.material, qty: round((m.qty / splitTotal) * fromBase) });
          else draws.push({ day, level: e.level, material: null, qty: round(fromBase) });
        }
        for (const t of takeExtra(level, give - fromBase)) draws.push({ day, level: e.level, material: t.material, qty: round(t.qty) });
        baseDelta += (Number(e.qty) || 0) - fromBase;
        const change = give - (Number(e.qty) || 0);
        if (Math.abs(change) > EPS) delta.set(e.level, delta.get(e.level) + change);
        // The first-day 'opening reserve' is stock set aside from today's stock — the level's OPENING, not something received. Only what
        // the user's lots add on top of it is shown as received.
        lotOf.get(e.level).set(day, e.kind === "OPENING_RESERVE" ? Math.max(0, give - (Number(e.qty) || 0)) : give);
      }
    }
    // A level already at / below its Min that no engine event served today (it was waiting, the pool was empty) takes what the pool now
    // holds that it may use, up to its Max — the rule the engine applies the day stock reaches the pool.
    const served = new Set(todays.map((e) => e.level));
    for (const l of levels) {
      if (served.has(l.label) || !(Number(l.target_days) > 0) || !(Number(l.max_days) > 0)) continue;
      const i = l.days.findIndex((d) => d.day === day);
      if (i < 0) continue;
      const start = i === 0 ? l.days[0].reserve + l.days[0].use : (levelClosing.get(l.label).get(l.days[i - 1].day) ?? 0);
      const ahead = (n) => l.days.slice(i, i + Math.floor(n)).reduce((sum, d) => sum + d.use, 0);
      if (start > ahead(l.target_days) + EPS) continue;
      const wanted = ahead(l.max_days) - start;
      const baseAvail = Math.max(0, baselineEnd + baseDelta);
      const give = Math.max(0, Math.min(wanted, baseAvail + eligibleExtra(l)));
      if (give <= 0.5) continue;
      const fromBase = Math.min(give, baseAvail);
      baseDelta -= fromBase;
      if (fromBase > EPS) draws.push({ day, level: l.label, material: null, qty: round(fromBase) });
      for (const t of takeExtra(l, give - fromBase)) draws.push({ day, level: l.label, material: t.material, qty: round(t.qty) });
      delta.set(l.label, delta.get(l.label) + give);
      lotOf.get(l.label).set(day, (lotOf.get(l.label).get(day) ?? 0) + give);
    }
    const raw = baselineEnd + baseDelta + extraSum();
    if (raw < -0.5 && note === null) note = `The pool would be short on ${day}; shown as 0. Check with the engine.`;
    const after = Math.max(0, raw);
    poolRows.push({ day, before: round(Math.max(0, poolBefore)), after: round(after) });
    previousPoolEnd = after;
    for (const l of levels) {
      const base = l.days.find((d) => d.day === day);
      if (!base) continue;
      const prev = lastClosing.get(l.label);
      if (Math.abs(delta.get(l.label)) > EPS) touched.add(l.label);
      // Untouched level: the engine's own number. Once a lot has changed a level it runs forward on its own demand:
      // closing = yesterday + received − use, never below 0 (the engine's old number assumed the old stock).
      const closing = touched.has(l.label) && prev !== undefined
        ? Math.max(0, prev + (lotOf.get(l.label).get(day) ?? 0) - base.use)
        : base.reserve + (touched.has(l.label) ? delta.get(l.label) : 0);
      levelClosing.get(l.label).set(day, round(closing));
      lastClosing.set(l.label, closing);
    }
  }

  const out = levels.map((l) => {
    let previous = null;
    const rows = [];
    for (const d of l.days) {
      const closing = levelClosing.get(l.label).get(d.day) ?? 0;
      const lotQty = lotOf.get(l.label).get(d.day) ?? 0;
      const opening = previous === null ? round(closing - lotQty + d.use) : previous;
      rows.push({
        day: d.day, opening, lot: round(lotQty), use: d.use, closing,
        max_days: wholeDays(closing, d.use), min_stock: round(opening - d.use), min_days: wholeDays(opening - d.use, d.use),
      });
      previous = closing;
    }
    return { label: l.label, rows };
  });
  return { levels: out, pool: poolRows, note, draws };
}
