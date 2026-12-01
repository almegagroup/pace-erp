/*
 * File-Path: frontend/src/pages/dashboard/procurement/planning/MtsItemPlanLevelGrid.jsx
 * Domain: PROCUREMENT / MTS PLANNING (PO22 4A Item Plan)
 * Purpose: the one wide table for a family (owner 2026-12-01): Date, ETA to Plant qty, Quantity to Dispatch (typed here), then every level
 *          (Exclusive, each Group) side by side — Opening, Received / top-up, Pro-rata, Closing, Max Days, Min Stock, Min Days — then the
 *          Pool and the day's PO / CSN, qty, supplier, status. A try-on table: nothing is saved, the engine's data and calculation are
 *          never changed; the instant numbers are approximate (Preview changes is the exact engine result).
 * Authority: Frontend (rows from mtsLevelGrid.js on top of backend `levels_daily` / `waterfall.events`)
 */
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";

const GRID_PROPS = { cellNavigate: true, columnFilter: true, searchBar: true, stickyFirstColumn: true, fitColumnWidths: true, copyTableWithHeaders: true };
const q = (value) => (value === null || value === undefined || value === "" ? "" : Number(value).toLocaleString("en-IN", { maximumFractionDigits: 3 }));

export default function MtsItemPlanLevelGrid({ rows, spec, qtyColumn, approximate, note }) {
  if (!rows.length || !spec.length) return null;
  const columns = spec.map((c) => {
    const base = { key: c.key, label: c.label, width: c.width, align: c.align, copyValue: (r) => { const v = c.value(r); return v === null || v === undefined ? "" : String(v); } };
    if (c.key === "dispatch" && qtyColumn) return { ...base, filterable: false, render: (r) => qtyColumn.render(r.raw), copyValue: (r) => qtyColumn.copyValue?.(r.raw) ?? "" };
    if (c.key.endsWith("|at_min")) return { ...base, render: (r) => { const v = c.value(r); return v ? <span className="font-semibold text-rose-700">{v}</span> : ""; } };
    if (c.key === "day") return { ...base, render: (r) => <span className="font-semibold">{r.day}</span> };
    if (["pool", "po_csn", "doc_qty", "supplier", "status", "note"].includes(c.key)) return { ...base, render: (r) => <span className="whitespace-normal text-xs">{c.value(r) ?? ""}</span> };
    return { ...base, render: (r) => { const v = c.value(r); return typeof v === "number" ? (c.key.endsWith("days") || c.key.endsWith("days_target") ? String(v) : q(v)) : v ?? ""; } };
  });
  return (
    <section className="grid gap-1">
      <h3 className="text-sm font-semibold text-slate-800">
        Family table — every level side by side, with the Pool and the day&apos;s PO / CSN
        {approximate ? <span className="ml-2 bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800" title="Instant calculation on your typed quantities. Press Preview changes for the exact engine result.">Approximate — your quantities</span> : null}
      </h3>
      {note ? <div className="border border-amber-300 bg-amber-50 p-1.5 text-xs text-amber-900">{note}</div> : null}
      <ErpDenseGrid {...GRID_PROPS} columns={columns} rows={rows} rowKey={(r) => r.day} maxHeight="60vh" />
    </section>
  );
}
