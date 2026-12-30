/*
 * File-Path: frontend/src/pages/dashboard/procurement/reports/StockStatusChangePage.jsx
 * Domain: PROCUREMENT / INVENTORY (Quality Assurance ACL group)
 * Purpose: IN13 Stock Status Change — SAP MB1B-equivalent single-page workbench.
 *          See feasibility doc Section 126.
 * Authority: Frontend
 */

import { Fragment, useMemo, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import ErpComboboxField from "../../../../components/forms/ErpComboboxField.jsx";
import TransactionCompanySelector from "../../../../components/inputs/TransactionCompanySelector.jsx";
import { resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import ErpScreenScaffold, {
  ErpSectionCard,
} from "../../../../components/templates/ErpScreenScaffold.jsx";
import { MASTER_PICKER_FETCH_LIMIT, useMaterialOptionsQuery, useStorageLocationOptionsQuery } from "../../../../hooks/queries/useOmMasterQueries.js";
import { useMenu } from "../../../../context/useMenu.js";
import {
  approveStockStatusChangePosting,
  getStockStatusChangeBalance,
  listStockStatusChangePostings,
  postStockStatusChange,
  reverseStockStatusChangePosting,
} from "../procurementApi.js";

const STOCK_TYPE_LABELS = {
  UNRESTRICTED: "Unrestricted",
  QUALITY_INSPECTION: "Quality inspection",
  BLOCKED: "Blocked",
};

// §126.3 — the only 6 valid transitions; Blocked -> Unrestricted needs approval.
const VALID_TRANSITIONS = {
  UNRESTRICTED: ["QUALITY_INSPECTION", "BLOCKED"],
  QUALITY_INSPECTION: ["BLOCKED", "UNRESTRICTED"],
  BLOCKED: ["QUALITY_INSPECTION", "UNRESTRICTED"],
};

function toTrimmedString(value) {
  return String(value ?? "").trim();
}

function formatQuantity(value) {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) ? amount.toFixed(3) : "—";
}

const POSTINGS_COLUMNS = [
  { key: "movement_type_code", label: "MvT", width: "80px" },
  { key: "quantity", label: "Qty", width: "110px", align: "right", render: (row) => formatQuantity(row.quantity) },
  { key: "material", label: "Material", width: "220px" },
  { key: "batch_number", label: "Batch", width: "120px" },
  { key: "reason", label: "Reason", width: "220px" },
  { key: "created_by", label: "Posted By", width: "200px" },
  { key: "created_at", label: "Posted At", width: "170px" },
  { key: "status", label: "Status", width: "130px" },
];

// Business owner ask (2026-09-03) — same pattern as every other report grid
// this sweep touched.
function getColumnFilterText(column, row) {
  if (typeof column.copyValue === "function") return String(column.copyValue(row) ?? "");
  const raw = row?.[column.key];
  return raw == null ? "" : String(raw);
}

// Batch / Packing PO wise balance of an SFG/FG item. Clicking a quantity picks
// that batch and stock type.
function LotList({ lots, onPick }) {
  if (!lots.length) return <div className="text-xs text-slate-500">No stock at this location.</div>;
  return (
    <table className="border-collapse text-xs">
      <thead>
        <tr className="text-left text-slate-500">
          <th className="px-2 py-1 font-medium">Batch</th>
          <th className="px-2 py-1 font-medium">Packing PO</th>
          {Object.values(STOCK_TYPE_LABELS).map((label) => (
            <th key={label} className="px-2 py-1 text-right font-medium">{label}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {lots.map((lot) => (
          <tr key={`${lot.batch_number}|${lot.packing_po_number}|${lot.is_mts}`} className="border-t border-slate-200">
            <td className="px-2 py-1">{lot.is_mts ? "All (MTS)" : lot.batch_number || "—"}</td>
            <td className="px-2 py-1">{lot.packing_po_number || "—"}</td>
            {Object.keys(STOCK_TYPE_LABELS).map((stockType) => {
              const quantity = Number(lot[stockType] ?? 0);
              const packs = lot.fill_qty_per_pack ? Number((quantity / lot.fill_qty_per_pack).toFixed(3)) : null;
              const text = `${formatQuantity(quantity)}${packs === null || quantity === 0 ? "" : ` (${packs} packs)`}`;
              return (
                <td key={stockType} className="px-2 py-1 text-right tabular-nums">
                  {onPick && quantity > 0 ? (
                    <button type="button" className="text-sky-700 underline" onClick={() => onPick(lot, stockType)}>{text}</button>
                  ) : text}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function emptyLine() {
  return {
    key: crypto.randomUUID(),
    materialId: "",
    materialLabel: "",
    storageLocationId: "",
    storageLocationLabel: "",
    batchNumber: "",
    packingPoNumber: "",
    isFg: false,
    fromStockType: "",
    toStockType: "",
    quantity: "",
    reason: "",
  };
}

export default function StockStatusChangePage() {
  const queryClient = useQueryClient();
  const { runtimeContext } = useMenu();
  const [companyId, setCompanyId] = useState(() => resolveDefaultTransactionCompanyId(runtimeContext) || "");
  const effectiveCompanyId = companyId || resolveDefaultTransactionCompanyId(runtimeContext);

  // Locate stock — quick lookup
  const [lookupMaterialId, setLookupMaterialId] = useState("");
  const [lookupSlocId, setLookupSlocId] = useState("");
  const [lookupBatch, setLookupBatch] = useState("");
  const [balanceQuery, setBalanceQuery] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const materialsQuery = useMaterialOptionsQuery(
    { status: "ACTIVE", limit: MASTER_PICKER_FETCH_LIMIT, company_id: effectiveCompanyId },
    { enabled: Boolean(effectiveCompanyId) },
  );
  const slocQuery = useStorageLocationOptionsQuery(
    { company_id: effectiveCompanyId, is_active: true, limit: MASTER_PICKER_FETCH_LIMIT },
    { enabled: Boolean(effectiveCompanyId) },
  );

  const materialOptions = useMemo(
    () => (materialsQuery.materials ?? []).map((material) => ({
      value: material.id,
      label: [material.material_name, material.document_name].filter(Boolean).join(" — ") || "Material",
      isFg: toTrimmedString(material.material_type).toUpperCase() === "FG",
    })),
    [materialsQuery.materials],
  );
  const slocOptions = useMemo(
    () => (slocQuery.storageLocations ?? []).map((sloc) => ({
      value: sloc.id,
      label: sloc.code ? `${sloc.code}${sloc.name ? ` — ${sloc.name}` : ""}` : (sloc.name || sloc.id),
    })),
    [slocQuery.storageLocations],
  );

  const balanceResultQuery = useQuery({
    queryKey: ["ssc-balance", balanceQuery],
    enabled: Boolean(balanceQuery),
    queryFn: () => getStockStatusChangeBalance(balanceQuery),
    select: (result) => result ?? null,
  });

  function handleCheckBalance() {
    setError("");
    if (!effectiveCompanyId || !lookupMaterialId || !lookupSlocId) {
      setError("Select company, material and storage location first.");
      return;
    }
    setBalanceQuery({
      company_id: effectiveCompanyId,
      material_id: lookupMaterialId,
      storage_location_id: lookupSlocId,
      batch_number: lookupBatch || undefined,
      include_lots: "1",
    });
  }

  // Change status — multi-line
  const [lines, setLines] = useState([emptyLine()]);

  function addLine() {
    setLines((current) => [...current, emptyLine()]);
  }
  function removeLine(key) {
    setLines((current) => (current.length === 1 ? current : current.filter((line) => line.key !== key)));
  }
  function updateLine(key, patch) {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  }

  const postingsQuery = useQuery({
    queryKey: ["ssc-postings", effectiveCompanyId],
    enabled: Boolean(effectiveCompanyId),
    queryFn: () => listStockStatusChangePostings({ company_id: effectiveCompanyId }),
    select: (result) => (Array.isArray(result) ? result : []),
  });
  const postings = useMemo(() => (Array.isArray(postingsQuery.data) ? postingsQuery.data : []), [postingsQuery.data]);

  const [postingsSearch, setPostingsSearch] = useState("");
  const postingsSearchOptions = useMemo(() => {
    const values = new Set();
    outer: for (const row of postings) {
      for (const column of POSTINGS_COLUMNS) {
        const text = getColumnFilterText(column, row);
        if (text) values.add(text);
        if (values.size >= 500) break outer;
      }
    }
    return [...values].sort();
  }, [postings]);
  const hasActivePostingsSearch = postingsSearch.trim().length > 0;
  const filteredPostings = useMemo(() => {
    const needle = postingsSearch.trim().toLowerCase();
    if (!needle) return postings;
    return postings.filter((row) => POSTINGS_COLUMNS.some((column) => getColumnFilterText(column, row).toLowerCase().includes(needle)));
  }, [postings, postingsSearch]);

  const lineBalanceQueries = useQueries({
    queries: lines.map((line) => ({
      queryKey: ["ssc-line-balance", effectiveCompanyId, line.materialId, line.storageLocationId, line.batchNumber],
      enabled: Boolean(effectiveCompanyId && line.materialId && line.storageLocationId),
      queryFn: () => getStockStatusChangeBalance({
        company_id: effectiveCompanyId,
        material_id: line.materialId,
        storage_location_id: line.storageLocationId,
        batch_number: line.batchNumber || undefined,
      }),
      select: (result) => result ?? null,
      staleTime: 15000,
    })),
  });

  const lineLotQueries = useQueries({
    queries: lines.map((line) => ({
      queryKey: ["ssc-lots", effectiveCompanyId, line.materialId, line.storageLocationId],
      enabled: Boolean(effectiveCompanyId && line.materialId && line.storageLocationId),
      queryFn: () => getStockStatusChangeBalance({
        company_id: effectiveCompanyId,
        material_id: line.materialId,
        storage_location_id: line.storageLocationId,
        include_lots: "1",
      }),
      select: (result) => result?.lots ?? [],
      staleTime: 15000,
    })),
  });

  function refreshStock() {
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: ["ssc-postings", effectiveCompanyId] }),
      queryClient.invalidateQueries({ queryKey: ["ssc-lots", effectiveCompanyId] }),
      queryClient.invalidateQueries({ queryKey: ["ssc-line-balance", effectiveCompanyId] }),
      queryClient.invalidateQueries({ queryKey: ["ssc-balance"] }),
    ]);
  }

  async function handlePostLines() {
    setError("");
    setNotice("");
    if (!effectiveCompanyId) {
      setError("Select a company first.");
      return;
    }
    for (const [index, line] of lines.entries()) {
      if (!line.materialId || !line.storageLocationId) {
        setError(`Line ${index + 1}: material and storage location are required.`);
        return;
      }
      if (!line.fromStockType || !line.toStockType) {
        setError(`Line ${index + 1}: pick From and To.`);
        return;
      }
      if (!Number(line.quantity) || Number(line.quantity) <= 0) {
        setError(`Line ${index + 1}: quantity must be greater than zero.`);
        return;
      }
      if (!toTrimmedString(line.reason)) {
        setError(`Line ${index + 1}: reason is required.`);
        return;
      }
    }
    try {
      await postStockStatusChange({
        company_id: effectiveCompanyId,
        lines: lines.map((line) => ({
          material_id: line.materialId,
          storage_location_id: line.storageLocationId,
          batch_number: line.batchNumber || undefined,
          packing_po_number: line.packingPoNumber || undefined,
          from_stock_type: line.fromStockType,
          to_stock_type: line.toStockType,
          quantity: Number(line.quantity),
          reason: line.reason,
        })),
      });
      setNotice(`Posted ${lines.length} line${lines.length === 1 ? "" : "s"}.`);
      setLines([emptyLine()]);
      await refreshStock();
    } catch (postError) {
      setError(postError instanceof Error ? postError.message : "SSC_POST_FAILED");
    }
  }

  async function handleApprove(postingId) {
    setError("");
    setNotice("");
    try {
      await approveStockStatusChangePosting(postingId);
      setNotice("Approved and posted.");
      await refreshStock();
    } catch (approveError) {
      setError(approveError instanceof Error ? approveError.message : "SSC_APPROVE_FAILED");
    }
  }

  async function handleReverse(postingId) {
    setError("");
    setNotice("");
    const reason = window.prompt("Reason for reversing this posting?");
    if (!reason || !reason.trim()) return;
    try {
      await reverseStockStatusChangePosting(postingId, reason.trim());
      setNotice("Reversed.");
      await refreshStock();
    } catch (reverseError) {
      setError(reverseError instanceof Error ? reverseError.message : "SSC_REVERSE_FAILED");
    }
  }

  const lookupLots = balanceResultQuery.data?.lots ?? [];
  // Batch-wise items hold nothing under "no batch", so with Batch left blank the
  // cards show the total of the list below them.
  const balances = balanceResultQuery.data && !balanceQuery?.batch_number && lookupLots.length
    ? Object.fromEntries(Object.keys(STOCK_TYPE_LABELS).map((key) => [
      key,
      { quantity: lookupLots.reduce((sum, lot) => sum + Number(lot[key] ?? 0), 0) },
    ]))
    : balanceResultQuery.data;

  return (
    <ErpScreenScaffold
      eyebrow="Quality Assurance"
      title="Stock Status Change"
      notices={[
        ...(error ? [{ key: "ssc-error", tone: "error", message: error }] : []),
        ...(notice ? [{ key: "ssc-notice", tone: "success", message: notice }] : []),
      ]}
    >
      <div className="grid gap-4">
        <ErpSectionCard eyebrow="Locate stock" title="Quick lookup">
          <div className="grid gap-3 md:grid-cols-4">
            <TransactionCompanySelector
              runtimeContext={runtimeContext}
              value={companyId}
              onChange={setCompanyId}
              label="Company"
            />
            <label className="grid gap-1 text-sm text-slate-700">
              <span className="font-medium text-slate-800">Material</span>
              <ErpComboboxField
                value={lookupMaterialId}
                onChange={setLookupMaterialId}
                options={materialOptions}
                placeholder="Select material"
                blankLabel="Select material"
                inputClassName="h-9 w-full border border-slate-300 bg-white px-3 text-sm text-slate-900 outline-none focus:border-sky-500"
              />
            </label>
            <label className="grid gap-1 text-sm text-slate-700">
              <span className="font-medium text-slate-800">Storage Location</span>
              <ErpComboboxField
                value={lookupSlocId}
                onChange={setLookupSlocId}
                options={slocOptions}
                placeholder="Select location"
                blankLabel="Select location"
                inputClassName="h-9 w-full border border-slate-300 bg-white px-3 text-sm text-slate-900 outline-none focus:border-sky-500"
              />
            </label>
            <label className="grid gap-1 text-sm text-slate-700">
              <span className="font-medium text-slate-800">Batch</span>
              <input
                className="min-h-9 border border-slate-300 bg-white px-3 py-2 text-sm"
                value={lookupBatch}
                onChange={(event) => setLookupBatch(event.target.value)}
                placeholder="Optional"
              />
            </label>
          </div>
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              onClick={handleCheckBalance}
              className="rounded border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50"
            >
              Check balance
            </button>
          </div>
          {balances ? (
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              {Object.entries(STOCK_TYPE_LABELS).map(([key, label]) => (
                <div key={key} className="rounded bg-slate-50 px-3 py-2">
                  <div className="text-xs text-slate-500">{label}</div>
                  <div className="text-base tabular-nums text-slate-900">{formatQuantity(balances[key]?.quantity)}</div>
                </div>
              ))}
            </div>
          ) : null}
          {lookupLots.length ? (
            <div className="mt-3 overflow-x-auto"><LotList lots={lookupLots} /></div>
          ) : null}
        </ErpSectionCard>

        <ErpSectionCard eyebrow="Change status" title="Multi-line">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] border-collapse text-xs">
              <thead>
                <tr className="bg-slate-900 text-left text-slate-200">
                  <th className="px-2 py-2 font-normal">Material</th>
                  <th className="px-2 py-2 font-normal">SLoc</th>
                  <th className="px-2 py-2 font-normal">Batch / PPO</th>
                  <th className="px-2 py-2 font-normal">From</th>
                  <th className="px-2 py-2 font-normal">To</th>
                  <th className="px-2 py-2 text-right font-normal">Qty</th>
                  <th className="px-2 py-2 font-normal">Reason</th>
                  <th className="px-2 py-2" />
                </tr>
              </thead>
              <tbody>
                {lines.map((line, lineIndex) => {
                  const selectedMaterial = materialOptions.find((option) => option.value === line.materialId);
                  const isFg = Boolean(selectedMaterial?.isFg);
                  const lots = lineLotQueries[lineIndex]?.data ?? [];
                  const toOptions = line.fromStockType ? VALID_TRANSITIONS[line.fromStockType] ?? [] : [];
                  const lineBalance = lineBalanceQueries[lineIndex]?.data ?? null;
                  const lineBalanceLoading = lineBalanceQueries[lineIndex]?.isFetching ?? false;
                  const availableForFrom = line.fromStockType ? lineBalance?.[line.fromStockType]?.quantity : null;
                  return (
                    <Fragment key={line.key}>
                    <tr className="border-t border-slate-200 odd:bg-slate-50">
                      <td className="px-2 py-1">
                        <ErpComboboxField
                          value={line.materialId}
                          onChange={(value) => {
                            const material = materialOptions.find((option) => option.value === value);
                            updateLine(line.key, {
                              materialId: value,
                              materialLabel: material?.label ?? "",
                              isFg: Boolean(material?.isFg),
                            });
                          }}
                          options={materialOptions}
                          placeholder="Select material"
                          blankLabel="Select material"
                          inputClassName="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 outline-none focus:border-sky-500"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <ErpComboboxField
                          value={line.storageLocationId}
                          onChange={(value) => updateLine(line.key, { storageLocationId: value })}
                          options={slocOptions}
                          placeholder="Select location"
                          blankLabel="Select location"
                          inputClassName="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 outline-none focus:border-sky-500"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <div className="flex flex-col gap-1">
                          <input
                            className="min-h-8 w-full border border-slate-300 px-2 py-1 text-xs"
                            placeholder="Batch"
                            value={line.batchNumber}
                            onChange={(event) => updateLine(line.key, { batchNumber: event.target.value })}
                          />
                          {isFg ? (
                            <input
                              className="min-h-8 w-full border border-slate-300 px-2 py-1 text-xs"
                              placeholder="Packing PO (blank for MTS SKU)"
                              value={line.packingPoNumber}
                              onChange={(event) => updateLine(line.key, { packingPoNumber: event.target.value })}
                            />
                          ) : null}
                        </div>
                      </td>
                      <td className="px-2 py-1">
                        <ErpComboboxField
                          value={line.fromStockType}
                          onChange={(value) => updateLine(line.key, { fromStockType: value, toStockType: "" })}
                          options={Object.entries(STOCK_TYPE_LABELS).map(([key, label]) => ({ value: key, label }))}
                          placeholder="Select"
                          blankLabel="Select"
                          inputClassName="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 outline-none focus:border-sky-500"
                        />
                        {line.materialId && line.storageLocationId && line.fromStockType ? (
                          <div className="mt-1 text-[10px] text-slate-500">
                            {lineBalanceLoading
                              ? "Checking…"
                              : `Avail (${STOCK_TYPE_LABELS[line.fromStockType]}): ${formatQuantity(availableForFrom)}`}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-2 py-1">
                        <ErpComboboxField
                          value={line.toStockType}
                          onChange={(value) => updateLine(line.key, { toStockType: value })}
                          options={toOptions.map((key) => ({ value: key, label: STOCK_TYPE_LABELS[key] }))}
                          placeholder="Select"
                          blankLabel="Select"
                          disabled={!line.fromStockType}
                          inputClassName="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 outline-none focus:border-sky-500"
                        />
                        {line.fromStockType === "BLOCKED" && line.toStockType === "UNRESTRICTED" ? (
                          <div className="mt-1 text-[10px] text-amber-700">Needs Manager approval</div>
                        ) : null}
                      </td>
                      <td className="px-2 py-1 text-right">
                        <input
                          type="number"
                          className="min-h-8 w-24 border border-slate-300 px-2 py-1 text-right text-xs"
                          placeholder={isFg ? "Packs / MTS KG" : "Qty"}
                          value={line.quantity}
                          onChange={(event) => updateLine(line.key, { quantity: event.target.value })}
                        />
                      </td>
                      <td className="px-2 py-1">
                        <input
                          className="min-h-8 w-full border border-slate-300 px-2 py-1 text-xs"
                          value={line.reason}
                          onChange={(event) => updateLine(line.key, { reason: event.target.value })}
                        />
                      </td>
                      <td className="px-2 py-1 text-right">
                        <button
                          type="button"
                          onClick={() => removeLine(line.key)}
                          className="text-xs text-rose-700 hover:underline"
                          disabled={lines.length === 1}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                    {lots.length ? (
                      <tr>
                        <td colSpan={8} className="bg-sky-50 px-2 py-1">
                          <LotList
                            lots={lots}
                            onPick={(lot, stockType) => updateLine(line.key, {
                              batchNumber: lot.batch_number,
                              packingPoNumber: lot.packing_po_number,
                              fromStockType: stockType,
                              toStockType: "",
                            })}
                          />
                        </td>
                      </tr>
                    ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex items-center justify-between">
            <button
              type="button"
              onClick={addLine}
              className="rounded border border-slate-300 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
            >
              + Add row
            </button>
            <button
              type="button"
              onClick={() => void handlePostLines()}
              className="rounded bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-700"
            >
              Post {lines.length} line{lines.length === 1 ? "" : "s"}
            </button>
          </div>
        </ErpSectionCard>

        <ErpSectionCard eyebrow="Recent postings" title="History">
          <div className="mb-2 flex items-center gap-2">
            <input
              list="ssc-postings-search-options"
              value={postingsSearch}
              onChange={(event) => setPostingsSearch(event.target.value)}
              placeholder="Search across every column..."
              className="h-8 w-full max-w-md rounded border border-slate-300 bg-white px-2.5 text-sm text-slate-800 outline-none focus:border-sky-500"
            />
            <datalist id="ssc-postings-search-options">
              {postingsSearchOptions.map((option) => <option key={option} value={option} />)}
            </datalist>
            {hasActivePostingsSearch ? (
              <>
                <button type="button" onClick={() => setPostingsSearch("")} className="h-8 rounded border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-600 hover:bg-slate-100">
                  Clear
                </button>
                <span className="text-xs text-slate-500">{filteredPostings.length} of {postings.length} postings</span>
              </>
            ) : null}
          </div>
          <ErpDenseGrid
            columns={[
              ...POSTINGS_COLUMNS,
              {
                key: "actions",
                label: "",
                width: "120px",
                render: (row) => {
                  if (row.status === "PENDING_APPROVAL") {
                    return (
                      <button
                        type="button"
                        onClick={() => void handleApprove(row.id)}
                        className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50"
                      >
                        Approve
                      </button>
                    );
                  }
                  if (row.status === "POSTED") {
                    return (
                      <button
                        type="button"
                        onClick={() => void handleReverse(row.id)}
                        className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50"
                      >
                        Reverse
                      </button>
                    );
                  }
                  return null;
                },
              },
            ]}
            rows={filteredPostings}
            rowKey={(row) => row.id}
            emptyMessage={hasActivePostingsSearch ? "No rows match this search." : "No recent postings."}
          />
        </ErpSectionCard>
      </div>
    </ErpScreenScaffold>
  );
}
