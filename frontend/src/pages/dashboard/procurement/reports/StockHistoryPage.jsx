/*
 * File-ID: 130.1
 * File-Path: frontend/src/pages/dashboard/procurement/reports/StockHistoryPage.jsx
 * Gate: IN14
 * Domain: PROCUREMENT
 * Purpose: Stock History report — Opening -> per-business-event bucket columns -> Closing,
 *          one row per (Material, Stock Status, Storage Location), for a date range.
 *          Feasibility doc Section 130 is the design SSOT for this page.
 * Authority: Frontend
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import ErpColumnVisibilityDrawer from "../../../../components/ErpColumnVisibilityDrawer.jsx";
import { layoutDrawerProps, useColumnLayouts } from "../../../../shared/columnLayouts/useColumnLayouts.js";
import { pushToast } from "../../../../store/uiToast.js";
import DrawerBase from "../../../../components/layer/DrawerBase.jsx";
import MultiValueFilterField from "../../../../components/inputs/MultiValueFilterField.jsx";
import TransactionCompanySelector from "../../../../components/inputs/TransactionCompanySelector.jsx";
import { resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import ErpScreenScaffold, {
  ErpSectionCard,
} from "../../../../components/templates/ErpScreenScaffold.jsx";
import { useMenu } from "../../../../context/useMenu.js";
import {
  MASTER_PICKER_FETCH_LIMIT,
  useMaterialOptionsQuery,
  useStorageLocationOptionsQuery,
} from "../../../../hooks/queries/useOmMasterQueries.js";
import UomModeSwitcher from "../../../../components/inputs/UomModeSwitcher.jsx";
import { applyUomMode, availableUomModes } from "../../../../shared/uomDisplay.js";
import { useScreenBackInterceptor } from "../../../../hooks/useScreenBackInterceptor.js";
import { listMachines } from "../../om/omApi.js";
import { getStockHistory, getStockHistoryMachineWise } from "../procurementApi.js";

const MATERIAL_TYPE_OPTIONS = ["RM", "PM", "INT", "SFG", "FG"].map((value) => ({ value, label: value }));

// §130.5 — fixed display order + label for each business-event bucket. The
// backend only ever returns a subset of these keys per row (visible_buckets
// tells us which columns actually carry a value anywhere in this executed
// report, per §130.12) — this map is purely presentation, the bucket_code
// -> movement_type mapping itself lives in the DB (stock_history_bucket_map).
const BUCKET_LABELS = {
  INWARD: "Inward",
  INWARD_REV: "Inward Reversal",
  PARTIAL_REV: "Partial Reversal",
  CONS: "Consumption",
  CONS_REV: "Consumption Reversal",
  SALE_DISPATCH: "Sale / Dispatch",
  SALE_DISPATCH_REV: "Dispatch Reversal",
  PID: "PID",
  QA: "QA",
  REJECT: "Reject",
  RETURN: "Return",
  RETURN_REV: "Return Reversal",
  RTV: "RTV",
  RTV_REV: "RTV Reversal",
  SCRAP: "Scrap",
  SCRAP_REV: "Scrap Reversal",
  REPROCESS: "Reprocess",
  TRANSFER: "Transfer",
};
const BUCKET_ORDER = Object.keys(BUCKET_LABELS);

function joinValues(entries) {
  return entries.map((entry) => entry.value).join(",");
}

// §130.11 — no "+" on positive values; color follows the value's sign, not
// its column. Zero renders as "—" (a bucket can be individually zero on one
// row even though it's visible because some other row in the report needed
// it — §130.12 only hides a bucket that is zero on EVERY row). ARGB hex
// values mirror the on-screen Tailwind colors (emerald-700 / rose-700) so
// the §130.14 coloured Excel export matches the live grid exactly.
const POSITIVE_FONT_ARGB = "FF047857";
const NEGATIVE_FONT_ARGB = "FFBE123C";
// amber-100, not amber-50 — amber-50 (#FFFBEB) is nearly imperceptible
// against white in a dense data grid; amber-100 (#FEF3C7) actually reads as
// a distinct fill. Matches the Total row's on-screen fill.
const TOTAL_ROW_FILL_ARGB = "FFFEF3C7";

function formatSignedQuantity(value) {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount) || Math.abs(amount) < 0.000001) {
    return { text: "—", className: "text-slate-400", fontArgb: null };
  }
  const text = Math.abs(amount).toFixed(3);
  return amount > 0
    ? { text, className: "text-emerald-700 font-medium", fontArgb: POSITIVE_FONT_ARGB }
    : { text: `-${text}`, className: "text-rose-700 font-medium", fontArgb: NEGATIVE_FONT_ARGB };
}

function formatBalanceQuantity(value) {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) ? amount.toFixed(3) : "0.000";
}

function dateSpanTooWide(dateFrom, dateTo) {
  if (!dateFrom || !dateTo) return false;
  const from = new Date(`${dateFrom}T00:00:00.000Z`);
  const to = new Date(`${dateTo}T00:00:00.000Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return false;
  return Math.floor((to.getTime() - from.getTime()) / 86400000) > 365;
}

function dateRangeInvalid(dateFrom, dateTo) {
  if (!dateFrom || !dateTo) return false;
  const from = new Date(`${dateFrom}T00:00:00.000Z`);
  const to = new Date(`${dateTo}T00:00:00.000Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return false;
  return to.getTime() < from.getTime();
}

// §138.8 — IN14 "Machine wise stock" drawer bucket set. machine_stock_log has
// no movement_type_code, only source_type (its own CHECK constraint values) --
// this is a genuinely different, smaller bucket set than the main report's
// BUCKET_LABELS above, not a subset of it.
const MACHINE_BUCKET_LABELS = {
  TRANSFER: "Transfer (to Unassigned)",
  CONSUMPTION: "Consumption",
  PID_ADJUSTMENT: "PID Adjustment",
  MANUAL_ALLOT: "Manual Allot",
};

// §138.8 — "Machine wise stock" drawer (business owner, 2026-09-22, full
// depth: real per-machine Opening -> bucket columns -> Closing). Re-runs the
// exact same filter criteria the main Stock History report was last executed
// with, against machine_stock_log instead of get_stock_history(). Own state,
// own grid, own export; the main report's rows are never touched. Only
// rendered when the company actually has MTS machines mapped (see
// hasMtsQuery in the parent component).
function MachineWiseStockHistoryDrawer({ visible, onClose, params }) {
  const query = useQuery({
    queryKey: ["stock-history-machine-wise", params],
    queryFn: () => getStockHistoryMachineWise(params),
    enabled: visible && Boolean(params),
  });
  const rows = Array.isArray(query.data?.data) ? query.data.data : [];
  const visibleBuckets = useMemo(
    () => (Array.isArray(query.data?.visible_buckets) ? query.data.visible_buckets : []),
    [query.data],
  );
  const [exporting, setExporting] = useState(false);

  const columns = useMemo(() => [
    {
      key: "material",
      label: "Material",
      width: "260px",
    },
    { key: "external_code", label: "External Code", width: "150px", render: (row) => row.external_code || "—" },
    { key: "material_type", label: "Type", width: "80px" },
    { key: "uom_code", label: "UOM", width: "80px" },
    { key: "storage_location", label: "SLoc", width: "90px" },
    { key: "machine_label", label: "Machine", width: "150px" },
    {
      key: "opening",
      label: "Opening",
      width: "110px",
      align: "right",
      render: (row) => formatBalanceQuantity(row.opening),
      copyValue: (row) => formatBalanceQuantity(row.opening),
      excelValue: (row) => Number(row.opening ?? 0),
      numFmt: "0.000",
    },
    ...visibleBuckets.map((bucketCode) => ({
      key: `bucket_${bucketCode}`,
      label: MACHINE_BUCKET_LABELS[bucketCode] || bucketCode,
      width: "150px",
      align: "right",
      render: (row) => {
        const { text, className } = formatSignedQuantity(row.buckets?.[bucketCode]);
        return <span className={className}>{text}</span>;
      },
      copyValue: (row) => formatSignedQuantity(row.buckets?.[bucketCode]).text,
      excelColor: (row) => {
        const { fontArgb } = formatSignedQuantity(row.buckets?.[bucketCode]);
        return fontArgb ? { fontArgb } : null;
      },
      excelValue: (row) => Number(row.buckets?.[bucketCode] ?? 0),
      numFmt: "0.000;-0.000",
    })),
    {
      key: "closing",
      label: "Closing",
      width: "110px",
      align: "right",
      render: (row) => formatBalanceQuantity(row.closing),
      copyValue: (row) => formatBalanceQuantity(row.closing),
      excelValue: (row) => Number(row.closing ?? 0),
      numFmt: "0.000",
    },
  ], [visibleBuckets]);

  async function handleExport() {
    if (rows.length === 0) return;
    setExporting(true);
    try {
      const { downloadColoredExcelFile } = await import("../../../../shared/downloadColoredExcelFile.js");
      await downloadColoredExcelFile({
        fileName: `stock_history_machine_wise_${params?.date_from || "from"}_${params?.date_to || "to"}.xlsx`,
        sheetName: "Machine Wise Stock History",
        columns,
        rows,
        getCellValue: (row, column) =>
          typeof column.excelValue === "function" ? column.excelValue(row)
            : typeof column.copyValue === "function" ? column.copyValue(row) : (row?.[column.key] ?? ""),
        getCellColor: (row, column) =>
          typeof column.excelColor === "function" ? column.excelColor(row) : null,
        getRowFillArgb: (row) => (row.is_total ? TOTAL_ROW_FILL_ARGB : null),
      });
    } finally {
      setExporting(false);
    }
  }

  return (
    <DrawerBase
      visible={visible}
      onClose={onClose}
      onEscape={onClose}
      side="center"
      width="min(1240px, calc(100vw - 24px))"
      title="Machine Wise Stock History"
      actions={(
        <>
          <button
            type="button"
            onClick={onClose}
            className="h-8 border border-slate-300 bg-white px-4 text-xs font-semibold uppercase tracking-[0.12em] text-slate-700"
          >
            Close
          </button>
          <button
            type="button"
            onClick={() => void handleExport()}
            disabled={exporting || rows.length === 0}
            className="h-8 border border-sky-700 bg-sky-100 px-4 text-xs font-semibold uppercase tracking-[0.12em] text-sky-950 disabled:opacity-50"
          >
            {exporting ? "Exporting..." : "Export Excel"}
          </button>
        </>
      )}
    >
      <p className="mb-3 text-xs text-slate-500">
        Same filters as the report just executed — company, material types, materials, storage locations, and date range.
      </p>
      {query.isLoading ? (
        <p className="py-6 text-center text-sm text-slate-500">Loading...</p>
      ) : query.error ? (
        <p className="py-6 text-center text-sm text-rose-600">{query.error instanceof Error ? query.error.message : "Failed to load machine-wise stock history."}</p>
      ) : rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-slate-400">No machine-tracked history for this filter.</p>
      ) : (
        <ErpDenseGrid
          columns={columns}
          rows={rows}
          rowKey={(row) => row.row_key}
          virtualize
          rangeSelect
          getRowProps={(row) => (row.is_total ? { className: "bg-amber-100 font-semibold border-t-2 border-amber-300" } : {})}
        />
      )}
    </DrawerBase>
  );
}

export default function StockHistoryPage() {
  const { runtimeContext } = useMenu();
  // Law 12 (single company shown read-only / locked, multi-company = pick
  // from allowed list) — same TransactionCompanySelector pattern as IN03.
  const [companyId, setCompanyId] = useState("");
  useEffect(() => {
    const defaultCompanyId = resolveDefaultTransactionCompanyId(runtimeContext);
    if (defaultCompanyId && !companyId) {
      setCompanyId(defaultCompanyId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeContext]);
  const effectiveCompanyId = companyId || resolveDefaultTransactionCompanyId(runtimeContext);

  const materialsQuery = useMaterialOptionsQuery(
    { status: "ACTIVE", limit: MASTER_PICKER_FETCH_LIMIT, company_id: effectiveCompanyId },
    { enabled: Boolean(effectiveCompanyId) },
  );
  const slocQuery = useStorageLocationOptionsQuery(
    { company_id: effectiveCompanyId, is_active: true, limit: 1000 },
    { enabled: Boolean(effectiveCompanyId) },
  );

  const materialOptions = useMemo(
    () => (materialsQuery.materials ?? []).map((material) => ({
      value: material.id,
      // business owner, 2026-09-26: pace_code must never appear in a
      // material label -- Item Name / Document Name / External Code only.
      label: [material.material_name, material.document_name, material.external_code].filter(Boolean).join(" — ") || "—",
    })),
    [materialsQuery.materials],
  );
  const slocOptions = useMemo(
    () => (slocQuery.storageLocations ?? []).map((sloc) => ({
      value: sloc.id,
      label: sloc.code ? `${sloc.code}${sloc.name ? ` — ${sloc.name}` : ""}` : sloc.name || sloc.id,
    })),
    [slocQuery.storageLocations],
  );

  const [materialTypeValues, setMaterialTypeValues] = useState([]);
  const [materialValues, setMaterialValues] = useState([]);
  const [slocValues, setSlocValues] = useState([]);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const [rawRows, setRawRows] = useState([]);
  const [uomMode, setUomMode] = useState("DEFAULT");
  const [visibleBuckets, setVisibleBuckets] = useState([]);
  // Backend sends every figure in BASE units plus each material's allowed units; the unit
  // switch below only re-derives the display, so changing it needs no new request.
  const rows = useMemo(
    () => rawRows.map((row) => applyUomMode(row, uomMode, { qtyFields: ["opening", "closing"], mapFields: ["buckets"] })),
    [rawRows, uomMode],
  );
  const availableUomKinds = useMemo(() => availableUomModes(rawRows), [rawRows]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState("");
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [submittedParams, setSubmittedParams] = useState(null);
  const [machineWiseOpen, setMachineWiseOpen] = useState(false);

  // §138.8 -- "Machine wise stock" button only shows for a company that
  // actually has MTS machines mapped, same visibility check already
  // established for IN11's "Distribute to Machine" button (§138.13).
  const hasMtsQuery = useQuery({
    queryKey: ["stock-history-has-mts", effectiveCompanyId],
    queryFn: () => listMachines({ po_type: "MTS", company_id: effectiveCompanyId, active: true }),
    enabled: Boolean(effectiveCompanyId),
    select: (data) => (Array.isArray(data) ? data : data?.data ?? []),
  });
  const hasMts = (hasMtsQuery.data ?? []).length > 0;

  const baseColumnDefinitions = useMemo(
    () => [
      { key: "company", label: "Company", width: "100px" },
      { key: "material_type", label: "Type", width: "80px" },
      { key: "material", label: "Material", width: "260px" },
      { key: "external_code", label: "External Code", width: "160px" },
      { key: "uom_code", label: "UOM", width: "80px" },
      { key: "storage_location", label: "SLoc", width: "100px" },
      { key: "stock_status", label: "Status", width: "140px" },
      {
        key: "opening",
        label: "Opening",
        width: "110px",
        align: "right",
        render: (row) => formatBalanceQuantity(row.opening),
        // §130.10 range-copy reads this instead of re-deriving text from the JSX `render` output.
        copyValue: (row) => formatBalanceQuantity(row.opening),
        // Excel export needs the raw number, not the display string above --
        // ExcelJS writes a string-valued cell as text, which can't be SUM()'d.
        excelValue: (row) => Number(row.opening ?? 0),
        numFmt: "0.000",
      },
    ],
    [],
  );

  const bucketColumnDefinitions = useMemo(
    () => visibleBuckets.map((bucketCode) => ({
      key: `bucket_${bucketCode}`,
      label: BUCKET_LABELS[bucketCode] || bucketCode,
      width: "120px",
      align: "right",
      render: (row) => {
        const { text, className } = formatSignedQuantity(row.buckets?.[bucketCode]);
        return <span className={className}>{text}</span>;
      },
      copyValue: (row) => formatSignedQuantity(row.buckets?.[bucketCode]).text,
      excelColor: (row) => {
        const { fontArgb } = formatSignedQuantity(row.buckets?.[bucketCode]);
        return fontArgb ? { fontArgb } : null;
      },
      excelValue: (row) => Number(row.buckets?.[bucketCode] ?? 0),
      numFmt: "0.000;-0.000",
    })),
    [visibleBuckets],
  );

  const closingColumnDefinition = useMemo(
    () => ({
      key: "closing",
      label: "Closing",
      width: "110px",
      align: "right",
      render: (row) => formatBalanceQuantity(row.closing),
      copyValue: (row) => formatBalanceQuantity(row.closing),
      excelValue: (row) => Number(row.closing ?? 0),
      numFmt: "0.000",
    }),
    [],
  );

  const columnDefinitions = useMemo(
    () => [...baseColumnDefinitions, ...bucketColumnDefinitions, closingColumnDefinition],
    [baseColumnDefinitions, bucketColumnDefinitions, closingColumnDefinition],
  );

  // Common column picker (visibility + order, up to 3 saved layouts per user).
  const layoutMessage = useCallback((message, tone) => pushToast({ message, tone }), []);
  const layout = useColumnLayouts("IN14", columnDefinitions, layoutMessage);
  const gridColumns = layout.columns;

  const searchDisabled = !companyId || !dateFrom || !dateTo || dateSpanTooWide(dateFrom, dateTo) || dateRangeInvalid(dateFrom, dateTo);

  // Search across every visible column. A material's Total row is the sum of ALL its rows, so it is shown only when
  // every one of that material's rows is shown -- a Total over a partly hidden set would be a wrong number.
  const [allColumnSearch, setAllColumnSearch] = useState("");
  const searchView = useMemo(() => {
    const needle = allColumnSearch.trim().toLowerCase();
    const detailRows = rows.filter((row) => !row.is_total);
    if (!needle) return { rows, shown: detailRows.length, total: detailRows.length, hiddenTotals: 0 };
    const cellText = (column, row) => (typeof column.copyValue === "function" ? String(column.copyValue(row) ?? "") : String(row?.[column.key] ?? ""));
    const matching = new Set(
      detailRows.filter((row) => gridColumns.some((column) => cellText(column, row).toLowerCase().includes(needle))).map((row) => row.row_key),
    );
    const detailByMaterial = new Map();
    for (const row of detailRows) detailByMaterial.set(row.material_id, [...(detailByMaterial.get(row.material_id) ?? []), row]);
    let hiddenTotals = 0;
    const visible = rows.filter((row) => {
      if (!row.is_total) return matching.has(row.row_key);
      const group = detailByMaterial.get(row.material_id) ?? [];
      const shownInGroup = group.filter((member) => matching.has(member.row_key)).length;
      if (shownInGroup > 0 && shownInGroup < group.length) hiddenTotals += 1;
      return group.length > 0 && shownInGroup === group.length;
    });
    return { rows: visible, shown: matching.size, total: detailRows.length, hiddenTotals };
  }, [rows, gridColumns, allColumnSearch]);
  const displayedRows = searchView.rows;

  const handleSearch = useCallback(async () => {
    setError("");
    setAllColumnSearch("");
    if (!companyId) {
      setError("Select a company first.");
      return;
    }
    if (!dateFrom || !dateTo) {
      setError("Date range is required.");
      return;
    }
    if (dateSpanTooWide(dateFrom, dateTo)) {
      setError("Date range cannot exceed 365 days.");
      return;
    }
    if (dateRangeInvalid(dateFrom, dateTo)) {
      setError("Date To cannot be earlier than Date From.");
      return;
    }
    setLoading(true);
    setSearched(true);
    // Captured once here so the "Machine wise stock" drawer (§138.8) re-runs
    // the EXACT same criteria this search was executed with.
    const params = {
      company_ids: companyId,
      material_types: joinValues(materialTypeValues) || undefined,
      material_ids: joinValues(materialValues) || undefined,
      storage_location_ids: joinValues(slocValues) || undefined,
      date_from: dateFrom,
      date_to: dateTo,
    };
    try {
      const response = await getStockHistory(params);
      setRawRows(Array.isArray(response?.data) ? response.data : []);
      setVisibleBuckets(Array.isArray(response?.visible_buckets) ? response.visible_buckets : []);
      setSubmittedParams(params);
      setPage(2);
    } catch (searchError) {
      setRawRows([]);
      setVisibleBuckets([]);
      setError(searchError instanceof Error ? searchError.message : "STOCK_HISTORY_FETCH_FAILED");
    } finally {
      setLoading(false);
    }
  }, [companyId, materialTypeValues, materialValues, slocValues, dateFrom, dateTo]);

  // Page 1 (Filters) <-> Page 2 (Output Grid) — same pattern as IN02/IN03,
  // no workspace/maintenance toggle since Stock History has no maintenance
  // mode at all (§130.16).
  useScreenBackInterceptor(() => {
    if (page !== 2) return false;
    setPage(1);
    return true;
  });

  useEffect(() => {
    function handleExecuteShortcut(event) {
      if (event.key !== "F8" || loading) return;
      event.preventDefault();
      void handleSearch();
    }
    window.addEventListener("keydown", handleExecuteShortcut);
    return () => window.removeEventListener("keydown", handleExecuteShortcut);
  }, [loading, handleSearch]);

  const [exporting, setExporting] = useState(false);
  async function handleExportExcel() {
    setExporting(true);
    try {
      // Dynamic import — exceljs only ever loads once Export is actually
      // clicked, never as part of this page's own bundle.
      const { downloadColoredExcelFile } = await import("../../../../shared/downloadColoredExcelFile.js");
      await downloadColoredExcelFile({
        fileName: `stock_history_${dateFrom || "from"}_${dateTo || "to"}.xlsx`,
        sheetName: "Stock History",
        columns: gridColumns,
        // Exports what the grid shows (search included), like the other reports.
        rows: displayedRows,
        getCellValue: (row, column) =>
          typeof column.excelValue === "function" ? column.excelValue(row)
            : typeof column.copyValue === "function" ? column.copyValue(row) : (row?.[column.key] ?? ""),
        getCellColor: (row, column) =>
          typeof column.excelColor === "function" ? column.excelColor(row) : null,
        // §130.13 — the same distinct fill the Total row gets on screen.
        getRowFillArgb: (row) => (row.is_total ? TOTAL_ROW_FILL_ARGB : null),
      });
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "STOCK_HISTORY_EXPORT_FAILED");
    } finally {
      setExporting(false);
    }
  }

  return (
    <ErpScreenScaffold
      eyebrow="Inventory Reports"
      title="Stock History"
      notices={error ? [{ key: "stock-history-error", tone: "error", message: error }] : []}
      actions={
        page === 1
          ? [
              {
                key: "search",
                label: loading ? "Executing..." : "Execute",
                tone: "primary",
                hint: "F8",
                onClick: () => void handleSearch(),
                disabled: loading || searchDisabled,
              },
            ]
          : [
              {
                key: "back",
                label: "Back to Filters",
                hint: "Esc",
                onClick: () => setPage(1),
              },
              {
                key: "columns",
                label: "Columns",
                onClick: () => setColumnsOpen(true),
              },
              {
                key: "export",
                label: exporting ? "Exporting..." : "Export Excel",
                onClick: () => void handleExportExcel(),
                disabled: exporting || rows.length === 0,
              },
              // §138.8 -- hidden entirely (not just disabled) for a company
              // with no MTS machines mapped, per business owner's own words.
              ...(hasMts ? [{
                key: "machine-wise",
                label: "Machine Wise Stock",
                onClick: () => setMachineWiseOpen(true),
              }] : []),
              {
                key: "search",
                label: loading ? "Executing..." : "Execute Again",
                tone: "primary",
                hint: "F8",
                onClick: () => void handleSearch(),
                disabled: loading || searchDisabled,
              },
            ]
      }
    >
      {page === 1 ? (
        <div className="grid gap-4">
          <ErpSectionCard eyebrow="Page 1" title="Filters">
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              <TransactionCompanySelector
                runtimeContext={runtimeContext}
                value={companyId}
                onChange={setCompanyId}
                label="Company"
              />
              <MultiValueFilterField
                label="Material Type"
                placeholder="All material types"
                value={materialTypeValues}
                onChange={setMaterialTypeValues}
                options={MATERIAL_TYPE_OPTIONS}
              />
              <MultiValueFilterField
                label="Material"
                placeholder="All materials"
                value={materialValues}
                onChange={setMaterialValues}
                options={materialOptions}
                loadError={
                  !effectiveCompanyId
                    ? "Company not resolved yet — select Company above."
                    : materialsQuery.isError
                      ? `${materialsQuery.error?.code ?? ""} ${materialsQuery.error?.message ?? "Unknown error"}`.trim()
                      : ""
                }
              />
              <MultiValueFilterField
                label="Storage Location"
                placeholder="All storage locations"
                value={slocValues}
                onChange={setSlocValues}
                options={slocOptions}
                loadError={slocQuery.isError ? `${slocQuery.error?.code ?? ""} ${slocQuery.error?.message ?? "Unknown error"}`.trim() : ""}
              />

              <label className="grid gap-1 text-sm text-slate-700">
                <span className="font-medium text-slate-800">Date From</span>
                <input
                  type="date"
                  value={dateFrom}
                  onChange={(event) => setDateFrom(event.target.value)}
                  className="min-h-9 border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                />
              </label>

              <label className="grid gap-1 text-sm text-slate-700">
                <span className="font-medium text-slate-800">Date To</span>
                <input
                  type="date"
                  value={dateTo}
                  onChange={(event) => setDateTo(event.target.value)}
                  className="min-h-9 border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                />
              </label>
            </div>

            {dateRangeInvalid(dateFrom, dateTo) ? (
              <div className="mt-3 text-sm text-rose-700">Date To cannot be earlier than Date From.</div>
            ) : null}
            {dateSpanTooWide(dateFrom, dateTo) ? (
              <div className="mt-3 text-sm text-rose-700">Date range cannot exceed 365 days.</div>
            ) : null}

            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => void handleSearch()}
                disabled={loading || searchDisabled}
                className="rounded bg-sky-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {loading ? "Executing..." : "Execute"}
              </button>
            </div>
          </ErpSectionCard>
        </div>
      ) : (
        <div className="grid gap-4">
          <ErpSectionCard eyebrow="Page 2" title="Stock History Output Grid">
            <div className="mb-3 flex justify-start">
              <button
                type="button"
                onClick={() => setPage(1)}
                className="rounded border border-slate-300 px-4 py-2 text-sm text-slate-600 transition-colors hover:bg-slate-50"
              >
                Back to Filters
              </button>
            </div>
            {!searched ? (
              <div className="border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-sm text-slate-500">
                Set filters and click Execute to view stock history.
              </div>
            ) : (
              <>
                <UomModeSwitcher modes={availableUomKinds} value={uomMode} onChange={setUomMode} />
                <div className="mb-2 text-xs text-slate-500">
                  Click and drag (or Shift+Click / Shift+Arrow) to select a range, then Ctrl+C to copy — same as Excel.
                </div>
                <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
                  <label className="min-w-[260px] flex-1 text-xs font-semibold uppercase tracking-[0.1em] text-slate-600">
                    Search all columns
                    <input
                      type="search"
                      value={allColumnSearch}
                      onChange={(event) => setAllColumnSearch(event.target.value)}
                      placeholder="Material, code, SLoc, status, quantity..."
                      className="mt-1 h-9 w-full rounded border border-slate-300 bg-white px-3 text-sm font-normal normal-case tracking-normal text-slate-900 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-100"
                    />
                  </label>
                  <span className="pb-2 text-sm text-slate-500">
                    {loading ? "Loading..." : `${searchView.shown} of ${searchView.total} rows`}
                  </span>
                </div>
                {searchView.hiddenTotals > 0 ? (
                  <p className="mb-2 text-xs text-amber-700">
                    Total rows show only for materials where every row matches the search.
                  </p>
                ) : null}
                <ErpDenseGrid
                  columns={gridColumns}
                  rows={displayedRows}
                  rowKey={(row) => row.row_key}
                  virtualize
                  rangeSelect
                  // §130.13 — each material's own Total row gets a distinct fill
                  // so it reads as a subtotal, not just another data row.
                  getRowProps={(row) =>
                    row.is_total
                      ? { className: "bg-amber-100 font-semibold border-t-2 border-amber-300" }
                      : {}
                  }
                  emptyMessage={loading ? "Executing..." : allColumnSearch.trim() ? "No row matches this search." : "No stock history matched the selected filters."}
                />
              </>
            )}
          </ErpSectionCard>
        </div>
      )}

      <ErpColumnVisibilityDrawer
        visible={columnsOpen}
        {...layoutDrawerProps(layout)}
        onClose={() => setColumnsOpen(false)}
      />

      <MachineWiseStockHistoryDrawer
        visible={machineWiseOpen}
        onClose={() => setMachineWiseOpen(false)}
        params={submittedParams}
      />
    </ErpScreenScaffold>
  );
}
