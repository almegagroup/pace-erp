/*
 * PO22 Item Plan — which lot fed which level (owner 2026-12-01). Stock in the pool is not tied to one lot, so this applies the
 * engine's own FEFO rule to the draws: for every draw the stock before the plan goes first, then the earlier lot, then the later one,
 * and a draw can only use a lot that has already landed. Pure. What no lot can cover is reported (`unattributed`), never invented.
 */
const EPS = 0.0005;
const round = (n) => Math.round(n * 1000) / 1000 + 0;

/**
 * @param {{ openingByMaterial: Record<string, number>,
 *           receipts: Array<{ key: string, label: string, day: string, material: string, qty: number }>,
 *           draws: Array<{ day: string, level: string, material: string|null, qty: number }> }} input
 */
export function distributeLots({ openingByMaterial, receipts, draws }) {
  const lots = [
    ...Object.entries(openingByMaterial ?? {}).filter(([, qty]) => qty > EPS)
      .map(([material, qty]) => ({ key: `opening|${material}`, label: `Stock before the plan (${material})`, day: "0000-00-00", material, qty: Number(qty), kind: "OPENING" })),
    ...(receipts ?? []).filter((r) => r.qty > EPS).map((r) => ({ ...r, kind: "RECEIPT" })),
  ].map((l) => ({ ...l, left: l.qty, drawn: 0, byLevel: {}, dates: [] }));
  lots.sort((a, b) => a.day.localeCompare(b.day));
  const attributions = [];
  let unattributed = 0;
  for (const draw of [...(draws ?? [])].sort((a, b) => a.day.localeCompare(b.day))) {
    let need = draw.qty;
    for (const lot of lots) {
      if (need <= EPS) break;
      if (lot.left <= EPS || lot.day > draw.day) continue;
      if (draw.material !== null && draw.material !== undefined && lot.material !== draw.material) continue;
      const take = Math.min(need, lot.left);
      lot.left -= take; lot.drawn += take; need -= take;
      lot.byLevel[draw.level] = round((lot.byLevel[draw.level] ?? 0) + take);
      if (!lot.dates.includes(draw.day)) lot.dates.push(draw.day);
      attributions.push({ day: draw.day, level: draw.level, key: lot.key, label: lot.label, qty: round(take) });
    }
    if (need > EPS) unattributed += need;
  }
  return {
    lots: lots.map((l) => ({ key: l.key, label: l.label, day: l.day === "0000-00-00" ? null : l.day, material: l.material, kind: l.kind, qty: round(l.qty), drawn: round(l.drawn), remaining: round(l.left), byLevel: l.byLevel, dates: l.dates })),
    attributions, unattributed: round(unattributed),
  };
}

/** One row per lot for the screen and the Excel: a KG column per level, what is left, the dates it was drawn. */
export function distributionTable(distribution, levelLabels) {
  return {
    levelLabels,
    unattributed: distribution?.unattributed ?? 0,
    rows: (distribution?.lots ?? []).map((l) => ({
      key: l.key, lot: l.label, landed: l.day ?? "", material: l.material ?? "", qty: l.qty,
      levels: levelLabels.map((label) => l.byLevel[label] ?? 0), remaining: l.remaining, dates: [...l.dates].sort().join(", "),
    })),
  };
}
