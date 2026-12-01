/*
 * File-Path: frontend/src/pages/dashboard/procurement/planning/MtsItemPlanLevelBlocks.jsx
 * Domain: PROCUREMENT / MTS PLANNING (PO22 4A Item Plan)
 * Purpose: one table per level (Exclusive, each Group) and one for the Pool, in the Google-sheet column order, recalculated at once
 *          from what the user typed in Quantity to Dispatch (owner 2026-11-30). Display only; numbers come from mtsLevelBlocks.js
 *          (instant, approximate) on top of the engine's own per-level daily records. "Preview changes" gives the exact engine result.
 * Authority: Frontend (reads backend `levels_daily` + `waterfall.events`; calculates nothing the engine owns)
 */
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";

const GRID_PROPS = { cellNavigate: true, columnFilter: true, searchBar: true, stickyFirstColumn: true, fitColumnWidths: true, copyTableWithHeaders: true };
const q = (value) => (value === null || value === undefined || value === "" ? "" : Number(value).toLocaleString("en-IN", { maximumFractionDigits: 3 }));
const d = (value) => (value === null || value === undefined ? "—" : String(value));

export default function MtsItemPlanLevelBlocks({ model, unitLabel }) {
  if (!model.blocks.length) return null;
  const uom = unitLabel ? ` (${unitLabel})` : "";
  const columns = [
    { key: "day", label: "Date", width: "100px", copyValue: (r) => r.day },
    { key: "opening", label: `Opening${uom}`, width: "120px", align: "right", render: (r) => q(r.opening), copyValue: (r) => q(r.opening) },
    { key: "lot", label: `Received (top-up / lot)${uom}`, width: "170px", align: "right", render: (r) => (r.lot ? q(r.lot) : ""), copyValue: (r) => (r.lot ? q(r.lot) : "") },
    { key: "use", label: `Pro-rata Use${uom}`, width: "130px", align: "right", render: (r) => q(r.use), copyValue: (r) => q(r.use) },
    { key: "closing", label: `Closing${uom}`, width: "120px", align: "right", render: (r) => q(r.closing), copyValue: (r) => q(r.closing) },
    { key: "max_days", label: "Max Days", width: "80px", align: "right", render: (r) => d(r.max_days), copyValue: (r) => r.max_days ?? "" },
    { key: "min_stock", label: `Min Stock${uom}`, width: "120px", align: "right", render: (r) => q(r.min_stock), copyValue: (r) => q(r.min_stock) },
    { key: "min_days", label: "Min Days", width: "80px", align: "right", render: (r) => d(r.min_days), copyValue: (r) => r.min_days ?? "" },
  ];
  const poolColumns = [
    { key: "day", label: "Date", width: "100px", copyValue: (r) => r.day },
    { key: "before", label: `Pool before${uom}`, width: "140px", align: "right", render: (r) => q(r.before), copyValue: (r) => q(r.before) },
    { key: "landed", label: "Landed in the pool (PO / CSN · engine lot · your lot)", width: "420px", render: (r) => <span className="whitespace-normal text-xs">{r.landed || ""}</span>, copyValue: (r) => r.landed ?? "" },
    { key: "gave", label: "Given to levels (top-up)", width: "300px", render: (r) => <span className="whitespace-normal text-xs">{r.gave || ""}</span>, copyValue: (r) => r.gave ?? "" },
    { key: "after", label: `Pool after${uom}`, width: "140px", align: "right", render: (r) => q(r.after), copyValue: (r) => q(r.after) },
  ];
  return (
    <section className="grid gap-2">
      <h3 className="text-sm font-semibold text-slate-800">
        Levels — each level and the Pool, day by day
        {model.approximate ? <span className="ml-2 bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800" title="Instant calculation on your typed quantities. Press Preview changes for the exact engine result.">Approximate — your quantities</span> : null}
      </h3>
      {model.note ? <div className="border border-amber-300 bg-amber-50 p-1.5 text-xs text-amber-900">{model.note}</div> : null}
      {model.blocks.map((block) => (
        <div key={block.label} className="grid gap-1">
          <div className="flex flex-wrap items-baseline gap-3 text-xs">
            <span className="text-sm font-semibold text-slate-800">{block.label}</span>
            <span className="text-slate-600">Min {d(block.min_days)} d · Max {d(block.max_days)} d · Critical {d(block.critical_days)} d</span>
            {block.members?.length ? <span className="text-slate-500">Members: {block.members.join(" · ")}</span> : null}
          </div>
          <ErpDenseGrid {...GRID_PROPS} columns={columns} rows={block.rows} rowKey={(r) => r.day} maxHeight="28vh" />
        </div>
      ))}
      <div className="grid gap-1">
        <span className="text-sm font-semibold text-slate-800">Pool (stock not held by any level)</span>
        <ErpDenseGrid {...GRID_PROPS} columns={poolColumns} rows={model.pool} rowKey={(r) => r.day} maxHeight="24vh" />
      </div>
    </section>
  );
}
