/*
 * File-Path: frontend/src/pages/dashboard/procurement/accounts/BulkComponentMapPage.jsx
 * Domain: PROCUREMENT / ACCOUNTS + PO12
 * Purpose: "Bulk Component Map" — one shared page reached from a button on
 *          both AC01 (Invoice Verifications) and PO12 Tab 1 (CRCP
 *          Discrepancy List). Reuses AC01's own Section 5 (Landed cost) /
 *          Section 6 (Deductions) row editors verbatim for the component
 *          builder, adds a Value-Application Mode (Same-to-Many /
 *          Distributed) + the same "I Verify" acknowledgement AC01's own
 *          drawer requires, then a GRN grid — context-aware: whichever
 *          page the button was clicked from decides which rows/columns
 *          show (AC01's own listAC01GRNs, or PO12's own listCrcpDiscrepancy,
 *          with that page's current filters carried over via navigation
 *          state). Design: docs/PROCUREMENT-DESIGN-DOC.md Point 3.5.8's
 *          2026-10-06 Page/UI Design addendum.
 * Authority: Frontend
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import ErpScreenScaffold, { ErpSectionCard } from "../../../../components/templates/ErpScreenScaffold.jsx";
import { getActiveScreenContext, popScreen } from "../../../../navigation/screenStackEngine.js";
import {
  listAC01GRNs,
  listCrcpDiscrepancy,
  listDeductionTypes,
  listBulkComponentMapChaOptions,
  previewBulkComponentMap,
  applyBulkComponentMap,
} from "../procurementApi.js";
// Reuse the real column sets rather than an independently-trimmed copy
// (2026-10-06, business owner) -- AC01's own full "smart" grid (dynamic
// per-component columns included) for the AC01 origin, PO12 Tab 1's own
// full column set + the same dynamic per-component columns for the PO12
// origin.
import { buildColumns, buildComponentColumns } from "./ac01GridColumns.jsx";
import { COLUMNS as PO12_FULL_COLUMNS } from "../transfer/crcpDiscrepancyColumns.jsx";

// Same vocabulary as AC01Page.jsx's own Section 5/6 editors -- deliberately
// duplicated rather than imported, since page components here are
// default-export-only (no shared internal module), but every value below
// must stay byte-identical to AC01Page.jsx's own constants.
const DUTY_COST_TYPES = new Set([
  "IMPORT_DUTY", "EXCISE_DUTY", "CST", "CUSTOMS_EDN_CESS", "ADDITIONAL_DUTY_IGST", "DUTY_SETOFF",
  "ENTRY_TAX", "CUSTOMS_DUTY",
]);
const CHARGE_COST_TYPES = [
  { value: "FREIGHT", label: "Freight" },
  { value: "CLEARING_CHARGES_CHA", label: "Clearing charges (C&F)" },
  { value: "CHA_CHARGES", label: "CHA charges" },
  { value: "LOADING", label: "Loading" },
  { value: "UNLOADING", label: "Unloading" },
  { value: "LAST_MILE_TRANSPORT", label: "Last mile transport" },
  { value: "TRANSPORTER_CHARGE_OTHER_THAN_BASIC", label: "Invoice: transporter charge other than basic" },
  { value: "INSURANCE", label: "Insurance" },
  { value: "PORT_CHARGES", label: "Port charges" },
  { value: "OTHER", label: "Other" },
];
const DUTY_LINE_TYPES = [
  { value: "IMPORT_DUTY", label: "Import duty" },
  { value: "EXCISE_DUTY", label: "Excise duty" },
  { value: "CST", label: "CST" },
  { value: "CUSTOMS_EDN_CESS", label: "Customs education cess" },
  { value: "ADDITIONAL_DUTY_IGST", label: "Additional duty / IGST" },
  { value: "DUTY_SETOFF", label: "Duty set-off" },
  { value: "ENTRY_TAX", label: "Entry tax (import-only)" },
  { value: "CUSTOMS_DUTY", label: "Customs duty" },
];
const FINANCE_LINE_TYPES = [
  { value: "LC_CHARGES", label: "LC charges" },
  { value: "BANK_CHARGES", label: "Bank charges" },
];
const CHA_COST_TYPES = new Set(["CLEARING_CHARGES_CHA", "CHA_CHARGES"]);
const PARTY_TYPE_OPTIONS = [
  { value: "VENDOR", label: "Vendor" },
  { value: "TRANSPORTER", label: "Transporter" },
  { value: "LAST_MILE_TRANSPORTER", label: "Last mile transporter" },
  { value: "CHA", label: "CHA" },
  { value: "NONE", label: "NA (paid directly, no party)" },
];

function nextEmptyCostLine() {
  return {
    key: `new-${Date.now()}-${Math.random()}`,
    cost_type: "FREIGHT", amount: "", entry_mode: "AD_HOC", has_gst: false, gst_treatment: "EXCLUSIVE", gst_rate: "",
    bill_reference: "", bill_date: "", description: "", party_type: "VENDOR", cha_id: "",
    mode: "SAME_TO_MANY", split_method: "EQUALLY",
  };
}
function nextEmptyDeductionLine() {
  return {
    key: `new-${Date.now()}-${Math.random()}`, deduction_type_id: "", amount: "", percentage: "", round_off: "", in_landed: false, party_type: "VENDOR",
    mode: "SAME_TO_MANY", split_method: "EQUALLY",
  };
}
function deriveDefaultsForCostType(costType, currentPartyType, defaultChaId) {
  if (DUTY_COST_TYPES.has(costType)) return { party_type: "NONE", cha_id: "" };
  if (CHA_COST_TYPES.has(costType)) return { party_type: "CHA", cha_id: defaultChaId || "" };
  return { party_type: currentPartyType, cha_id: "" };
}

// Apply-As -- how this ONE line's Amount applies across the selected GRNs.
// Per-line, not page-wide (business owner, 2026-10-07): a real batch often
// mixes a qty-proportional charge (Freight) with a flat same-everywhere
// charge in one go, so a single shared mode for every line was a real
// limitation. Mode + split-method collapse into one dropdown per row to
// keep the already-dense line grid from growing a second, usually-empty
// column.
const APPLY_AS_OPTIONS = [
  { value: "SAME_TO_MANY", label: "Same-to-Many" },
  { value: "DISTRIBUTED_EQUALLY", label: "Distributed — Equally" },
  { value: "DISTRIBUTED_AS_PER_QTY", label: "Distributed — As-per-qty" },
];
function applyAsValue(line) {
  if (line.mode !== "DISTRIBUTED") return "SAME_TO_MANY";
  return line.split_method === "AS_PER_QTY" ? "DISTRIBUTED_AS_PER_QTY" : "DISTRIBUTED_EQUALLY";
}
function applyAsPatch(value) {
  if (value === "DISTRIBUTED_AS_PER_QTY") return { mode: "DISTRIBUTED", split_method: "AS_PER_QTY" };
  if (value === "DISTRIBUTED_EQUALLY") return { mode: "DISTRIBUTED", split_method: "EQUALLY" };
  return { mode: "SAME_TO_MANY", split_method: "EQUALLY" };
}

function DrawerField({ label, children }) {
  return (
    <label className="grid gap-0.5 text-[10px] font-medium text-slate-600">
      <span>{label}</span>
      {children}
    </label>
  );
}
function DrawerSection({ eyebrow, title, children }) {
  return (
    <section className="grid gap-2 border border-slate-200 bg-slate-50 px-2.5 py-2">
      <div className="grid gap-0.5">
        <div className="text-[9px] font-semibold uppercase tracking-[0.18em] text-slate-500">{eyebrow}</div>
        <div className="text-[12px] font-semibold text-slate-900">{title}</div>
      </div>
      {children}
    </section>
  );
}
const inputCls = "h-[26px] w-full border border-slate-300 bg-white px-2 text-[11px] text-slate-900 outline-none focus:border-sky-500 disabled:bg-slate-100 disabled:text-slate-500";
// Same column counts as AC01Page.jsx's own cost/deduction row grids, plus
// one new "Apply As" column each (inserted right after Amount) -- shared
// between the header row and the data rows so the two can never drift.
const COST_LINE_GRID_COLUMNS = "1.3fr 0.6fr 1fr 0.55fr 0.55fr 0.55fr 0.45fr 0.8fr 0.9fr 0.5fr";
const DEDUCTION_LINE_GRID_COLUMNS = "1.2fr 0.6fr 1fr 0.5fr 0.6fr 0.9fr 0.5fr 0.5fr";


// AC01's list endpoint is paged. The map must offer every GRN, not only the first page (a single
// limit:500 request silently hid the rest), so read page after page until the total is reached.
const AC01_MAP_PAGE_SIZE = 200;
async function listAllAC01GRNsForMap(params) {
  const firstPage = await listAC01GRNs({ ...params, limit: AC01_MAP_PAGE_SIZE, offset: 1 });
  const items = Array.isArray(firstPage?.items) ? [...firstPage.items] : [];
  const componentsByKey = new Map();
  const addComponents = (page) => {
    for (const component of Array.isArray(page?.components) ? page.components : []) {
      if (component?.key && !componentsByKey.has(component.key)) componentsByKey.set(component.key, component);
    }
  };
  addComponents(firstPage);
  const total = Number(firstPage?.total ?? items.length);
  // Stop on an empty page too, so a stale count can never loop forever.
  for (let offset = items.length + 1; items.length < total; offset = items.length + 1) {
    const page = await listAC01GRNs({ ...params, limit: AC01_MAP_PAGE_SIZE, offset });
    const pageItems = Array.isArray(page?.items) ? page.items : [];
    if (pageItems.length === 0) break;
    items.push(...pageItems);
    addComponents(page);
  }
  return { items, total, components: [...componentsByKey.values()] };
}

export default function BulkComponentMapPage() {
  // Context arrives via the screen stack (openScreenWithContext from AC01Page.jsx
  // / CrcpDiscrepancyPage.jsx), not router location.state -- this page is reached
  // through openScreen, not a plain navigate(), so NavigationStackBridge's active
  // screen matches the URL and doesn't bounce the click back (found live 2026-10-07).
  const screenContext = useMemo(() => getActiveScreenContext() ?? {}, []);
  const origin = screenContext.origin === "PO12" ? "PO12" : "AC01";
  const companyId = screenContext.companyId || "";
  const ac01Filters = screenContext.ac01Filters || {};
  const po12Search = screenContext.po12Search || "";

  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState([]);
  const [costLines, setCostLines] = useState([]);
  const [deductionLines, setDeductionLines] = useState([]);
  const [removeCostTypes, setRemoveCostTypes] = useState([]);
  const [removeDeductionIds, setRemoveDeductionIds] = useState([]);
  const [invoiceVerified, setInvoiceVerified] = useState(false);
  const [previewData, setPreviewData] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const listQuery = useQuery({
    queryKey: ["bulk-component-map", "grns", origin, companyId, ac01Filters, po12Search],
    queryFn: () =>
      origin === "PO12"
        ? listCrcpDiscrepancy({ company_id: companyId })
        : listAllAC01GRNsForMap({ company_id: companyId || undefined, ...ac01Filters }),
    enabled: Boolean(companyId),
  });
  // "Smart" per-component columns (same mechanism as AC01's own list) ride
  // on top of whichever origin's own full column set applies -- AC01's
  // buildColumns already includes them; PO12's own static COLUMNS doesn't,
  // so they're appended explicitly here.
  const columns = useMemo(() => {
    const components = Array.isArray(listQuery.data?.components) ? listQuery.data.components : [];
    return origin === "PO12" ? [...PO12_FULL_COLUMNS, ...buildComponentColumns(components)] : buildColumns(components);
  }, [origin, listQuery.data]);
  const rowKeyField = "grn_id";
  const rows = useMemo(() => (Array.isArray(listQuery.data?.items) ? listQuery.data.items : []), [listQuery.data]);
  const filteredRows = useMemo(() => {
    if (origin !== "PO12" || !po12Search.trim()) return rows;
    const needle = po12Search.trim().toLowerCase();
    return rows.filter((row) => columns.some((column) => String(row[column.key] ?? "").toLowerCase().includes(needle)));
  }, [rows, origin, po12Search, columns]);
  const searchedRows = useMemo(() => {
    if (!search.trim()) return filteredRows;
    const needle = search.trim().toLowerCase();
    return filteredRows.filter((row) => columns.some((column) => String(row[column.key] ?? "").toLowerCase().includes(needle)));
  }, [filteredRows, search, columns]);

  const deductionTypesQuery = useQuery({
    queryKey: ["bulk-component-map", "deduction-types", companyId],
    queryFn: () => listDeductionTypes({ company_id: companyId }),
    enabled: Boolean(companyId),
  });
  const deductionTypeOptions = Array.isArray(deductionTypesQuery.data?.items) ? deductionTypesQuery.data.items : [];

  const chaOptionsQuery = useQuery({
    queryKey: ["bulk-component-map", "cha-options", companyId],
    queryFn: () => listBulkComponentMapChaOptions(companyId),
    enabled: Boolean(companyId),
  });
  const chaOptions = Array.isArray(chaOptionsQuery.data?.items) ? chaOptionsQuery.data.items : [];

  // The grid has its OWN per-column funnel filters on top of the page search above
  // (columnFilter below). "Visible" must mean what the user actually SEES -- the
  // grid's own filtered rows -- not just the page-search result: selecting
  // `searchedRows` ignored the funnel, so "select all" after funnel-filtering to one
  // material silently selected EVERY row and a bulk apply landed on all of them
  // (found live 2026-11-12, CMP011: Dolomite GRNs + 40 unrelated GRNs got mapped).
  const [gridRows, setGridRows] = useState(null);
  // The grid re-emits a fresh array whenever its `columns` prop identity changes
  // (ours is rebuilt every render), so only commit when the visible row set really
  // changed -- otherwise this would re-render forever.
  const handleGridFilteredRows = useCallback((visible) => {
    const next = Array.isArray(visible) ? visible : null;
    setGridRows((prev) => {
      if (prev === next) return prev;
      if (prev && next && prev.length === next.length && prev.every((row, index) => row[rowKeyField] === next[index][rowKeyField])) return prev;
      return next;
    });
  }, []);
  const visibleRows = gridRows ?? searchedRows;
  const visibleIdSet = useMemo(() => new Set(visibleRows.map((row) => row[rowKeyField])), [visibleRows]);

  // Selection may never contain a row the user can no longer see: when a
  // search/funnel filter hides a selected row, drop it from the selection.
  useEffect(() => {
    setSelectedIds((current) => {
      const next = current.filter((id) => visibleIdSet.has(id));
      return next.length === current.length ? current : next;
    });
  }, [visibleIdSet]);

  const allVisibleSelected = visibleRows.length > 0 && visibleRows.every((row) => selectedIds.includes(row[rowKeyField]));
  function toggleRow(id) {
    setSelectedIds((current) => (current.includes(id) ? current.filter((x) => x !== id) : [...current, id]));
  }
  function toggleAllVisible() {
    if (allVisibleSelected) {
      setSelectedIds((current) => current.filter((id) => !visibleIdSet.has(id)));
    } else {
      setSelectedIds((current) => [...new Set([...current, ...visibleRows.map((row) => row[rowKeyField])])]);
    }
  }

  // Plain-language summary of what is about to be mapped, so a wrong selection
  // (e.g. several different materials) is obvious before it is applied.
  function describeSelection() {
    const byMaterial = new Map();
    for (const row of rows) {
      if (!selectedIds.includes(row[rowKeyField])) continue;
      const label = String(row.item_name ?? row.material_name ?? "—");
      byMaterial.set(label, (byMaterial.get(label) ?? 0) + 1);
    }
    const parts = [...byMaterial.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => `${label}: ${count}`);
    return `${selectedIds.length} GRN${selectedIds.length === 1 ? "" : "s"}\n${parts.join("\n")}`;
  }

  // The acknowledgement applies to the exact lines/mode on screen -- any
  // change after ticking I Verify requires a fresh tick, same rule AC01's
  // own drawer now enforces.
  function invalidateVerification() {
    setInvoiceVerified(false);
    setPreviewData(null);
  }

  const removing = removeCostTypes.length > 0 || removeDeductionIds.length > 0;
  function toggleRemove(setter, value) {
    setter((current) => (current.includes(value) ? current.filter((x) => x !== value) : [...current, value]));
    invalidateVerification();
  }
  const costTypeLabels = useMemo(
    () => new Map([...DUTY_LINE_TYPES, ...CHARGE_COST_TYPES, ...FINANCE_LINE_TYPES].map((o) => [o.value, o.label])),
    [],
  );
  function describeRemoval() {
    const names = [
      ...removeCostTypes.map((value) => costTypeLabels.get(value) ?? value),
      ...removeDeductionIds.map((id) => deductionTypeOptions.find((t) => t.id === id)?.name ?? "Deduction"),
    ];
    return names.length ? `REMOVE: ${names.join(", ")}\n\n` : "";
  }

  function buildRequestBody() {
    return {
      grn_ids: selectedIds,
      remove_cost_types: removeCostTypes,
      remove_deduction_type_ids: removeDeductionIds,
      cost_lines: costLines
        .filter((line) => line.amount !== "")
        .map((line) => ({
          cost_type: line.cost_type,
          amount: Number(line.amount),
          entry_mode: line.entry_mode,
          has_gst: line.has_gst,
          gst_treatment: line.has_gst ? line.gst_treatment : null,
          gst_rate: line.has_gst && line.gst_rate !== "" ? Number(line.gst_rate) : null,
          bill_reference: line.bill_reference || null,
          bill_date: line.bill_date || null,
          description: line.description || null,
          party_type: line.party_type || "VENDOR",
          cha_id: line.party_type === "CHA" && line.cha_id ? line.cha_id : null,
          mode: line.mode,
          split_method: line.split_method,
        })),
      deduction_lines: deductionLines
        .filter((line) => line.deduction_type_id && line.amount !== "")
        .map((line) => ({
          deduction_type_id: line.deduction_type_id,
          amount: Number(line.amount),
          percentage: line.percentage === "" ? null : Number(line.percentage),
          round_off: line.round_off === "" ? null : Number(line.round_off),
          party_type: line.party_type || "VENDOR",
          in_landed: line.in_landed,
          mode: line.mode,
          split_method: line.split_method,
        })),
    };
  }

  async function handlePreview() {
    setError(""); setNotice("");
    if (selectedIds.length === 0) { setError("Select at least one GRN first."); return; }
    if (costLines.length === 0 && deductionLines.length === 0 && !removing) { setError("Add a line, or pick a component to remove."); return; }
    setPreviewing(true);
    try {
      const result = await previewBulkComponentMap(buildRequestBody());
      setPreviewData(result);
    } catch (previewError) {
      setError(previewError instanceof Error ? previewError.message : "BULK_MAP_PREVIEW_FAILED");
    } finally {
      setPreviewing(false);
    }
  }

  async function handleApply() {
    setError(""); setNotice("");
    if (!invoiceVerified) { setError('Check "I Verify" before applying.'); return; }
    if (selectedIds.length === 0) { setError("Select at least one GRN first."); return; }
    // Applying appends the same lines again every time it is run -- confirm the
    // exact GRN/material mix first so a wrong selection is caught before it writes.
    setApplying(true);
    let check;
    try {
      check = await previewBulkComponentMap(buildRequestBody());
      setPreviewData(check);
    } catch (previewError) {
      setError(previewError instanceof Error ? previewError.message : "BULK_MAP_PREVIEW_FAILED");
      return;
    } finally {
      setApplying(false);
    }
    const repeatGrns = new Set((check.duplicate_warnings ?? []).map((w) => w.grn_id)).size;
    const blockedCount = check.blocked?.length ?? 0;
    const caution = [
      repeatGrns ? `${repeatGrns} GRN already have this component with a different value.` : "",
      blockedCount ? `${blockedCount} GRN have the exact same line and will be skipped.` : "",
    ].filter(Boolean).join("\n");
    if (!window.confirm(`${caution ? `${caution}\n\n` : ""}${describeRemoval()}Apply to:\n\n${describeSelection()}\n\nStock rate will be updated. Continue?`)) return;
    setApplying(true);
    try {
      const result = await applyBulkComponentMap({ ...buildRequestBody(), invoice_verified: true });
      const summary = [
        `${result.applied_count} GRN changed`,
        `${result.revalued_count} rate updated`,
        result.removed_count ? `${result.removed_count} line removed` : "",
        result.failed_count ? `${result.failed_count} failed` : "",
        result.forbidden_count ? `${result.forbidden_count} no access` : "",
        result.blocked?.length ? `${result.blocked.length} skipped (already there)` : "",
        result.downstream_failures ? `${result.downstream_failures} later-stage rate not updated` : "",
      ].filter(Boolean).join(" · ");
      const pending = (result.valuation_pending ?? []).map((row) => `${row.grn_number}: ${row.valuation_note}`);
      setNotice(`${summary}.${pending.length ? ` Rate not updated — ${pending.join("; ")}` : ""}`);
      setRemoveCostTypes([]);
      setRemoveDeductionIds([]);
      setSelectedIds([]);
      setCostLines([]);
      setDeductionLines([]);
      setInvoiceVerified(false);
      setPreviewData(null);
      await listQuery.refetch();
    } catch (applyError) {
      setError(applyError instanceof Error ? applyError.message : "BULK_MAP_APPLY_FAILED");
    } finally {
      setApplying(false);
    }
  }

  const duplicateWarnings = previewData?.duplicate_warnings ?? [];
  const duplicateGrnIds = new Set(duplicateWarnings.map((w) => w.grn_id));

  return (
    <ErpScreenScaffold
      eyebrow={`Procurement · ${origin === "PO12" ? "PO12 Tab 1" : "AC01"}`}
      title="Bulk Component Map"
      notices={[
        ...(error ? [{ key: "bulk-map-error", tone: "error", message: error }] : []),
        ...(notice ? [{ key: "bulk-map-notice", tone: "success", message: notice }] : []),
      ]}
    >
      <div className="grid gap-4">
        <ErpSectionCard eyebrow="" title="">
          <button type="button" onClick={() => popScreen()} className="text-[11px] font-semibold text-sky-700 underline">
            ← Back
          </button>
        </ErpSectionCard>

        <DrawerSection eyebrow="Landed cost" title="Duty stack + ad-hoc/per-UoM charges — add one or more lines, each can apply differently across the selected GRNs">
          <div className="grid gap-1">
            <div className="grid gap-1.5 px-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-slate-400" style={{ gridTemplateColumns: COST_LINE_GRID_COLUMNS }}>
              <span>Cost Type</span>
              <span>Amount</span>
              <span>Apply As</span>
              <span>Entry Mode</span>
              <span>GST?</span>
              <span>GST Treat.</span>
              <span>GST %</span>
              <span>Party</span>
              <span>CHA</span>
              <span />
            </div>
            {costLines.map((line, index) => {
              const isDuty = DUTY_COST_TYPES.has(line.cost_type);
              return (
                <div key={line.key} className="grid gap-1.5 items-end" style={{ gridTemplateColumns: COST_LINE_GRID_COLUMNS }}>
                  <select
                    value={line.cost_type}
                    onChange={(event) => {
                      const nextCostType = event.target.value;
                      const defaults = deriveDefaultsForCostType(nextCostType, line.party_type, "");
                      setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, cost_type: nextCostType, ...defaults } : entry)));
                      invalidateVerification();
                    }}
                    className={inputCls}
                  >
                    <optgroup label="Duty (amount in, % derived)">
                      {DUTY_LINE_TYPES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </optgroup>
                    <optgroup label="Charges">
                      {CHARGE_COST_TYPES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </optgroup>
                    <optgroup label="Finance">
                      {FINANCE_LINE_TYPES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </optgroup>
                  </select>
                  <input
                    value={line.amount}
                    onChange={(event) => { setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, amount: event.target.value } : entry))); invalidateVerification(); }}
                    placeholder={line.mode === "DISTRIBUTED" ? "Total to split" : (line.entry_mode === "PER_UOM" ? "Rate / unit" : "Amount")}
                    className={inputCls}
                  />
                  <select
                    value={applyAsValue(line)}
                    onChange={(event) => {
                      const patch = applyAsPatch(event.target.value);
                      setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, ...patch } : entry)));
                      invalidateVerification();
                    }}
                    className={inputCls}
                    title="How this line's Amount applies across the selected GRNs"
                  >
                    {APPLY_AS_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                  {!isDuty ? (
                    <select
                      value={line.entry_mode}
                      disabled={line.mode === "DISTRIBUTED"}
                      onChange={(event) => { setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, entry_mode: event.target.value } : entry))); invalidateVerification(); }}
                      className={inputCls}
                      title={line.mode === "DISTRIBUTED" ? "Distributed mode always splits as a flat amount" : undefined}
                    >
                      <option value="AD_HOC">Ad hoc</option>
                      <option value="PER_UOM">Per UoM</option>
                    </select>
                  ) : <div />}
                  {!isDuty ? (
                    <select
                      value={line.has_gst ? "YES" : "NO"}
                      onChange={(event) => { setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, has_gst: event.target.value === "YES" } : entry))); invalidateVerification(); }}
                      className={inputCls}
                    >
                      <option value="NO">Has GST? No</option>
                      <option value="YES">Has GST? Yes</option>
                    </select>
                  ) : <div />}
                  {!isDuty && line.has_gst ? (
                    <select
                      value={line.gst_treatment}
                      onChange={(event) => { setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, gst_treatment: event.target.value } : entry))); invalidateVerification(); }}
                      className={inputCls}
                    >
                      <option value="EXCLUSIVE">Exclusive</option>
                      <option value="INCLUSIVE">Inclusive</option>
                    </select>
                  ) : <div />}
                  {!isDuty && line.has_gst ? (
                    <input
                      value={line.gst_rate}
                      onChange={(event) => { setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, gst_rate: event.target.value } : entry))); invalidateVerification(); }}
                      placeholder="GST %"
                      className={inputCls}
                    />
                  ) : <div />}
                  <select
                    value={line.party_type}
                    onChange={(event) => { setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, party_type: event.target.value } : entry))); invalidateVerification(); }}
                    className={inputCls}
                    title="Which party this charge is owed to"
                  >
                    {PARTY_TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                  {line.party_type === "CHA" ? (
                    <select
                      value={line.cha_id}
                      onChange={(event) => { setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, cha_id: event.target.value } : entry))); invalidateVerification(); }}
                      className={inputCls}
                      title="Which CHA this charge is owed to"
                    >
                      <option value="">Select CHA</option>
                      {chaOptions.map((cha) => <option key={cha.id} value={cha.id}>{cha.cha_code} — {cha.cha_name}</option>)}
                    </select>
                  ) : <div />}
                  <button
                    type="button"
                    onClick={() => { setCostLines((current) => current.filter((_, entryIndex) => entryIndex !== index)); invalidateVerification(); }}
                    className="h-[26px] border border-rose-300 bg-rose-50 text-[10px] font-semibold text-rose-800"
                  >
                    Remove
                  </button>
                </div>
              );
            })}
            <button type="button" onClick={() => setCostLines((current) => [...current, nextEmptyCostLine()])} className="mt-1 justify-self-start text-[11px] font-semibold text-sky-700">
              + Add cost line
            </button>
          </div>
        </DrawerSection>

        <DrawerSection eyebrow="Deductions" title='Reusable deduction types — tick "In landed?" to affect landed cost'>
          <div className="grid gap-1">
            <div className="grid gap-1.5 px-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-slate-400" style={{ gridTemplateColumns: DEDUCTION_LINE_GRID_COLUMNS }}>
              <span>Deduction Type</span>
              <span>Amount</span>
              <span>Apply As</span>
              <span>%</span>
              <span>Round Off</span>
              <span>Party</span>
              <span>In Landed?</span>
              <span />
            </div>
            {deductionLines.map((line, index) => (
              <div key={line.key} className="grid gap-1.5 items-end" style={{ gridTemplateColumns: DEDUCTION_LINE_GRID_COLUMNS }}>
                <select
                  value={line.deduction_type_id}
                  onChange={(event) => { setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, deduction_type_id: event.target.value } : entry))); invalidateVerification(); }}
                  className={inputCls}
                >
                  <option value="">Select type</option>
                  {deductionTypeOptions.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                </select>
                <input value={line.amount} onChange={(event) => { setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, amount: event.target.value } : entry))); invalidateVerification(); }} placeholder={line.mode === "DISTRIBUTED" ? "Total to split" : "Amount"} className={inputCls} />
                <select
                  value={applyAsValue(line)}
                  onChange={(event) => {
                    const patch = applyAsPatch(event.target.value);
                    setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, ...patch } : entry)));
                    invalidateVerification();
                  }}
                  className={inputCls}
                  title="How this line's Amount applies across the selected GRNs"
                >
                  {APPLY_AS_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
                <input value={line.percentage} onChange={(event) => { setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, percentage: event.target.value } : entry))); invalidateVerification(); }} placeholder="%" className={inputCls} />
                <input value={line.round_off} onChange={(event) => { setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, round_off: event.target.value } : entry))); invalidateVerification(); }} placeholder="Round off" className={inputCls} />
                <select
                  value={line.party_type}
                  onChange={(event) => { setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, party_type: event.target.value } : entry))); invalidateVerification(); }}
                  className={inputCls}
                  title="Which party this deduction is against"
                >
                  {PARTY_TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
                <label className="flex h-[26px] items-center gap-1 text-[10px] text-slate-600">
                  <input
                    type="checkbox"
                    checked={line.in_landed}
                    onChange={(event) => { setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, in_landed: event.target.checked } : entry))); invalidateVerification(); }}
                  />
                  In landed
                </label>
                <button type="button" onClick={() => { setDeductionLines((current) => current.filter((_, entryIndex) => entryIndex !== index)); invalidateVerification(); }} className="h-[26px] border border-rose-300 bg-rose-50 text-[10px] font-semibold text-rose-800">
                  Remove
                </button>
              </div>
            ))}
            <button type="button" onClick={() => setDeductionLines((current) => [...current, nextEmptyDeductionLine()])} className="justify-self-start text-[11px] font-semibold text-sky-700">
              + Add deduction
            </button>
          </div>
        </DrawerSection>

        {origin === "AC01" ? (
          <DrawerSection eyebrow="Remove" title="Remove from selected GRNs (add a line above to replace)">
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {[...costTypeLabels.entries()].map(([value, label]) => (
                <label key={value} className="flex items-center gap-1 text-[11px] text-slate-700">
                  <input type="checkbox" checked={removeCostTypes.includes(value)} onChange={() => toggleRemove(setRemoveCostTypes, value)} />
                  {label}
                </label>
              ))}
              {deductionTypeOptions.map((type) => (
                <label key={type.id} className="flex items-center gap-1 text-[11px] text-slate-700">
                  <input type="checkbox" checked={removeDeductionIds.includes(type.id)} onChange={() => toggleRemove(setRemoveDeductionIds, type.id)} />
                  Deduction: {type.name}
                </label>
              ))}
            </div>
          </DrawerSection>
        ) : null}

        <DrawerSection eyebrow="Invoice Verification" title="Confirm before applying">
          <label className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <input type="checkbox" checked={invoiceVerified} onChange={(event) => setInvoiceVerified(event.target.checked)} className="h-4 w-4" />
            I Verify
          </label>
          <p className="mt-1 text-[11px] text-slate-500">
            Applying with this checked records your user ID as Invoice Verified By on every mapped GRN. Changing any line above (including its own Apply As) clears the tick.
          </p>
        </DrawerSection>

        <ErpSectionCard
          eyebrow="GRNs"
          title={listQuery.isLoading ? "Loading…" : `${visibleRows.length} GRN${visibleRows.length === 1 ? "" : "s"} (from ${origin === "PO12" ? "PO12 Tab 1" : "AC01"})`}
        >
          <div className="mb-3 flex items-center gap-2">
            <input
              type="text"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search across every column…"
              className="h-9 w-full max-w-md border border-slate-300 bg-white px-3 text-sm outline-none focus:border-sky-500"
            />
            <span className="text-xs text-slate-500">Selected: {selectedIds.length}</span>
          </div>

          <ErpDenseGrid
            columns={[
              {
                key: "__select",
                label: <input type="checkbox" checked={allVisibleSelected} onChange={toggleAllVisible} />,
                width: "40px",
                render: (row) => <input type="checkbox" checked={selectedIds.includes(row[rowKeyField])} onChange={() => toggleRow(row[rowKeyField])} />,
              },
              ...columns,
              {
                key: "__duplicate",
                label: "",
                width: "120px",
                render: (row) => (duplicateGrnIds.has(row[rowKeyField])
                  ? <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-semibold text-amber-800" title="This GRN already has this component">⚠ already has</span>
                  : null),
              },
            ]}
            rows={searchedRows}
            onFilteredRowsChange={handleGridFilteredRows}
            rowKey={(row) => row[rowKeyField]}
            columnFilter
            rangeSelect
            virtualize
            emptyMessage={listQuery.isLoading ? "Loading…" : companyId ? "No GRNs found." : "No company resolved — open this page via the Bulk Component Map button on AC01 or PO12."}
          />

          <div className="mt-4 flex items-center justify-end gap-2">
            <button type="button" onClick={() => void handlePreview()} disabled={previewing || selectedIds.length === 0} className="h-9 px-4 border border-slate-300 bg-white text-sm font-medium text-slate-700 disabled:opacity-50">
              {previewing ? "Checking…" : "Preview"}
            </button>
            <button
              type="button"
              onClick={() => void handleApply()}
              disabled={applying || !invoiceVerified || selectedIds.length === 0}
              title={!invoiceVerified ? 'Check "I Verify" before applying.' : undefined}
              className="h-9 px-4 border border-sky-600 bg-sky-600 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
            >
              {applying ? "Applying…" : "Apply"}
            </button>
          </div>

          {previewData ? (
            <div className="mt-3 border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-600">
              {removing ? (
                <p className="font-semibold">
                  {(previewData.allowed ?? []).reduce((sum, row) => sum + (row.removed_count ?? 0), 0)} line(s) will be removed from{" "}
                  {(previewData.allowed ?? []).filter((row) => row.removed_count > 0).length} GRN(s).
                </p>
              ) : null}
              {previewData.forbidden?.length ? (
                <p className="text-rose-700">
                  {previewData.forbidden.length} GRN{previewData.forbidden.length === 1 ? "" : "s"} have no write access (neither AC01 nor PO12) and will be skipped.
                </p>
              ) : null}
              {previewData.blocked?.length ? (
                <p className="text-rose-700">
                  Skipped, exact line already there: {previewData.blocked.map((row) => row.grn_number).join(", ")}
                </p>
              ) : null}
              {duplicateWarnings.length ? (
                <p className="text-amber-700">⚠ GRNs marked in the grid already have this component.</p>
              ) : null}
              {!previewData.forbidden?.length && !previewData.blocked?.length && !duplicateWarnings.length ? <p>No issues found — ready to apply.</p> : null}
            </div>
          ) : null}
        </ErpSectionCard>
      </div>
    </ErpScreenScaffold>
  );
}
