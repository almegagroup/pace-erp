/*
 * File-Path: frontend/src/pages/dashboard/procurement/planning/MtsItemPlanLotDistribution.jsx
 * Domain: PROCUREMENT / MTS PLANNING (PO22 4A Item Plan)
 * Purpose: Lot distribution (owner 2026-12-01): one row per lot — CSN / PO, engine lot, your lot, and the stock before the plan — with what
 *          each level took from it, what is still undrawn and the dates it was drawn. Stock in the pool is not tied to one lot, so this
 *          applies the engine's own FEFO rule to the draws (mtsLotDistribution.js); it is labelled as such.
 * Authority: Frontend (rows from mtsLotDistribution.js; the engine's data and calculation are not changed)
 */
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import { distributionTable } from "./mtsLotDistribution.js";

const GRID_PROPS = { cellNavigate: true, columnFilter: true, searchBar: true, stickyFirstColumn: true, fitColumnWidths: true, copyTableWithHeaders: true };
const q = (value) => (value === null || value === undefined || value === "" ? "" : Number(value).toLocaleString("en-IN", { maximumFractionDigits: 3 }));

export default function MtsItemPlanLotDistribution({ distribution, levelLabels, unitLabel, approximate }) {
  const table = distributionTable(distribution, levelLabels);
  if (!table.rows.length) return null;
  const uom = unitLabel ? ` (${unitLabel})` : "";
  const columns = [
    { key: "lot", label: "Lot", width: "260px", render: (r) => <span className="font-semibold">{r.lot}</span>, copyValue: (r) => r.lot },
    { key: "landed", label: "Landed", width: "100px", render: (r) => r.landed || "before the plan", copyValue: (r) => r.landed },
    { key: "qty", label: `Qty${uom}`, width: "110px", align: "right", render: (r) => q(r.qty), copyValue: (r) => q(r.qty) },
    ...levelLabels.map((label, i) => ({ key: `lvl${i}`, label: `${label} took${uom}`, width: "170px", align: "right", render: (r) => q(r.levels[i]) || "—", copyValue: (r) => q(r.levels[i]) })),
    { key: "remaining", label: `Not drawn yet${uom}`, width: "140px", align: "right", render: (r) => q(r.remaining), copyValue: (r) => q(r.remaining) },
    { key: "dates", label: "Drawn on", width: "300px", render: (r) => <span className="whitespace-normal text-xs">{r.dates}</span>, copyValue: (r) => r.dates },
  ];
  return (
    <section className="grid gap-1">
      <h3 className="text-sm font-semibold text-slate-800">
        Lot distribution — which lot fed which level
        <span className="ml-2 bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800" title="Pool stock is not tied to one lot; the earlier lot is drawn first (FEFO), as the engine does.">{approximate ? "Approximate — includes your quantities" : "FEFO attribution"}</span>
      </h3>
      <ErpDenseGrid {...GRID_PROPS} columns={columns} rows={table.rows} rowKey={(r) => r.key} maxHeight="30vh" />
      {table.unattributed > 0.5 ? <div className="text-xs text-slate-500">{`${q(table.unattributed)} ${unitLabel ?? ""} drawn from the pool could not be tied to a lot (stock the engine held before the plan).`}</div> : null}
    </section>
  );
}
