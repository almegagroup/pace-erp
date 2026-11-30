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
const round = (n) => Math.round(n * 1000) / 1000;

function wholeDays(stock, use) {
  if (!(Number(use) > EPS)) return null;
  return Math.floor(Math.max(0, Number(stock)) / Number(use) + 1e-9);
}

/**
 * @param {{
 *   levels: Array<{ label: string; days: Array<{ day: string; use: number; reserve: number }> }>,
 *   pool: Array<{ day: string; qty: number }>,
 *   events: Array<{ day: string; level: string; kind: string; qty: number; wanted: number; shortfall: number; pool_before?: number }>,
 *   lots: Array<{ day: string; qty: number }>,
 * }} input  levels are narrow → broad (the engine's order); events are the engine's own top-up / waiting rows
 */
export function simulateLevels({ levels, pool, events, lots }) {
  const days = pool.map((p) => p.day);
  const lotByDay = new Map();
  for (const l of lots ?? []) lotByDay.set(l.day, (lotByDay.get(l.day) ?? 0) + Number(l.qty));
  const eventsByDay = new Map();
  for (const e of events ?? []) {
    if (e.kind === "RECEIPT") continue;
    eventsByDay.set(e.day, [...(eventsByDay.get(e.day) ?? []), e]);
  }
  const order = new Map(levels.map((l, i) => [l.label, i]));

  const delta = new Map(levels.map((l) => [l.label, 0]));     // cumulative reserve change per level
  const lotOf = new Map(levels.map((l) => [l.label, new Map()])); // level -> day -> top-up shown as "lot"
  let extraPool = 0;                                              // cumulative pool change vs the engine
  const poolRows = [];
  const levelClosing = new Map(levels.map((l) => [l.label, new Map()]));
  let note = null;
  let previousPoolEnd = null;

  for (const day of days) {
    const baselineEnd = pool.find((p) => p.day === day)?.qty ?? 0;
    const poolBefore = previousPoolEnd === null ? (eventsByDay.get(day)?.[0]?.pool_before ?? baselineEnd) + extraPool : previousPoolEnd;
    const lot = lotByDay.get(day) ?? 0;
    extraPool += lot;
    const todays = [...(eventsByDay.get(day) ?? [])].sort((a, b) => (order.get(a.level) ?? 99) - (order.get(b.level) ?? 99));
    let giveChange = 0;
    if (todays.length) {
      let available = Math.max(0, (todays[0].pool_before ?? baselineEnd) + extraPool);
      for (const e of todays) {
        if (!order.has(e.level)) continue;
        const give = Math.max(0, Math.min(Number(e.wanted) || 0, available));
        available -= give;
        const change = give - (Number(e.qty) || 0);
        if (Math.abs(change) > EPS) delta.set(e.level, delta.get(e.level) + change);
        lotOf.get(e.level).set(day, give);
        giveChange += change;
      }
    }
    extraPool -= giveChange;
    const raw = baselineEnd + extraPool;
    if (raw < -0.5 && note === null) note = `The pool would be short on ${day}; shown as 0. Check with the engine.`;
    const after = Math.max(0, raw);
    poolRows.push({ day, before: round(Math.max(0, poolBefore)), after: round(after) });
    previousPoolEnd = after;
    for (const l of levels) {
      const base = l.days.find((d) => d.day === day);
      if (base) levelClosing.get(l.label).set(day, round(base.reserve + delta.get(l.label)));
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
  return { levels: out, pool: poolRows, note };
}
