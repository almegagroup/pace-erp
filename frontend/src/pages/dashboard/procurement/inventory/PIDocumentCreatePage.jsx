/*
 * PIDocumentCreatePage — MI01, §119.4/§119.7/§119.12/§119.13.
 * Dedicated Create page (not a List-page side panel — FG/SFG batch/PO + multi-location
 * selection is too complex for that). LOCATION_WISE sweeps each chosen location (one PID per
 * location, all of one company); ITEM_WISE lets the
 * Auditor search a material, see its stock across EVERY location (§119.12 correction — one PID
 * can now span multiple locations), and stage rows before actually creating the document.
 */
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import ErpComboboxField from "../../../../components/forms/ErpComboboxField.jsx";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import ErpDenseFormRow from "../../../../components/forms/ErpDenseFormRow.jsx";
import TransactionCompanySelector from "../../../../components/inputs/TransactionCompanySelector.jsx";
import { resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import ErpScreenScaffold, { ErpFieldPreview, ErpSectionCard } from "../../../../components/templates/ErpScreenScaffold.jsx";
import { useMenu } from "../../../../context/useMenu.js";
import { useScreenBackInterceptor } from "../../../../hooks/useScreenBackInterceptor.js";
import { openScreen } from "../../../../navigation/screenStackEngine.js";
import { OPERATION_SCREENS } from "../../../../navigation/screens/projects/operationModule/operationScreens.js";
import { listStorageLocations } from "../../om/omApi.js";
import { createPIDocument, getPIMaterialLocationBreakdown } from "../procurementApi.js";
import {
  MASTER_PICKER_FETCH_LIMIT,
  useMaterialOptionsQuery,
} from "../../../../hooks/queries/useOmMasterQueries.js";
import StorageLocationMultiSelect from "./StorageLocationMultiSelect.jsx";

const PI_MATERIAL_TYPES = new Set(["RM", "PM", "INT", "SFG", "FG"]);
const STOCK_TYPES = ["UNRESTRICTED", "QUALITY_INSPECTION", "BLOCKED"];

function getModeLabel(mode) {
  if (mode === "LOCATION_WISE") return "Location-wise";
  if (mode === "ITEM_WISE") return "Item-wise";
  if (mode === "MANUAL_WISE") return "Manual item-wise";
  return String(mode || "—");
}

function getMultiModeScopeCaption(mode) {
  return mode === "MANUAL_WISE" ? "Manually staged rows" : "Staged stock-backed rows";
}

function normalizeLocationRows(payload) {
  if (Array.isArray(payload?.data)) return payload.data;
  return Array.isArray(payload) ? payload : [];
}

function stagedKey(row) {
  return [row.material_id, row.stock_type, row.storage_location_id, row.batch_number ?? "", row.packing_order_id ?? ""].join("::");
}

function normalizeCreateErrorMessage(message, mode) {
  const text = String(message || "").trim();
  if (!text) return "PID create failed.";
  if (text.includes("storage_location_id does not belong to company_id")) {
    return "The selected storage location no longer matches the current company. Re-select the location and try again.";
  }
  if (text.includes("company_id, count_date, posting_date, and valid mode are required")) {
    return "Company, mode, count date, and posting date are required.";
  }
  if (text.includes("storage_location_id is required for LOCATION_WISE mode")) {
    return "Choose a storage location before creating a location-wise PID.";
  }
  if (text.includes("At least one valid PI item is required for this mode")) {
    return "Stage at least one valid PID row before creating this document.";
  }
  if (text.includes("PI_COMPANY_MATERIAL_SCOPE_INVALID")) {
    return "The selected material is not mapped to the current company.";
  }
  if (text.includes("PI_ITEM_MATERIAL_INVALID")) {
    return "Only RM, PM, Intermediate, SFG, and FG materials are allowed in PID.";
  }
  if (text === "PI_CREATE_FAILED") {
    return mode === "LOCATION_WISE"
      ? "Could not create the location-wise PID."
      : mode === "MANUAL_WISE"
        ? "Could not create the manual item-wise PID."
        : "Could not create the item-wise PID.";
  }
  return text;
}

export default function PIDocumentCreatePage() {
  const navigate = useNavigate();
  const { runtimeContext } = useMenu();
  const [companyId, setCompanyId] = useState(() => resolveDefaultTransactionCompanyId(runtimeContext));
  const [mode, setMode] = useState("LOCATION_WISE");
  const [storageLocationIds, setStorageLocationIds] = useState([]);
  // LOCATION_WISE with several locations: one row per location once Create PID has run.
  const [results, setResults] = useState([]);
  const [progress, setProgress] = useState("");
  const [countDate, setCountDate] = useState(new Date().toISOString().slice(0, 10));
  const [postingDate, setPostingDate] = useState(new Date().toISOString().slice(0, 10));
  const [notes, setNotes] = useState("");
  const [isOpeningStockSource, setIsOpeningStockSource] = useState(false);
  // §MI01-ignore-zero-2026-08-14 — unchecked by default: a full physical sweep should include
  // every material that ever moved through this location, even ones currently at zero book
  // stock (that's exactly the case a physical count is meant to catch — phantom stock the
  // system doesn't know about). Checking this trades completeness for a faster, leaner sweep.
  const [ignoreZeroStock, setIgnoreZeroStock] = useState(false);

  // ITEM_WISE staging
  const [searchMaterialId, setSearchMaterialId] = useState("");
  const [breakdown, setBreakdown] = useState(null); // { material, items }
  const [breakdownLoading, setBreakdownLoading] = useState(false);
  const [checkedKeys, setCheckedKeys] = useState({});
  const [stagedItems, setStagedItems] = useState([]); // [{material_id, stock_type, storage_location_id, batch_number, packing_order_id, book_qty, ...display}]
  const [manualDraft, setManualDraft] = useState({ material_id: "", stock_type: "UNRESTRICTED", storage_location_id: "" });

  const [locations, setLocations] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);

  const materialQuery = useMaterialOptionsQuery({
    limit: MASTER_PICKER_FETCH_LIMIT,
    offset: 0,
    status: "ACTIVE",
    ...(mode === "MANUAL_WISE" && companyId ? { company_id: companyId } : {}),
  });
  const materialOptions = useMemo(
    () =>
      materialQuery.materials
        .filter((row) => PI_MATERIAL_TYPES.has(String(row.material_type || "").toUpperCase()))
        .map((row) => ({ value: row.id, label: [row.material_name, row.document_name].filter(Boolean).join(" — ") || "Material" })),
    [materialQuery.materials],
  );

  useEffect(() => {
    let active = true;
    if (!companyId) {
      setLocations([]);
      return undefined;
    }
    listStorageLocations({ company_id: companyId, is_active: true })
      .then((result) => { if (active) setLocations(normalizeLocationRows(result)); })
      .catch(() => { if (active) setLocations([]); });
    return () => { active = false; };
  }, [companyId]);

  useEffect(() => {
    setStorageLocationIds([]);
    setResults([]);
    setSearchMaterialId("");
    setBreakdown(null);
    setCheckedKeys({});
    setStagedItems([]);
    setManualDraft({ material_id: "", stock_type: "UNRESTRICTED", storage_location_id: "" });
    setError("");
  }, [companyId]);

  useEffect(() => {
    setError("");
    setSearchMaterialId("");
    setBreakdown(null);
    setCheckedKeys({});
    setManualDraft({ material_id: "", stock_type: "UNRESTRICTED", storage_location_id: "" });
    if (mode === "LOCATION_WISE") {
      setStagedItems([]);
      return;
    }
    setStorageLocationIds([]);
    setResults([]);
  }, [mode]);

  useEffect(() => {
    setStorageLocationIds((current) => {
      const kept = current.filter((id) => locations.some((row) => String(row.id || "") === String(id)));
      return kept.length === current.length ? current : kept;
    });
  }, [locations]);

  const locationOptions = useMemo(
    () => locations.map((row) => ({ value: row.id, label: `${row.code ?? row.storage_location_code ?? row.id} — ${row.name ?? row.storage_location_name ?? ""}`.trim() })),
    [locations],
  );

  async function handleSearchMaterial(materialId) {
    setSearchMaterialId(materialId);
    setBreakdown(null);
    setCheckedKeys({});
    if (!materialId || !companyId) return;
    setBreakdownLoading(true);
    setError("");
    try {
      const result = await getPIMaterialLocationBreakdown({ company_id: companyId, material_id: materialId });
      setBreakdown(result);
    } catch (fetchError) {
      setError(fetchError instanceof Error ? fetchError.message : "PI_MATERIAL_LOCATIONS_FAILED");
    } finally {
      setBreakdownLoading(false);
    }
  }

  function addCheckedToStaged() {
    const rows = Array.isArray(breakdown?.items) ? breakdown.items : [];
    const toAdd = rows.filter((row) => checkedKeys[stagedKey(row)]);
    if (toAdd.length === 0) return;
    setStagedItems((current) => {
      const existingKeys = new Set(current.map(stagedKey));
      const fresh = toAdd
        .filter((row) => !existingKeys.has(stagedKey(row)))
        .map((row) => ({ ...row, material: breakdown.material }));
      return [...current, ...fresh];
    });
    setCheckedKeys({});
    setSearchMaterialId("");
    setBreakdown(null);
  }

  function removeStaged(row) {
    setStagedItems((current) => current.filter((entry) => stagedKey(entry) !== stagedKey(row)));
  }

  function addManualDraftToStaged() {
    if (!manualDraft.material_id || !manualDraft.storage_location_id || !manualDraft.stock_type) {
      setError("Material, storage location, and stock type are required before staging a manual PID row.");
      return;
    }
    const material = materialQuery.materials.find((row) => String(row.id) === String(manualDraft.material_id));
    const location = locations.find((row) => String(row.id) === String(manualDraft.storage_location_id));
    if (!material || !location) {
      setError("Select a valid company-mapped material and storage location before staging.");
      return;
    }
    const row = {
      material_id: manualDraft.material_id,
      stock_type: manualDraft.stock_type,
      storage_location_id: manualDraft.storage_location_id,
      batch_number: null,
      packing_order_id: null,
      book_qty: 0,
      base_uom_code: material.base_uom_code ?? "",
      material,
      storage_location_code: location.code ?? location.storage_location_code ?? null,
      storage_location_name: location.name ?? location.storage_location_name ?? null,
      scope_source: "MANUAL",
    };
    setStagedItems((current) => {
      const existingKeys = new Set(current.map(stagedKey));
      return existingKeys.has(stagedKey(row)) ? current : [...current, row];
    });
    setManualDraft((current) => ({ ...current, material_id: "" }));
    setError("");
  }

  const canCreate = companyId && countDate && postingDate
    && (mode === "LOCATION_WISE" ? storageLocationIds.length > 0 : stagedItems.length > 0);
  const headerReady = Boolean(companyId && countDate && postingDate);
  const scopeReady = mode === "LOCATION_WISE" ? storageLocationIds.length > 0 : stagedItems.length > 0;
  // List order, so the PID numbers run in the same order as the location codes.
  const selectedLocations = locationOptions.filter((option) => storageLocationIds.includes(option.value));

  useScreenBackInterceptor(() => {
    if (page <= 1 || results.length > 0) return false;
    setPage((current) => Math.max(1, current - 1));
    return true;
  });

  function openPID(id) {
    openScreen(OPERATION_SCREENS.PROC_PI_DETAIL.screen_code, { context: { id } });
    navigate(`/dashboard/procurement/physical-inventory/${encodeURIComponent(id)}`);
  }

  async function handleCreate() {
    setError("");
    if (!canCreate) {
      setError(mode === "LOCATION_WISE" ? "Company, storage location, count date, and posting date are required." : "Company, count date, posting date, and at least one staged item are required.");
      return;
    }
    setSaving(true);
    const base = {
      company_id: companyId,
      mode,
      count_date: countDate,
      posting_date: postingDate,
      notes: notes.trim() || null,
      is_opening_stock_source: isOpeningStockSource,
    };
    // One create request per PID: each location-wise PID covers exactly one location.
    const requests = mode === "LOCATION_WISE"
      ? selectedLocations.map((location) => ({
        location,
        payload: { ...base, storage_location_id: location.value, ignore_zero_stock: ignoreZeroStock },
      }))
      : [{
        location: null,
        payload: { ...base, items: stagedItems.map((row) => ({ material_id: row.material_id, stock_type: row.stock_type, storage_location_id: row.storage_location_id })) },
      }];
    const outcome = [];
    // DEPENDENT: one at a time, so PID numbers follow location order; a failed location does not stop the rest.
    for (const [index, request] of requests.entries()) {
      if (requests.length > 1) setProgress(`${index + 1}/${requests.length}`);
      try {
        const created = await createPIDocument(request.payload);
        outcome.push({ key: request.location?.value ?? "single", location: request.location?.label ?? "", id: created?.id ?? null, document_number: created?.document_number ?? "", error: "" });
      } catch (saveError) {
        // §119.9 — a blocked material surfaces which PID document owns the block.
        const message = saveError instanceof Error ? saveError.message : "PI_CREATE_FAILED";
        outcome.push({ key: request.location?.value ?? "single", location: request.location?.label ?? "", id: null, document_number: "", error: normalizeCreateErrorMessage(message, mode) });
      }
    }
    setSaving(false);
    setProgress("");
    if (requests.length === 1) {
      if (outcome[0].id) openPID(outcome[0].id);
      else setError(outcome[0].error || "PID create failed.");
      return;
    }
    setResults(outcome);
  }

  return (
    <ErpScreenScaffold
      eyebrow="Procurement Inventory"
      title="New Physical Inventory Document"
      notices={[
        ...(error ? [{ key: "pi-create-error", tone: "error", message: error }] : []),
        {
          key: "pi-create-stage",
          tone: "info",
          message: mode === "LOCATION_WISE"
            ? "MI01 Location-wise: choose the company and storage location(s). Each location gets its own PID."
            : mode === "ITEM_WISE"
              ? "MI01 Item-wise: search a material, pick the exact location rows you want, stage them, then create the PID."
              : "MI01 Manual item-wise: choose a company-mapped material, storage location, and stock type, stage multiple rows, then create the PID.",
        },
      ]}
      actions={[
        {
          key: "back",
          label: page === 1 || results.length > 0 ? "Back To List" : "Back",
          tone: "neutral",
          onClick: () => {
            if (page > 1 && results.length === 0) {
              setPage((current) => Math.max(1, current - 1));
              return;
            }
            openScreen(OPERATION_SCREENS.PROC_PI_LIST.screen_code);
            navigate("/dashboard/procurement/physical-inventory");
          },
        },
        ...(page === 1 ? [{
          key: "next-header",
          label: "Continue To Scope",
          tone: "primary",
          onClick: () => setPage(2),
          disabled: !headerReady,
        }] : []),
        ...(page === 2 ? [{
          key: "next-scope",
          label: "Continue To Review",
          tone: "primary",
          onClick: () => setPage(3),
          disabled: !scopeReady,
        }] : []),
        {
          key: "create",
          label: saving ? `Creating ${progress}...` : selectedLocations.length > 1 && mode === "LOCATION_WISE" ? `Create ${selectedLocations.length} PIDs` : "Create PID",
          tone: "primary",
          onClick: () => void handleCreate(),
          disabled: saving || !canCreate || page !== 3 || results.length > 0,
        },
      ]}
    >
      <div className="grid gap-4">
        <div className="grid gap-4 xl:grid-cols-4">
          <ErpFieldPreview label="Step" value="MI01 Create" tone="sky" />
          <ErpFieldPreview label="Page" value={page === 1 ? "Header" : page === 2 ? "Scope Build" : "Review"} />
          <ErpFieldPreview label="Mode" value={getModeLabel(mode)} />
          <ErpFieldPreview label="Company Scope" value={companyId ? "Selected" : "Required"} />
          <ErpFieldPreview
            label="Ready To Create"
            value={canCreate ? "Yes" : "No"}
            caption={mode === "LOCATION_WISE" ? "Need company + location + dates" : `${getMultiModeScopeCaption(mode)} ${stagedItems.length}`}
          />
        </div>

        {page === 1 ? (
        <ErpSectionCard eyebrow="Page 1" title="Document Header">
          <div className="grid gap-3 md:grid-cols-3 xl:grid-cols-6">
            <div className="md:col-span-1 xl:col-span-2">
              <TransactionCompanySelector runtimeContext={runtimeContext} value={companyId} onChange={setCompanyId} label="Company" />
            </div>
            <label className="grid gap-1 text-xs font-semibold text-slate-700">
              Mode <span className="text-rose-500">*</span>
              <select
                value={mode}
                onChange={(event) => { setMode(event.target.value); setStagedItems([]); setBreakdown(null); }}
                className="h-8 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
              >
                <option value="LOCATION_WISE">Location-wise</option>
                <option value="ITEM_WISE">Item-wise</option>
                <option value="MANUAL_WISE">Manual item-wise</option>
              </select>
            </label>
            <label className="grid gap-1 text-xs font-semibold text-slate-700">
              Count Date <span className="text-rose-500">*</span>
              <input
                type="date"
                value={countDate}
                onChange={(event) => {
                  const next = event.target.value;
                  setCountDate(next);
                  setPostingDate((current) => (current === countDate ? next : current));
                }}
                className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
              />
            </label>
            <label className="grid gap-1 text-xs font-semibold text-slate-700">
              Posting Date <span className="text-rose-500">*</span>
              <input
                type="date"
                value={postingDate}
                onChange={(event) => setPostingDate(event.target.value)}
                className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
              />
            </label>
            {mode === "LOCATION_WISE" ? (
              <div className="grid gap-1 text-xs font-semibold text-slate-700 xl:col-span-2">
                <span>Storage Location <span className="text-rose-500">*</span></span>
                <StorageLocationMultiSelect options={locationOptions} value={storageLocationIds} onChange={setStorageLocationIds} />
                {companyId && locationOptions.length === 0 ? (
                  <span className="text-[11px] font-normal text-amber-700">
                    No active storage location is currently available for the selected company.
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <label className="grid gap-1 text-xs font-semibold text-slate-700">
              Notes
              <textarea
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                className="min-h-[60px] w-full border border-slate-300 bg-[#fffef7] px-2 py-2 text-sm font-normal text-slate-900 outline-none focus:border-sky-500"
              />
            </label>
            <div className="flex items-end">
              <label className="flex items-start gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={isOpeningStockSource}
                  onChange={(event) => setIsOpeningStockSource(event.target.checked)}
                  className="mt-0.5 h-4 w-4"
                />
                <span>
                  <span className="font-semibold">Opening Stock Source</span> — once posted, this document's
                  count becomes the official Opening Stock reference for the next period.
                </span>
              </label>
            </div>
            {mode === "LOCATION_WISE" ? (
              <div className="flex items-end md:col-span-2">
                <label className="flex items-start gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={ignoreZeroStock}
                    onChange={(event) => setIgnoreZeroStock(event.target.checked)}
                    className="mt-0.5 h-4 w-4"
                  />
                  <span>
                    <span className="font-semibold">Ignore Zero Stock</span> — skip materials with zero book
                    quantity at this location. Unchecked (default) includes them too, so the count can catch
                    stock the system doesn't know about, not just confirm what it already expects. A material
                    can appear as multiple rows here — one per stock type (Unrestricted/QI/Blocked) currently
                    or previously present at this location.
                  </span>
                </label>
              </div>
            ) : null}
          </div>
        </ErpSectionCard>
        ) : null}

        {page === 2 && mode === "LOCATION_WISE" ? (
          <ErpSectionCard eyebrow="Page 2" title="Scope Selection">
            <div className="grid gap-4">
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                <ErpFieldPreview label="Company" value={companyId ? "Resolved" : "—"} />
                <ErpFieldPreview label="Mode" value="Location-wise" />
                <ErpFieldPreview label="Ready" value={scopeReady ? "Yes" : "No"} caption="One PID per location" />
              </div>
              <div className="grid max-w-xl gap-1 text-xs font-semibold text-slate-700">
                <span>Storage Location <span className="text-rose-500">*</span></span>
                <StorageLocationMultiSelect options={locationOptions} value={storageLocationIds} onChange={setStorageLocationIds} />
              </div>
              <label className="flex items-start gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={ignoreZeroStock}
                  onChange={(event) => setIgnoreZeroStock(event.target.checked)}
                  className="mt-0.5 h-4 w-4"
                />
                <span>
                  <span className="font-semibold">Ignore Zero Stock</span> — skip materials with zero book
                  quantity at this location. Leave unchecked for a full physical sweep.
                </span>
              </label>
            </div>
          </ErpSectionCard>
        ) : null}

        {page === 2 && mode === "ITEM_WISE" ? (
          <ErpSectionCard eyebrow="Page 2" title="Build Item Scope">
            <div className="grid gap-3">
              <ErpDenseFormRow label="Material">
                <ErpComboboxField
                  value={searchMaterialId}
                  onChange={(value) => void handleSearchMaterial(value)}
                  options={materialOptions}
                  blankLabel="Search material"
                />
              </ErpDenseFormRow>

              {breakdownLoading ? (
                <div className="text-sm text-slate-500">Loading stock breakdown...</div>
              ) : breakdown ? (
                <>
                  <ErpDenseGrid
                    columns={[
                      {
                        key: "check",
                        label: "",
                        width: "40px",
                        render: (row) => (
                          <input
                            type="checkbox"
                            checked={Boolean(checkedKeys[stagedKey(row)])}
                            onChange={(event) => setCheckedKeys((current) => ({ ...current, [stagedKey(row)]: event.target.checked }))}
                            className="h-4 w-4"
                          />
                        ),
                      },
                      { key: "storage_location_name", label: "Location", width: "220px", render: (row) => (row.storage_location_code || row.storage_location_name ? `${row.storage_location_code ?? "—"} — ${row.storage_location_name ?? "—"}` : "—") },
                      { key: "stock_type", label: "Stock Type", width: "140px" },
                      { key: "batch_number", label: "Batch", width: "110px", render: (row) => row.batch_number ?? "—" },
                      { key: "packing_order_id", label: "Packing PO", width: "110px", render: (row) => (row.packing_order_id ? "Linked" : "—") },
                      { key: "book_qty", label: "Book Qty", width: "110px" },
                      { key: "base_uom_code", label: "UoM", width: "70px" },
                    ]}
                    rows={breakdown.items}
                    rowKey={stagedKey}
                    emptyMessage="No stock found for this material in this company (a zero-qty row won't appear here — use the material search again to add a not-yet-in-system item)."
                    maxHeight="260px"
                  />
                  <div>
                    <button
                      type="button"
                      onClick={addCheckedToStaged}
                      className="border border-sky-300 bg-sky-50 px-3 py-2 text-sm font-semibold text-sky-900"
                    >
                      Add checked to PID
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          </ErpSectionCard>
        ) : null}

        {page === 2 && mode === "MANUAL_WISE" ? (
          <ErpSectionCard eyebrow="Page 2" title="Build Manual Scope">
            <div className="grid gap-3">
              <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_220px_220px_auto]">
                <ErpDenseFormRow label="Material" required>
                  <ErpComboboxField
                    value={manualDraft.material_id}
                    onChange={(value) => setManualDraft((current) => ({ ...current, material_id: value }))}
                    options={materialOptions}
                    blankLabel={companyId ? "Select company-mapped material" : "Select company first"}
                  />
                </ErpDenseFormRow>
                <ErpDenseFormRow label="Storage Location" required>
                  <select
                    value={manualDraft.storage_location_id}
                    onChange={(event) => setManualDraft((current) => ({ ...current, storage_location_id: event.target.value }))}
                    className="h-8 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                  >
                    <option value="">Select location</option>
                    {locationOptions.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </ErpDenseFormRow>
                <ErpDenseFormRow label="Stock Type" required>
                  <select
                    value={manualDraft.stock_type}
                    onChange={(event) => setManualDraft((current) => ({ ...current, stock_type: event.target.value }))}
                    className="h-8 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                  >
                    {STOCK_TYPES.map((entry) => (
                      <option key={entry} value={entry}>{entry}</option>
                    ))}
                  </select>
                </ErpDenseFormRow>
                <div className="flex items-end">
                  <button
                    type="button"
                    onClick={addManualDraftToStaged}
                    className="border border-sky-300 bg-sky-50 px-3 py-2 text-sm font-semibold text-sky-900"
                  >
                    Add row
                  </button>
                </div>
              </div>
              <div className="rounded border border-slate-200 bg-slate-50 px-3 py-3 text-sm text-slate-700">
                Manual item-wise mode lets you seed a PID even when there is no current stock row at that location. If stock already exists, backend will still resolve the real book quantity and batch/PO grain automatically.
              </div>
            </div>
          </ErpSectionCard>
        ) : null}

        {page === 2 && mode !== "LOCATION_WISE" ? (
          <ErpSectionCard eyebrow="Scope Review" title={`${stagedItems.length} item${stagedItems.length === 1 ? "" : "s"} staged`}>
            <ErpDenseGrid
              columns={[
                { key: "material", label: "Material", render: (row) => [row.material?.material_name, row.material?.document_name].filter(Boolean).join(" — ") || "—" },
                { key: "storage_location_name", label: "Location", width: "200px", render: (row) => (row.storage_location_code || row.storage_location_name ? `${row.storage_location_code ?? "—"} — ${row.storage_location_name ?? "—"}` : "—") },
                { key: "stock_type", label: "Stock Type", width: "140px" },
                { key: "batch_number", label: "Batch", width: "110px", render: (row) => row.batch_number ?? "—" },
                { key: "book_qty", label: "Book Qty", width: "100px" },
                { key: "scope_source", label: "Source", width: "120px", render: (row) => row.scope_source === "MANUAL" ? "Manual" : "Stock" },
                {
                  key: "actions",
                  label: "",
                  width: "80px",
                  render: (row) => (
                    <button type="button" onClick={() => removeStaged(row)} className="text-xs font-semibold text-rose-700">
                      Remove
                    </button>
                  ),
                },
              ]}
              rows={stagedItems}
              rowKey={stagedKey}
              emptyMessage="No items staged yet — search a material above."
              maxHeight="300px"
            />
          </ErpSectionCard>
        ) : null}

        {page === 3 && results.length === 0 ? (
          <ErpSectionCard eyebrow="Page 3" title="Review Before Create">
            <div className="grid gap-4">
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                <ErpFieldPreview label="Company" value={companyId ? "Resolved" : "—"} />
                <ErpFieldPreview label="Count Date" value={countDate || "—"} />
                <ErpFieldPreview label="Posting Date" value={postingDate || "—"} />
                <ErpFieldPreview label="Opening Source" value={isOpeningStockSource ? "Yes" : "No"} />
              </div>
              {mode === "LOCATION_WISE" ? (
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  <ErpFieldPreview label="Scope Mode" value="Location-wise" />
                  <ErpFieldPreview label="Storage Location" value={selectedLocations.map((option) => option.label).join(", ") || "—"} />
                  <ErpFieldPreview label="Ignore Zero Stock" value={ignoreZeroStock ? "Yes" : "No"} />
                </div>
              ) : (
                <ErpDenseGrid
                  columns={[
                    { key: "material", label: "Material", render: (row) => [row.material?.material_name, row.material?.document_name].filter(Boolean).join(" — ") || "—" },
                    { key: "storage_location_name", label: "Location", width: "200px", render: (row) => (row.storage_location_code || row.storage_location_name ? `${row.storage_location_code ?? "—"} — ${row.storage_location_name ?? "—"}` : "—") },
                    { key: "stock_type", label: "Stock Type", width: "140px" },
                    { key: "batch_number", label: "Batch", width: "110px", render: (row) => row.batch_number ?? "—" },
                    { key: "book_qty", label: "Book Qty", width: "100px" },
                    { key: "scope_source", label: "Source", width: "120px", render: (row) => row.scope_source === "MANUAL" ? "Manual" : "Stock" },
                  ]}
                  rows={stagedItems}
                  rowKey={stagedKey}
                  emptyMessage="No items staged yet."
                  maxHeight="320px"
                />
              )}
              {notes.trim() ? (
                <div className="rounded border border-slate-200 bg-slate-50 px-3 py-3 text-sm text-slate-700">
                  <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">Notes</div>
                  <div className="mt-1 whitespace-pre-wrap">{notes.trim()}</div>
                </div>
              ) : null}
            </div>
          </ErpSectionCard>
        ) : null}

        {results.length > 0 ? (
          <ErpSectionCard eyebrow="Result" title={`${results.filter((row) => row.id).length} of ${results.length} PIDs created`}>
            <ErpDenseGrid
              columns={[
                { key: "document_number", label: "PID Number", width: "140px", render: (row) => row.document_number || "—" },
                { key: "location", label: "Storage Location", width: "280px" },
                { key: "error", label: "Status", render: (row) => (row.id ? "Created" : <span className="text-rose-700">{row.error}</span>) },
                {
                  key: "open",
                  label: "",
                  width: "80px",
                  render: (row) => (row.id ? (
                    <button type="button" onClick={() => openPID(row.id)} className="text-xs font-semibold text-sky-700">
                      Open
                    </button>
                  ) : null),
                },
              ]}
              rows={results}
              rowKey={(row) => row.key}
              maxHeight="360px"
            />
          </ErpSectionCard>
        ) : null}
      </div>
    </ErpScreenScaffold>
  );
}
