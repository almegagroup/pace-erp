/*
 * PO22 Item Plan — the one wide table (owner 2026-12-01), like the Google sheet but for a family:
 *   Date | ETA to Plant (family qty) | Quantity to Dispatch | [per level: Opening, Received / top-up, Pro-rata, Closing, Max Days,
 *   Min Stock, Min Days] | Pool | PO / CSN | Qty | Supplier | Status | Note
 * Pure: rows are the saved plan's day rows with the typed quantities applied (sheetGrid) joined with the instant level / pool numbers
 * (levelBlocks → mtsLevelSim). One column spec drives both the screen and the Excel so they cannot differ.
 */
const n = (value) => (value === null || value === undefined ? "—" : Math.round(Number(value) * 1000) / 1000 + 0);
const fmt = (value) => (value === null || value === undefined ? "—" : Math.round(Number(value) || 0).toLocaleString("en-IN"));

export function levelGridRows({ sheetGrid, model, statusLabel = (status) => status }) {
  return (sheetGrid ?? []).map((g) => {
    const levels = (model?.blocks ?? []).map((block) => {
      const r = block.rows.find((x) => x.day === g.day);
      return r ? { label: block.label, opening: r.opening, lot: r.lot, use: r.use, closing: r.closing, max_days: r.max_days, min_stock: r.min_stock, min_days: r.min_days, min_days_target: r.min_days_target, max_days_target: r.max_days_target, min_kg: r.min_kg, max_kg: r.max_kg, at_min: r.at_min } : null;
    }).filter(Boolean);
    const p = (model?.pool ?? []).find((x) => x.day === g.day);
    const docs = (g.events ?? []).map((e) => ({
      tag: e.kind === "ENGINE" ? "Engine lot (projection)" : e.kind === "YOU" ? "Your lot" : statusLabel(e.status) ?? "",
      reference: e.kind === "ARRIVAL" ? e.reference ?? "" : e.kind === "ENGINE" ? (e.po_by ? `PO by ${e.po_by}` : "") : "",
      qty: e.qty, member: e.member ?? "", vendor: e.vendor ?? "", why: e.why ?? "",
    }));
    return {
      day: g.day, eta_qty: g.arrivals || 0, dispatch: g.planned_lot || 0, raw: g,
      levels, pool: p ? { before: p.before, after: p.after, landed: p.landed ?? "", gave: p.gave ?? "" } : null, docs,
    };
  });
}

const LEVEL_PARTS = [
  ["opening", "Opening", "right"], ["received", "Received / top-up", "right"], ["use", "Pro-rata", "right"], ["closing", "Closing", "right"],
  ["max_days", "Max Days", "right"], ["min_stock", "Min Stock", "right"], ["min_days", "Min Days", "right"],
  // The level's own Min / Max (what the engine compares the level with): days, and KG = days × its coming daily use; flag when at / below Min.
  ["min_days_target", "Min (days)", "right"], ["min_kg", "Min (KG)", "right"], ["max_days_target", "Max (days)", "right"], ["max_kg", "Max (KG)", "right"], ["at_min", "At / below Min", "left"],
];

/** @returns {Array<{key:string,label:string,width:string,align?:string,value:(row:any)=>string|number|null}>} */
export function levelGridSpec(levelLabels, unitLabel) {
  const uom = unitLabel ? ` (${unitLabel})` : "";
  const join = (row, pick) => row.docs.map(pick).filter((x) => x !== "" && x !== null && x !== undefined).join(" / ");
  const cols = [
    { key: "day", label: "Date", width: "100px", value: (r) => r.day },
    { key: "eta_qty", label: `ETA to Plant${uom}`, width: "130px", align: "right", value: (r) => r.eta_qty || null },
    { key: "dispatch", label: `Quantity to Dispatch${uom}`, width: "170px", align: "right", value: (r) => r.dispatch || null },
  ];
  levelLabels.forEach((label, i) => {
    for (const [part, text, align] of LEVEL_PARTS) {
      const days = part.endsWith("days") || part.endsWith("days_target");
      cols.push({
        key: `lvl${i}|${part}`, label: `${label} — ${text}`, width: days || part === "at_min" ? "100px" : "120px", align,
        value: (r) => {
          const l = r.levels.find((x) => x.label === label);
          if (!l) return null;
          if (part === "at_min") return l.at_min ? "AT / BELOW MIN" : "";
          const v = part === "received" ? l.lot : l[part];
          return part === "received" && !v ? null : v === null || v === undefined ? null : n(v);
        },
      });
    }
  });
  cols.push(
    { key: "pool", label: `Pool before → after${uom}`, width: "170px", align: "right", value: (r) => (r.pool ? `${fmt(r.pool.before)} → ${fmt(r.pool.after)}` : null) },
    { key: "po_csn", label: "PO / CSN", width: "240px", value: (r) => join(r, (d) => d.reference) },
    { key: "doc_qty", label: `Qty${uom}`, width: "110px", align: "right", value: (r) => join(r, (d) => fmt(d.qty)) },
    { key: "supplier", label: "Supplier", width: "200px", value: (r) => join(r, (d) => d.vendor) },
    { key: "status", label: "Status", width: "190px", value: (r) => join(r, (d) => d.tag) },
    { key: "note", label: "Given to levels / landed in the pool", width: "320px", value: (r) => [r.pool?.landed, r.pool?.gave ? `to levels: ${r.pool.gave}` : ""].filter(Boolean).join(" · ") },
  );
  return cols;
}
