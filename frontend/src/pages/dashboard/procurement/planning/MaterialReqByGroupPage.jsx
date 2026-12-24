/*
 * File-Path: frontend/src/pages/dashboard/procurement/planning/MaterialReqByGroupPage.jsx
 * Domain: PROCUREMENT / MTS PLANNING
 * Purpose: PO25 Material Requirement by Group. Page 1 = choose groups, period and strokes;
 *          Page 2 = RM / PM / INT needed per child group (under its mother group).
 * Authority: Frontend (read-only; every number is computed by the backend).
 */

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import DrawerBase from "../../../../components/layer/DrawerBase.jsx";
import MultiValueFilterField from "../../../../components/inputs/MultiValueFilterField.jsx";
import TransactionCompanySelector from "../../../../components/inputs/TransactionCompanySelector.jsx";
import { resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import ErpScreenScaffold, { ErpSectionCard } from "../../../../components/templates/ErpScreenScaffold.jsx";
import { useMenu } from "../../../../context/useMenu.js";
import { useScreenBackInterceptor } from "../../../../hooks/useScreenBackInterceptor.js";
import { getMaterialReqOptions, postMaterialReqReport } from "../procurementApi.js";

const inputClass = "min-h-9 border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-sky-500";

function monthRange(monthValue) {
  if (!/^\d{4}-\d{2}$/.test(monthValue)) return { from: "", to: "" };
  const [year, month] = monthValue.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${monthValue}-01`, to: `${monthValue}-${String(last).padStart(2, "0")}` };
}

function fmt(value, digits = 3) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : "—";
}

// MultiValueFilterField keeps [{ value, label }] entries, never plain strings (bug pattern #16).
const idsOf = (entries) => (Array.isArray(entries) ? entries : []).map((entry) => entry.value).filter(Boolean);

function StrokeDrawer({ row, selection, onChange, onClose }) {
  if (!row) return null;
  const chosen = selection ?? [];
  const isChosen = (id) => chosen.some((s) => s.strokeId === id);
  const toggle = (id) => {
    if (isChosen(id)) onChange(chosen.filter((s) => s.strokeId !== id));
    else onChange([...chosen, { strokeId: id, mt: chosen.length === 0 ? String(row.plan_mt) : "" }]);
  };
  const setMt = (id, mt) => onChange(chosen.map((s) => (s.strokeId === id ? { ...s, mt } : s)));
  const sum = chosen.reduce((total, s) => total + (Number(s.mt) || 0), 0);
  const mismatch = chosen.length > 1 && Math.abs(sum - row.plan_mt) > 0.0005;
  return (
    <DrawerBase
      visible
      onClose={onClose}
      onEscape={onClose}
      side="center"
      width="min(520px, calc(100vw - 24px))"
      title={row.prodshade_label}
      actions={<button type="button" onClick={onClose} className="h-8 border border-slate-300 bg-white px-4 text-xs font-semibold uppercase tracking-[0.12em] text-slate-700">Done</button>}
    >
      <div className="grid gap-2">
        {row.strokes.length === 0 ? <p className="text-sm text-rose-700">No approved stroke.</p> : null}
        {row.strokes.map((stroke) => (
          <div key={stroke.id} className="flex items-center gap-3">
            <label className="flex w-40 items-center gap-2 text-sm text-slate-800">
              <input type="checkbox" checked={isChosen(stroke.id)} onChange={() => toggle(stroke.id)} />
              Stroke {stroke.number}{row.current_stroke?.id === stroke.id ? " (current)" : ""}
            </label>
            {isChosen(stroke.id) ? (
              <label className="flex items-center gap-2 text-sm text-slate-700">
                MT
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={chosen.find((s) => s.strokeId === stroke.id)?.mt ?? ""}
                  onChange={(event) => setMt(stroke.id, event.target.value)}
                  className={`${inputClass} w-28`}
                />
              </label>
            ) : null}
          </div>
        ))}
        {chosen.length > 0 ? <p className="text-xs text-slate-600">Plan MT {fmt(row.plan_mt)} · Entered {fmt(sum)}</p> : null}
        {mismatch ? <p className="text-xs text-amber-700">Entered MT differs from Plan MT.</p> : null}
      </div>
    </DrawerBase>
  );
}

export default function MaterialReqByGroupPage() {
  const { runtimeContext } = useMenu();
  const [page, setPage] = useState(1);
  const [companyId, setCompanyId] = useState("");
  useEffect(() => {
    const defaultCompanyId = resolveDefaultTransactionCompanyId(runtimeContext);
    if (defaultCompanyId && !companyId) setCompanyId(defaultCompanyId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeContext]);
  const effectiveCompanyId = companyId || resolveDefaultTransactionCompanyId(runtimeContext);

  const [motherValues, setMotherValues] = useState([]);
  const [childValues, setChildValues] = useState([]);
  const [periodMode, setPeriodMode] = useState("month");
  const [monthValue, setMonthValue] = useState(() => new Date().toISOString().slice(0, 7));
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  // prodshade_id -> [{ strokeId, mt }] ; absent = default (current stroke, full plan MT)
  const [strokeEdits, setStrokeEdits] = useState({});
  const [drawerRowId, setDrawerRowId] = useState("");
  const [submitted, setSubmitted] = useState(null);
  const [formError, setFormError] = useState("");

  const range = periodMode === "month" ? monthRange(monthValue) : { from: dateFrom, to: dateTo };
  const rangeValid = Boolean(range.from && range.to && range.from <= range.to);

  const optionsQuery = useQuery({
    queryKey: ["procurement", "material-req-by-group", "options", effectiveCompanyId, range.from, range.to],
    enabled: Boolean(effectiveCompanyId) && rangeValid,
    queryFn: () => getMaterialReqOptions({ company_id: effectiveCompanyId, from: range.from, to: range.to }),
  });
  const options = optionsQuery.data;

  const motherOptions = useMemo(() => (options?.mother_groups ?? []).map((g) => ({ value: g.id, label: g.name })), [options]);
  const motherNameById = useMemo(() => new Map((options?.mother_groups ?? []).map((g) => [g.id, g.name])), [options]);
  const childOptions = useMemo(
    () => (options?.child_groups ?? []).map((g) => ({ value: g.id, label: `${motherNameById.get(g.mother_group_id) ?? "—"} › ${g.name}` })),
    [options, motherNameById],
  );
  const childNameById = useMemo(() => new Map((options?.child_groups ?? []).map((g) => [g.id, g.name])), [options]);

  const selectedMotherIds = useMemo(() => new Set(idsOf(motherValues)), [motherValues]);
  const selectedChildIds = useMemo(() => new Set(idsOf(childValues)), [childValues]);
  const gridRows = useMemo(() => {
    if (selectedMotherIds.size === 0 && selectedChildIds.size === 0) return [];
    return (options?.prodshades ?? [])
      .filter((p) => selectedChildIds.has(p.child_group_id) || selectedMotherIds.has(p.mother_group_id))
      .map((p) => ({
        ...p,
        mother_name: motherNameById.get(p.mother_group_id) ?? "—",
        child_name: childNameById.get(p.child_group_id) ?? "—",
      }));
  }, [options, selectedMotherIds, selectedChildIds, motherNameById, childNameById]);

  const effectiveSelection = (row) => {
    const edited = strokeEdits[row.prodshade_id];
    if (edited) return edited;
    return row.current_stroke ? [{ strokeId: row.current_stroke.id, mt: String(row.plan_mt) }] : [];
  };
  const strokeLabel = (row) => {
    const sel = effectiveSelection(row);
    if (sel.length === 0) return "No stroke";
    return sel.map((s) => row.strokes.find((x) => x.id === s.strokeId)?.number ?? "?").join(" + ");
  };

  const pageOneColumns = [
    { key: "mother_name", label: "Mother Group", width: "170px" },
    { key: "child_name", label: "Child Group", width: "170px" },
    { key: "prodshade_label", label: "Prodshade", width: "280px" },
    { key: "plan_mt", label: "Plan MT", width: "100px", align: "right", render: (row) => fmt(row.plan_mt), copyValue: (row) => String(row.plan_mt) },
    {
      key: "stroke",
      label: "Stroke",
      width: "160px",
      copyValue: (row) => strokeLabel(row),
      render: (row) => (
        <button type="button" onClick={() => setDrawerRowId(row.prodshade_id)} className="text-sky-800 underline">
          {strokeLabel(row)}
        </button>
      ),
    },
  ];

  const reportQuery = useQuery({
    queryKey: ["procurement", "material-req-by-group", "report", submitted],
    enabled: Boolean(submitted),
    queryFn: () => postMaterialReqReport(submitted),
  });
  const report = reportQuery.data;
  const [globalSearch, setGlobalSearch] = useState("");
  const [shownRows, setShownRows] = useState(null);

  const reportColumns = useMemo(() => {
    const groups = report?.child_groups ?? [];
    return [
      { key: "material_label", label: "Material", width: "300px" },
      { key: "type", label: "Type", width: "70px" },
      { key: "unit", label: "Unit", width: "70px" },
      ...groups.flatMap((g) => [
        {
          key: `qty_${g.id}`,
          label: `${g.mother_group_name} › ${g.name}`,
          width: "150px",
          align: "right",
          render: (row) => (row.by_child_group[g.id] === undefined ? "" : fmt(row.by_child_group[g.id])),
          copyValue: (row) => (row.by_child_group[g.id] === undefined ? "" : String(row.by_child_group[g.id])),
        },
        {
          key: `avg_${g.id}`,
          label: `Avg Dosage % · ${g.name}`,
          width: "130px",
          align: "right",
          render: (row) => (row.avg_dosage_by_child_group[g.id] === undefined ? "" : fmt(row.avg_dosage_by_child_group[g.id], 4)),
          copyValue: (row) => (row.avg_dosage_by_child_group[g.id] === undefined ? "" : String(row.avg_dosage_by_child_group[g.id])),
        },
      ]),
      { key: "total", label: "Total", width: "120px", align: "right", render: (row) => fmt(row.total), copyValue: (row) => String(row.total) },
    ];
  }, [report]);

  const searchedRows = useMemo(() => {
    const needle = globalSearch.trim().toLowerCase();
    const all = report?.materials ?? [];
    if (!needle) return all;
    return all.filter((row) => reportColumns.some((column) => {
      const value = typeof column.copyValue === "function" ? column.copyValue(row) : row?.[column.key];
      return String(value ?? "").toLowerCase().includes(needle);
    }));
  }, [report, reportColumns, globalSearch]);
  const exportRows = shownRows ?? searchedRows;

  async function handleExport() {
    if (exportRows.length === 0) return;
    const { downloadColoredExcelFile } = await import("../../../../shared/downloadColoredExcelFile.js");
    await downloadColoredExcelFile({
      fileName: `material_requirement_${report?.from ?? "from"}_${report?.to ?? "to"}.xlsx`,
      sheetName: "Requirement",
      columns: reportColumns.map((c) => ({ key: c.key, label: c.label, align: c.align, width: c.width })),
      rows: exportRows,
      getCellValue: (row, column) => {
        const def = reportColumns.find((c) => c.key === column.key);
        const raw = typeof def?.copyValue === "function" ? def.copyValue(row) : row?.[column.key];
        const numeric = column.key.startsWith("qty_") || column.key.startsWith("avg_") || column.key === "total";
        return numeric ? (raw === "" || raw == null ? "" : Number(raw)) : (raw ?? "—");
      },
    });
  }

  function handleGenerate() {
    setFormError("");
    if (!effectiveCompanyId) return setFormError("Select a company.");
    if (!rangeValid) return setFormError("Choose a valid period.");
    if (gridRows.length === 0) return setFormError("Select at least one group.");
    const rows = gridRows.map((row) => ({
      prodshade_id: row.prodshade_id,
      strokes: effectiveSelection(row).map((s) => ({ stroke_id: s.strokeId, mt: Number(s.mt) || 0 })),
    }));
    setSubmitted({ company_id: effectiveCompanyId, from: range.from, to: range.to, rows });
    setPage(2);
  }

  useScreenBackInterceptor(() => {
    if (page !== 2) return false;
    setPage(1);
    return true;
  });

  const drawerRow = gridRows.find((row) => row.prodshade_id === drawerRowId) ?? null;
  const errorMessage = formError || (optionsQuery.error instanceof Error ? optionsQuery.error.message : "")
    || (reportQuery.error instanceof Error ? reportQuery.error.message : "");
  const flagText = { NO_STROKE: "No stroke", NO_PLAN: "No plan", PM_NOT_FIXED: "PM not fixed" };

  return (
    <ErpScreenScaffold
      eyebrow="Procurement Reports"
      title="Material Requirement by Group"
      notices={errorMessage ? [{ key: "matreq-error", tone: "error", message: errorMessage }] : []}
      actions={page === 1
        ? [{ key: "generate", label: "Generate", tone: "primary", onClick: handleGenerate, disabled: optionsQuery.isFetching }]
        : [
          { key: "back", label: "Back", hint: "Esc", onClick: () => setPage(1) },
          { key: "export", label: "Export Excel", onClick: () => void handleExport(), disabled: exportRows.length === 0 },
        ]}
    >
      {page === 1 ? (
        <div className="grid gap-4">
          <ErpSectionCard eyebrow="Page 1" title="Choose">
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              <TransactionCompanySelector runtimeContext={runtimeContext} value={companyId} onChange={setCompanyId} label="Company" />
              <MultiValueFilterField label="Mother Group" placeholder="Select" value={motherValues} onChange={setMotherValues} options={motherOptions} />
              <MultiValueFilterField label="Child Group" placeholder="Select" value={childValues} onChange={setChildValues} options={childOptions} />
              <label className="grid gap-1 text-sm text-slate-700">
                <span className="font-medium text-slate-800">Period</span>
                <select value={periodMode} onChange={(event) => setPeriodMode(event.target.value)} className={inputClass}>
                  <option value="month">Month</option>
                  <option value="range">Date range</option>
                </select>
              </label>
              {periodMode === "month" ? (
                <label className="grid gap-1 text-sm text-slate-700">
                  <span className="font-medium text-slate-800">Month</span>
                  <input type="month" value={monthValue} onChange={(event) => setMonthValue(event.target.value)} className={inputClass} />
                </label>
              ) : (
                <>
                  <label className="grid gap-1 text-sm text-slate-700">
                    <span className="font-medium text-slate-800">From</span>
                    <input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} className={inputClass} />
                  </label>
                  <label className="grid gap-1 text-sm text-slate-700">
                    <span className="font-medium text-slate-800">To</span>
                    <input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} className={inputClass} />
                  </label>
                </>
              )}
            </div>
          </ErpSectionCard>
          <ErpSectionCard eyebrow="Prodshades" title={`${gridRows.length} rows`}>
            <ErpDenseGrid
              columns={pageOneColumns}
              rows={gridRows}
              rowKey={(row) => row.prodshade_id}
              emptyMessage={optionsQuery.isFetching ? "Loading..." : "Select a mother or child group."}
              virtualize
              columnFilter
            />
          </ErpSectionCard>
          <StrokeDrawer
            row={drawerRow}
            selection={drawerRow ? effectiveSelection(drawerRow) : []}
            onChange={(next) => setStrokeEdits((current) => ({ ...current, [drawerRowId]: next }))}
            onClose={() => setDrawerRowId("")}
          />
        </div>
      ) : (
        <div className="grid gap-4">
          <ErpSectionCard eyebrow="Page 2" title={report ? `${report.from} → ${report.to}` : "Report"}>
            {report?.flags?.length ? (
              <p className="mb-2 text-xs text-amber-700">
                {[...new Set(report.flags.map((f) => `${f.prodshade_label}: ${flagText[f.reason] ?? f.reason}`))].join(" · ")}
              </p>
            ) : null}
            <input
              value={globalSearch}
              onChange={(event) => setGlobalSearch(event.target.value)}
              placeholder="Search"
              className="mb-3 h-8 w-full max-w-md rounded border border-slate-300 bg-white px-2.5 text-sm text-slate-800 outline-none focus:border-sky-500"
            />
            <ErpDenseGrid
              columns={reportColumns}
              rows={searchedRows}
              onFilteredRowsChange={setShownRows}
              rowKey={(row) => row.material_id}
              emptyMessage={reportQuery.isFetching ? "Loading..." : "No requirement for this selection."}
              virtualize
              rangeSelect
              columnFilter
            />
          </ErpSectionCard>
        </div>
      )}
    </ErpScreenScaffold>
  );
}
