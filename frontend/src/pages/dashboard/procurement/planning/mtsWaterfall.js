/*
 * File-Path: frontend/src/pages/dashboard/procurement/planning/mtsWaterfall.js
 * Purpose: PO22 4A family table (owner 2026-10-28, docs/mts-planning/PO22-WATERFALL-OWNER-METHOD-2026-10-28.md §13).
 *          Pure helpers: the one plain sentence on top, the Block 2 rows and the Block 2B Material x Level grid.
 *          Every number comes from the backend engine (`plan.waterfall`); nothing is calculated here except sums for display.
 */
const KG = (value) => Math.round(Number(value) || 0).toLocaleString("en-IN");

export function eventText(event) {
  if (event.kind === "OPENING_RESERVE") return "Opening reserve to Max";
  if (event.kind === "RECEIPT") return `Receipt lands in the pool${event.references?.length ? ` (${event.references.map(readableRef).join(", ")})` : ""}`;
  if (event.kind === "WAITING") return "At / below Min — waiting, pool has nothing to give";
  return "At Min — tops up to Max from the pool";
}

/** One row per event day; a receipt shows its material, a top-up shows who gave what. */
export function flowRows(waterfall) {
  return (waterfall?.events ?? []).map((event, index) => ({
    key: `${event.day}|${event.kind}|${event.level}|${index}`,
    day: event.day,
    what: eventText(event),
    level: event.level,
    qty: event.qty,
    detail: event.kind === "RECEIPT" ? event.material ?? "" : (event.by_material ?? []).map((m) => `${m.material}: ${KG(m.qty)}`).join("; "),
    wanted: event.wanted,
    shortfall: event.shortfall,
    pool_before: event.pool_before,
    pool_after: event.pool_after,
    short: event.shortfall > 1,
  }));
}

/** Material x Level grid of one snapshot day: a row per material, a column per level, then Pool and total stock (checksummed). */
export function matrixGrid(waterfall, day) {
  const snapshot = (waterfall?.matrix ?? []).find((s) => s.day === day) ?? (waterfall?.matrix ?? [])[0] ?? null;
  if (!snapshot) return { day: null, levels: [], rows: [], ok: true };
  const levels = snapshot.levels.map((l) => l.level);
  const qtyOf = (list, material) => list.find((m) => m.material === material)?.qty ?? 0;
  const materials = snapshot.closing.map((m) => m.material);
  const rows = materials.map((material) => {
    const cells = snapshot.levels.map((l) => qtyOf(l.by_material, material));
    const pool = qtyOf(snapshot.pool, material);
    const total = qtyOf(snapshot.closing, material);
    const held = cells.reduce((s, q) => s + q, 0) + pool;
    return { material, cells, pool, total, held, ok: Math.abs(held - total) < 1 };
  });
  return { day: snapshot.day, levels, rows, ok: rows.every((r) => r.ok) };
}

/**
 * What a reader sees first: one plain sentence per level that cannot be filled to its Max (owner 2026-12-01). It says which level, how
 * much is missing and from when, that this is the reserve being below Max (not a stock-out), and what supplies it: the next receipt
 * (CSN / PO) or the engine's order, and whether that order's PO-by date has already passed.
 */
/** "Engine lot <material uuid> #2" -> "Engine lot #2": a raw id is never shown to the reader (the material and quantity follow in brackets). */
const readableRef = (ref) => String(ref).replace(/Engine lot [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} #/i, "Engine lot #");

export function waterfallLines(waterfall, futureOrders = [], asOf = null, unit = "KG") {
  const events = waterfall?.events ?? [];
  const firstShort = new Map();
  for (const event of events) {
    if (event.level_kind === "POOL" || !(event.shortfall > 1)) continue;
    if (!firstShort.has(event.level)) firstShort.set(event.level, event);
  }
  if (firstShort.size === 0) return [{ tone: "ok", level: null, text: "Every level is filled to its Max from the pool for the whole horizon. No order is needed for the waterfall." }];
  return [...firstShort.values()].map((event) => {
    const missing = `${KG(event.shortfall)} ${unit || "KG"} missing`;
    const head = event.kind === "OPENING_RESERVE"
      ? `${event.level} cannot be set aside up to its Max today: ${missing} (not a stock-out).`
      : `${event.level} reaches its Min on ${event.day} and the pool cannot refill it to Max: ${missing}.`;
    const receipt = events.filter((e) => e.kind === "RECEIPT" && e.day >= event.day)
      .sort((a, b) => String(a.day).localeCompare(String(b.day)))[0];
    const supply = receipt
      ? ` Next supply: ${receipt.references?.length ? `${receipt.references.map(readableRef).join(", ")} ` : ""}(${receipt.material ?? ""} ${KG(receipt.qty)}) lands ${receipt.day}.`
      : "";
    const order = (futureOrders ?? []).filter((o) => o.po_by && (!o.covers || String(o.covers).includes(String(event.level).replace(/^Exclusive — /, "")) || String(o.covers).includes(event.level)))
      .sort((a, b) => String(a.po_by).localeCompare(String(b.po_by)))[0]
      ?? (futureOrders ?? []).filter((o) => o.po_by).sort((a, b) => String(a.po_by).localeCompare(String(b.po_by)))[0];
    const passed = order && asOf && order.po_by < asOf ? " — its PO-by date has passed" : "";
    const action = order ? ` Engine order: ${order.material_name} ${KG(order.qty)} by ${order.po_by}, lands ${order.eta_plant}${passed}.` : "";
    const none = !receipt && !order ? " No receipt or engine order covers it yet." : "";
    return { tone: String(event.level).startsWith("Exclusive") ? "bad" : "warn", level: event.level, text: `${head}${supply}${action}${none}` };
  });
}
