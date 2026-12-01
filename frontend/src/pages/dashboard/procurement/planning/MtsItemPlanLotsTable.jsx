/*
 * File-Path: frontend/src/pages/dashboard/procurement/planning/MtsItemPlanLotsTable.jsx
 * Domain: PROCUREMENT / MTS PLANNING (PO22 4A Item Plan)
 * Purpose: the Lots table (owner 2026-11-30): every Quantity to Dispatch — engine lots, the user's typed lots and the existing CSN / PO
 *          brought to a date — with ETD, ETA to Port, ETA to Plant, qty, pro-rata, Max / Min Days and what each level and the Pool held just
 *          before → after the lot landed. Copy-with-headers like the other tables; the Excel button exports the same rows (mtsItemPlanExcel.js).
 * Authority: Frontend (rows from mtsLotsTable.js)
 */
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";

const GRID_PROPS = { cellNavigate: true, columnFilter: true, searchBar: true, stickyFirstColumn: true, fitColumnWidths: true, copyTableWithHeaders: true };
const q = (value) => (value === null || value === undefined || value === "" ? "—" : Number(value).toLocaleString("en-IN", { maximumFractionDigits: 3 }));
const arrow = (h) => (h ? `${q(h.before)} → ${q(h.after)}` : "—");

const SELECT = "h-6 max-w-[200px] border border-sky-300 bg-sky-50 px-1 text-xs text-sky-900 outline-none focus:border-sky-600";

function lotColumns(levelLabels, unitLabel, onPick) {
  const uom = unitLabel ? ` (${unitLabel})` : "";
  return [
    { key: "source", label: "Source", width: "80px", copyValue: (r) => r.source },
    { key: "plant_eta", label: "ETA to Plant", width: "110px", render: (r) => <span className="font-semibold">{r.plant_eta}</span>, copyValue: (r) => r.plant_eta },
    { key: "import_etd", label: "Import ETD", width: "110px", render: (r) => r.import_etd ?? "—", copyValue: (r) => r.import_etd ?? "" },
    { key: "port_eta", label: "ETA to Port", width: "110px", render: (r) => r.port_eta ?? "—", copyValue: (r) => r.port_eta ?? "" },
    { key: "qty", label: `Quantity to Dispatch${uom}`, width: "170px", align: "right", render: (r) => q(r.qty), copyValue: (r) => q(r.qty) },
    { key: "pro_rata", label: `Pro-rata${uom}`, width: "120px", align: "right", render: (r) => q(r.pro_rata), copyValue: (r) => q(r.pro_rata) },
    { key: "max_days", label: "Max Days", width: "80px", align: "right", render: (r) => r.max_days ?? "—", copyValue: (r) => r.max_days ?? "" },
    { key: "min_days", label: "Min Days", width: "80px", align: "right", render: (r) => r.min_days ?? "—", copyValue: (r) => r.min_days ?? "" },
    {
      key: "material", label: "Material", width: "230px", copyValue: (r) => r.material ?? "",
      render: (r) => (r.source === "Engine" && r.material_options?.length > 1
        ? <select value={r.pick_material_id ?? ""} onChange={(event) => onPick(r.key, { materialId: event.target.value, vendorId: "" })} className={SELECT} title="Try this projection lot with another item (display only)">{r.material_options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select>
        : r.material ?? "—"),
    },
    {
      key: "vendor", label: "Vendor", width: "200px", copyValue: (r) => r.vendor ?? "",
      render: (r) => (r.source === "Engine" && r.vendor_options?.length
        ? <select value={r.pick_vendor_id ?? ""} onChange={(event) => onPick(r.key, { materialId: r.pick_material_id, vendorId: event.target.value })} className={SELECT} title="Try this projection lot with another vendor (display only)"><option value="">Pick a vendor…</option>{r.vendor_options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select>
        : r.vendor ?? "—"),
    },
    { key: "po_csn", label: "PO / CSN", width: "220px", render: (r) => r.po_csn ?? "—", copyValue: (r) => r.po_csn ?? "" },
    { key: "po_by", label: "PO by", width: "100px", render: (r) => r.po_by ?? "—", copyValue: (r) => r.po_by ?? "" },
    { key: "check", label: "Check", width: "260px", render: (r) => <span className={`whitespace-normal text-xs ${r.too_early ? "font-semibold text-rose-700" : "text-slate-600"}`}>{[r.too_early ? "Too early for this vendor" : "", r.note ?? ""].filter(Boolean).join(" · ")}</span>, copyValue: (r) => [r.too_early ? "Too early for this vendor" : "", r.note ?? ""].filter(Boolean).join(" · ") },
    ...levelLabels.map((label) => ({
      key: `lvl|${label}`, label: `${label} (before → after)`, width: "190px", align: "right",
      render: (r) => arrow(r.levels.find((h) => h.label === label)), copyValue: (r) => arrow(r.levels.find((h) => h.label === label)),
    })),
    { key: "pool", label: "Pool (before → after)", width: "170px", align: "right", render: (r) => arrow(r.pool), copyValue: (r) => arrow(r.pool) },
  ];
}

export default function MtsItemPlanLotsTable({ rows, levelLabels, unitLabel, approximate, onPick }) {
  return (
    <section className="grid gap-1">
      <h3 className="text-sm font-semibold text-slate-800">
        Lots — every Quantity to Dispatch with its dates and where it lands
        {approximate ? <span className="ml-2 bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800">Approximate — includes your quantities</span> : null}
      </h3>
      <ErpDenseGrid {...GRID_PROPS} columns={lotColumns(levelLabels, unitLabel, onPick)} rows={rows} rowKey={(r) => r.key} emptyMessage="No lot in the horizon." maxHeight="30vh" />
    </section>
  );
}
