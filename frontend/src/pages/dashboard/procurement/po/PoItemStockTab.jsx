/*
 * File-Path: frontend/src/pages/dashboard/procurement/po/PoItemStockTab.jsx
 * Domain: PROCUREMENT
 * Purpose: PO24 "Item Stock" tab -- pick company + items, then one row per company / item: Current Stock (Unrestricted), QA Stock,
 *          In-transit, Open Qty (open POs only; cancelled POs and knocked-off qty are never counted). Same ACL as PO24.
 * Authority: Frontend
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueries } from "@tanstack/react-query";
import ErpColumnVisibilityDrawer from "../../../../components/ErpColumnVisibilityDrawer.jsx";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import MultiValueFilterField from "../../../../components/inputs/MultiValueFilterField.jsx";
import { layoutDrawerProps, useColumnLayouts } from "../../../../shared/columnLayouts/useColumnLayouts.js";
import { pushToast } from "../../../../store/uiToast.js";
import { buildTransactionCompanyList, resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import ErpScreenScaffold, { ErpSectionCard } from "../../../../components/templates/ErpScreenScaffold.jsx";
import { useMenu } from "../../../../context/useMenu.js";
import { useScreenBackInterceptor } from "../../../../hooks/useScreenBackInterceptor.js";
import { MASTER_PICKER_FETCH_LIMIT } from "../../../../hooks/queries/useOmMasterQueries.js";
import { listMaterials } from "../../om/omApi.js";
import { getPoItemStockReport } from "../procurementApi.js";

const pill = (on) => `rounded-full border px-2.5 py-1 text-xs font-medium ${on ? "border-sky-500 bg-sky-50 text-sky-700" : "border-slate-200 bg-white text-slate-500 hover:border-slate-300"}`;
const ITEM_TYPES = ["RM", "PM", "INT", "SFG", "FG"];
const qty = (value) => (value === null || value === undefined ? "" : Number(value).toLocaleString("en-IN", { maximumFractionDigits: 3 }));

export default function PoItemStockTab({ tabBar }) {
  const { runtimeContext } = useMenu();
  const companies = useMemo(() => buildTransactionCompanyList(runtimeContext), [runtimeContext]);
  const defaultCompanyId = resolveDefaultTransactionCompanyId(runtimeContext);
  const [companyIds, setCompanyIds] = useState([]);
  useEffect(() => {
    if (companyIds.length === 0 && defaultCompanyId) setCompanyIds([defaultCompanyId]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultCompanyId]);
  const effectiveCompanyIds = companyIds.length > 0 ? companyIds : (defaultCompanyId ? [defaultCompanyId] : []);

  const [itemTypes, setItemTypes] = useState([...ITEM_TYPES]);
  const [itemValues, setItemValues] = useState([]);
  const [submitted, setSubmitted] = useState(null);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);

  // Item picker: materials mapped to each selected company (company-scoped master endpoint), merged by id.
  const materialQueries = useQueries({
    queries: effectiveCompanyIds.map((companyId) => ({
      queryKey: ["po-item-stock-materials", companyId],
      queryFn: () => listMaterials({ status: "ACTIVE", limit: MASTER_PICKER_FETCH_LIMIT, company_id: companyId }),
      staleTime: 5 * 60 * 1000,
    })),
  });
  const materialsLoadError = materialQueries.find((q) => q.isError)?.error;
  const materialOptions = useMemo(() => {
    const byId = new Map();
    for (const q of materialQueries) {
      for (const m of (Array.isArray(q.data?.data) ? q.data.data : [])) {
        if (!itemTypes.includes(String(m.material_type ?? "").toUpperCase())) continue;
        if (!byId.has(m.id)) {
          byId.set(m.id, { value: m.id, label: [m.material_name, m.document_name, m.external_code].filter(Boolean).join(" — ") || "—" });
        }
      }
    }
    return [...byId.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [materialQueries.map((q) => q.dataUpdatedAt).join("|"), itemTypes]);

  // Keep only the chosen items that still belong to a selected Item Type.
  useEffect(() => {
    const allowed = new Set(materialOptions.map((o) => o.value));
    setItemValues((current) => (current.every((e) => allowed.has(e.value)) ? current : current.filter((e) => allowed.has(e.value))));
  }, [materialOptions]);
  function toggleItemType(type) {
    setItemTypes((current) => (current.includes(type) ? current.filter((t) => t !== type) : [...current, type]));
  }

  const reportQ = useQuery({
    queryKey: ["po-item-stock-report", submitted],
    queryFn: () => getPoItemStockReport(submitted),
    enabled: Boolean(submitted),
    select: (data) => data?.data ?? data ?? {},
  });
  const rows = useMemo(
    () => (reportQ.data?.rows ?? []).map((r) => ({ ...r, row_key: `${r.company_id}|${r.material_id}` })),
    [reportQ.data],
  );
  const hasMixedUom = rows.some((r) => r.uom_mixed);

  function toggleCompany(id) {
    setCompanyIds((current) => (current.includes(id) ? current.filter((x) => x !== id) : [...current, id]));
  }
  function execute() {
    setError("");
    if (effectiveCompanyIds.length === 0) return setError("Select a company first.");
    if (itemValues.length === 0) return setError("Select at least one item.");
    setSubmitted({ company_ids: effectiveCompanyIds.join(","), material_ids: itemValues.map((entry) => entry.value).join(",") });
    setPage(2);
  }
  useScreenBackInterceptor(() => {
    if (page === 1) return false;
    setPage(1);
    return true;
  });

  const columns = useMemo(() => {
    const text = (key, label, width, getter) => ({ key, label, width, render: getter, filterValue: getter, excelValue: getter });
    const num = (key, label, getter, width = "120px") => ({
      key, label, width, align: "right",
      render: (r) => qty(getter(r)), filterValue: (r) => qty(getter(r)), excelValue: (r) => Number(getter(r) ?? 0), numFmt: "#,##0.###",
    });
    return [
      text("company_code", "Company", "90px", (r) => r.company_code ?? ""),
      text("material_name", "Item Name", "340px", (r) => r.material_name ?? ""),
      text("uom_code", "UoM", "70px", (r) => r.uom_code ?? ""),
      num("current_stock", "Current Stock", (r) => r.current_stock),
      num("qa_stock", "QA Stock", (r) => r.qa_stock),
      num("in_transit", "In-transit", (r) => r.in_transit),
      num("open_qty", "Open Qty", (r) => r.open_qty),
    ];
  }, []);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const layoutMessage = useCallback((message, tone) => pushToast({ message, tone }), []);
  const layout = useColumnLayouts("PO24_ITEM_STOCK", columns, layoutMessage);
  const gridColumns = layout.columns;

  async function exportExcel() {
    setExporting(true);
    try {
      const { downloadColoredExcelFile } = await import("../../../../shared/downloadColoredExcelFile.js");
      await downloadColoredExcelFile({
        fileName: `po_item_stock_${new Date().toISOString().slice(0, 10)}.xlsx`, sheetName: "Item Stock",
        columns: gridColumns, rows,
        getCellValue: (row, column) => (typeof column.excelValue === "function" ? column.excelValue(row) : (row?.[column.key] ?? "")),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "PO_ITEM_STOCK_EXPORT_FAILED");
    } finally {
      setExporting(false);
    }
  }

  const activeError = error || (reportQ.error instanceof Error ? reportQ.error.message : "");
  const notices = activeError ? [{ key: "po-item-stock-error", tone: "error", message: activeError }] : [];
  const actions = page === 1
    ? [{ key: "execute", label: "Execute", tone: "primary", onClick: execute }]
    : [
      { key: "back", label: "Back to Filters", onClick: () => setPage(1) },
      { key: "columns", label: `Columns${layout.activeLayoutName ? ` · ${layout.activeLayoutName}` : ""}`, onClick: () => setColumnsOpen(true) },
      { key: "export", label: exporting ? "Exporting..." : "Export Excel", onClick: () => void exportExcel(), disabled: exporting || rows.length === 0 },
      { key: "again", label: reportQ.isFetching ? "Executing..." : "Execute Again", tone: "primary", onClick: execute, disabled: reportQ.isFetching },
    ];

  return (
    <ErpScreenScaffold eyebrow="Procurement" title="PO Status" notices={notices} actions={actions}>
      {tabBar}
      {page === 1 ? (
        <ErpSectionCard eyebrow="Page 1" title="Selection Screen">
          <div className="flex flex-col gap-4">
            <div>
              <p className="mb-1.5 text-xs text-slate-500">Company</p>
              <div className="flex flex-wrap gap-1.5">
                {companies.length <= 1 ? (
                  <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600">
                    {companies[0] ? `${companies[0].company_code} — ${companies[0].company_name ?? ""}` : "—"}
                  </span>
                ) : companies.map((c) => (
                  <button key={c.id} type="button" onClick={() => toggleCompany(String(c.id))} className={pill(effectiveCompanyIds.includes(String(c.id)))} title={c.company_name}>
                    {c.company_code}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <p className="mb-1.5 text-xs text-slate-500">Item Type</p>
              <div className="flex flex-wrap gap-1.5">
                {ITEM_TYPES.map((type) => (
                  <button key={type} type="button" onClick={() => toggleItemType(type)} className={pill(itemTypes.includes(type))}>{type}</button>
                ))}
              </div>
            </div>
            <MultiValueFilterField
              label="Item"
              placeholder="Select items"
              value={itemValues}
              onChange={setItemValues}
              options={materialOptions}
              loadError={materialsLoadError ? `${materialsLoadError.code ?? ""} ${materialsLoadError.message ?? "Unable to load items"}`.trim() : ""}
            />
          </div>
        </ErpSectionCard>
      ) : (
        <ErpSectionCard eyebrow="Page 2" title="Item Stock">
          <div className="mb-2 text-right text-xs text-slate-500">{reportQ.isLoading ? "Loading..." : `${rows.length} row${rows.length === 1 ? "" : "s"}`}</div>
          <ErpDenseGrid
            cellNavigate columnFilter searchBar rangeSelect virtualize
            columns={gridColumns} rows={rows} rowKey={(r) => r.row_key}
            maxHeight="calc(100vh - 280px)"
            emptyMessage={reportQ.isLoading ? "Loading..." : "No stock or open PO for these items."}
          />
          {hasMixedUom ? <p className="mt-2 text-xs text-amber-700">Some PO lines use a different UoM with no conversion set; their qty is shown as entered.</p> : null}
        </ErpSectionCard>
      )}
      <ErpColumnVisibilityDrawer
        visible={columnsOpen}
        title="Item Stock Columns"
        {...layoutDrawerProps(layout)}
        onClose={() => setColumnsOpen(false)}
      />
    </ErpScreenScaffold>
  );
}
