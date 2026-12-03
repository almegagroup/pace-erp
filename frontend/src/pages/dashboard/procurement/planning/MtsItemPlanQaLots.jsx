/*
 * File-Path: frontend/src/pages/dashboard/procurement/planning/MtsItemPlanQaLots.jsx
 * Domain: PROCUREMENT / MTS PLANNING (PO22 4A Item Plan)
 * Purpose: stock a GRN has already put into QA is not counted by the plan, but it is never silent (owner 2026-12-03): each QA lot with its
 *          QA / GRN / PO / CSN numbers, the quantity, since when, and the days of cover it adds if it passes. Display only.
 * Authority: Frontend (rows from mtsQaLots.js; numbers from the backend `qa_lots`)
 */
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import { qaLotRows } from "./mtsQaLots.js";

const GRID_PROPS = { cellNavigate: true, columnFilter: true, searchBar: true, stickyFirstColumn: true, fitColumnWidths: true, copyTableWithHeaders: true };
const q = (value) => Number(value).toLocaleString("en-IN", { maximumFractionDigits: 3 });

export default function MtsItemPlanQaLots({ plan }) {
  const model = qaLotRows(plan);
  if (!model.rows.length) return null;
  const columns = [
    { key: "qa_number", label: "QA no.", width: "110px", render: (r) => <span className="font-semibold">{r.qa_number}</span>, copyValue: (r) => r.qa_number },
    { key: "grn", label: "GRN", width: "170px", copyValue: (r) => r.grn },
    { key: "po", label: "PO", width: "160px", copyValue: (r) => r.po },
    { key: "csn", label: "CSN", width: "120px", copyValue: (r) => r.csn },
    { key: "material", label: "Material", width: "260px", copyValue: (r) => r.material },
    { key: "qty", label: "Qty in QA", width: "120px", align: "right", render: (r) => `${q(r.qty)} ${r.uom}`.trim(), copyValue: (r) => q(r.qty) },
    { key: "in_qa", label: "In QA", width: "170px", copyValue: (r) => r.in_qa },
    { key: "days", label: "If it passes", width: "110px", align: "right", render: (r) => <span className="font-semibold text-emerald-800">{r.days}</span>, copyValue: (r) => r.days },
  ];
  return (
    <section className="grid gap-1">
      <h3 className="text-sm font-semibold text-slate-800">
        In QA — not counted in the plan
        <span className="ml-2 bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800">chase QA before ordering</span>
      </h3>
      <p className="border border-amber-300 bg-amber-50 px-2 py-1 text-sm font-semibold text-amber-900">{model.summary}</p>
      <ErpDenseGrid {...GRID_PROPS} columns={columns} rows={model.rows} rowKey={(r) => r.key} maxHeight="24vh" />
    </section>
  );
}
