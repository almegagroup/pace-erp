import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import ErpScreenScaffold, { ErpFieldPreview, ErpSectionCard } from "../../../../components/templates/ErpScreenScaffold.jsx";
import {
  MASTER_PICKER_FETCH_LIMIT,
  useCostCentersQuery,
  useVendorOptionsQuery,
} from "../../../../hooks/queries/useOmMasterQueries.js";
import { usePaymentTermOptionsQuery } from "../../../../hooks/queries/useProcurementMasterQueries.js";
import { useErpScreenHotkeys } from "../../../../hooks/useErpScreenHotkeys.js";
import { useMenu } from "../../../../context/useMenu.js";
import { resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import { getActiveScreenContext, popScreen } from "../../../../navigation/screenStackEngine.js";
import { openActionPrompt } from "../../../../store/actionPrompt.js";
import { openActionConfirm } from "../../../../store/actionConfirm.js";
import {
  addPoLots,
  amendPurchaseOrder,
  cancelPurchaseOrder,
  reinstatePurchaseOrder,
  confirmPurchaseOrder,
  getPoFilterOptions,
  getPurchaseOrder,
  knockOffPOLine,
  knockOffPO,
  setPoCrcp,
  setPoEffectiveDate,
  getPoContinuity,
  setPoContinuity,
  updatePurchaseOrder,
} from "../procurementApi.js";
import DocumentFlowSection from "../DocumentFlowSection.jsx";
import CrcpEditModal from "../CrcpEditModal.jsx";
import EffectiveDateEditModal from "../EffectiveDateEditModal.jsx";
import PoContinuityModal from "../PoContinuityModal.jsx";

async function readJsonSafe(response) {
  try {
    return await response.clone().json();
  } catch {
    return null;
  }
}

async function listPoCsns(companyId, poId) {
  const params = new URLSearchParams();
  if (companyId) {
    params.set("company_id", companyId);
  }
  params.set("po_id", poId);
  params.set("limit", "200");
  params.set("offset", "0");
  const response = await fetch(`${import.meta.env.VITE_API_BASE}/api/procurement/csns?${params.toString()}`, {
    credentials: "include",
  });
  const json = await readJsonSafe(response);
  if (!response.ok || !json?.ok) {
    throw new Error(json?.code ?? "PROCUREMENT_CSN_LIST_FAILED");
  }
  return json.data?.data ?? json.data ?? [];
}

function getHeaderStatusTone(status) {
  switch (String(status || "").toUpperCase()) {
    case "PENDING_APPROVAL":
      return "amber";
    case "CONFIRMED":
      return "sky";
    case "CLOSED":
      return "emerald";
    case "CANCELLED":
      return "rose";
    default:
      return "slate";
  }
}

function getLineStatusTone(status) {
  switch (String(status || "").toUpperCase()) {
    case "FULLY_RECEIVED":
      return "bg-emerald-100 text-emerald-800";
    case "PARTIALLY_RECEIVED":
      return "bg-amber-100 text-amber-800";
    case "KNOCKED_OFF":
    case "CANCELLED":
      return "bg-rose-100 text-rose-800";
    default:
      return "bg-sky-100 text-sky-800";
  }
}

function buildAmendmentState(lines, po) {
  return {
    delivery_date: po?.expected_delivery_date ?? "",
    payment_term_id: po?.payment_term_id ?? lines?.[0]?.payment_term_id ?? "",
    delivery_type: po?.delivery_type ?? "STANDARD",
    freight_term: po?.freight_term ?? lines?.[0]?.freight_term ?? "FOR",
    remarks: "",
    lines: (lines ?? []).map((line) => ({
      id: line.id,
      material_id: line.material_id,
      ordered_qty: String(line.ordered_qty ?? ""),
      unit_rate: String(line.unit_rate ?? ""),
      original_qty: String(line.ordered_qty ?? ""),
      original_rate: String(line.unit_rate ?? ""),
    })),
  };
}

function buildEditState(po, vendorType) {
  const line = po?.lines?.[0] ?? {};
  return {
    vendor_id: po?.vendor_id ?? "",
    vendor_type: String(vendorType || po?.vendor_type || "DOMESTIC").toUpperCase(),
    delivery_type: po?.delivery_type ?? "STANDARD",
    incoterm: po?.incoterm ?? "",
    payment_term_id: line.payment_term_id ?? po?.payment_term_id ?? "",
    freight_term: po?.freight_term ?? line.freight_term ?? "FOR",
    gst_terms: po?.gst_terms ?? line.gst_terms ?? "",
    cost_center_id: line.cost_center_id ?? po?.cost_center_id ?? "",
    expected_delivery_date: po?.expected_delivery_date ?? "",
    remarks: po?.remarks ?? "",
    has_rebate: Boolean(po?.has_rebate),
    rebate_rate: po?.rebate_rate ?? "",
    rebate_rate_uom_basis: po?.rebate_rate_uom_basis ?? "BASE_UOM",
    rebate_remarks: po?.rebate_remarks ?? "",
    line_material_id: line.material_id ?? "",
    line_material_display: line.material_display || line.material_id || "",
    ordered_qty: String(line.ordered_qty ?? ""),
    unit_rate: String(line.unit_rate ?? ""),
    po_uom_code: line.po_uom_code ?? "",
    line_remarks: line.remarks ?? "",
  };
}

function getRebateBasisLabel(value) {
  switch (String(value || "").toUpperCase()) {
    case "BASE_UOM":
      return "Base UOM";
    case "PO_UOM":
      return "PO UOM";
    default:
      return "—";
  }
}

export default function PODetailPage() {
  // NavigationStackBridge replays the screen-stack entry's literal route
  // ("/.../purchase-orders/:id") whenever it's pushed without a `context.id`
  // — the param ends up as the literal string ":id" instead of the real
  // UUID. Fall back to the screen-stack context (the same pattern Material/
  // Customer detail pages already use) whenever the path param looks wrong.
  const { id: routeId = "" } = useParams();
  const screenContext = useMemo(() => getActiveScreenContext() ?? {}, []);
  const id = routeId && routeId !== ":id" && routeId !== "id" ? routeId : (screenContext.id || "");
  const { runtimeContext } = useMenu();
  const resolvedCompanyId = resolveDefaultTransactionCompanyId(runtimeContext);
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState(buildEditState(null, ""));
  const [amendmentOpen, setAmendmentOpen] = useState(false);
  const [amendmentForm, setAmendmentForm] = useState({ delivery_date: "", payment_term_id: "", delivery_type: "STANDARD", freight_term: "FOR", remarks: "", lines: [] });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [crcpModalOpen, setCrcpModalOpen] = useState(false);
  const [crcpSaving, setCrcpSaving] = useState(false);
  const [crcpError, setCrcpError] = useState("");
  const [effectiveDateModalOpen, setEffectiveDateModalOpen] = useState(false);
  const [effectiveDateSaving, setEffectiveDateSaving] = useState(false);
  const [effectiveDateError, setEffectiveDateError] = useState("");
  const [continuityModalOpen, setContinuityModalOpen] = useState(false);
  const [continuitySaving, setContinuitySaving] = useState(false);
  const [continuityError, setContinuityError] = useState("");
  // Section 145 -- Bulk "Order in LOT". Lot Amend mode is entered from the Lot Amend list (the flag
  // also travels in the screen-stack context because the stack can replay the route without its query).
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const lotAmendMode = searchParams.get("lotAmend") === "1" || screenContext.lotAmend === true;
  const [lotDrafts, setLotDrafts] = useState([]);
  const vendorQuery = useVendorOptionsQuery({ limit: MASTER_PICKER_FETCH_LIMIT, offset: 0 });
  const paymentTermQuery = usePaymentTermOptionsQuery({ is_active: true });
  const poDetailQuery = useQuery({
    queryKey: ["procurement", "purchase-order-detail", id],
    enabled: Boolean(id),
    queryFn: () => getPurchaseOrder(id),
  });
  const po = poDetailQuery.data?.data ?? poDetailQuery.data ?? null;
  const companyId = po?.company_id || resolvedCompanyId || "";
  // CRCP (Cross Company) — §3.7 Point 3.2.2. Full active-company list (not
  // scoped to this user's own companies — CRCP shares with sister companies
  // the current user may not personally operate as), fetched only once the
  // modal is actually opened.
  const crcpCompaniesQuery = useQuery({
    queryKey: ["procurement", "po-filter-options", "crcp-companies"],
    enabled: crcpModalOpen,
    queryFn: () => getPoFilterOptions({}),
  });
  const crcpCompanies = Array.isArray(crcpCompaniesQuery.data?.companies) ? crcpCompaniesQuery.data.companies : [];
  const canEditCrcp = po ? !["CANCELLED", "CLOSED"].includes(String(po.status || "").toUpperCase()) : false;

  async function handleSaveCrcp(payload) {
    setCrcpSaving(true);
    setCrcpError("");
    try {
      await setPoCrcp(id, payload);
      setCrcpModalOpen(false);
      await poDetailQuery.refetch();
    } catch (saveError) {
      setCrcpError(saveError instanceof Error ? saveError.message : "PROCUREMENT_PO_CRCP_UPDATE_FAILED");
    } finally {
      setCrcpSaving(false);
    }
  }

  // §3.7 "Bulk PO/STO — Effective Date + Cutoff mechanism" (LOCKED 2026-09-30)
  async function handleSaveEffectiveDate(effectiveStartDate) {
    setEffectiveDateSaving(true);
    setEffectiveDateError("");
    try {
      await setPoEffectiveDate(id, { effective_start_date: effectiveStartDate });
      setEffectiveDateModalOpen(false);
      await poDetailQuery.refetch();
    } catch (saveError) {
      setEffectiveDateError(saveError instanceof Error ? saveError.message : "PROCUREMENT_EFFECTIVE_DATE_UPDATE_FAILED");
    } finally {
      setEffectiveDateSaving(false);
    }
  }

  // PO Continuity (2026-10-27) — exception to the Bulk Effective Date rule.
  // Offered only while this Bulk PO still has a live balance (a line not
  // Knocked-Off/Cancelled with open qty); the backend re-checks the same.
  const canSetContinuity = canEditCrcp
    && String(po?.delivery_type || "").toUpperCase() === "BULK"
    && Boolean(po?.effective_start_date)
    && (po?.lines ?? []).some((line) => !["KNOCKED_OFF", "CANCELLED"].includes(String(line.line_status || "").toUpperCase()) && Number(line.open_qty ?? 0) > 0);
  const continuityQuery = useQuery({
    queryKey: ["procurement", "po-continuity", id],
    enabled: Boolean(id) && continuityModalOpen,
    queryFn: () => getPoContinuity(id),
  });

  async function handleSaveContinuity(successorPoIds) {
    setContinuitySaving(true);
    setContinuityError("");
    try {
      await setPoContinuity(id, { successor_po_ids: successorPoIds });
      setContinuityModalOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["procurement", "po-continuity", id] });
    } catch (saveError) {
      setContinuityError(saveError instanceof Error ? saveError.message : "PROCUREMENT_PO_CONTINUITY_UPDATE_FAILED");
    } finally {
      setContinuitySaving(false);
    }
  }

  const csnQuery = useQuery({
    queryKey: ["procurement", "po-csns", { companyId, id }],
    enabled: Boolean(id && companyId),
    queryFn: () => listPoCsns(companyId, id),
  });
  const costCenterQuery = useCostCentersQuery(
    { company_id: companyId, active: true },
    { enabled: Boolean(companyId) }
  );
  const vendors = vendorQuery.vendors;
  const paymentTerms = paymentTermQuery.paymentTerms;
  const costCenters = useMemo(
    () => (Array.isArray(costCenterQuery.data?.data) ? costCenterQuery.data.data : []),
    [costCenterQuery.data?.data]
  );
  const csns = Array.isArray(csnQuery.data) ? csnQuery.data : [];
  const loading =
    poDetailQuery.isLoading ||
    vendorQuery.isLoading ||
    paymentTermQuery.isLoading ||
    csnQuery.isLoading ||
    costCenterQuery.isLoading;

  useErpScreenHotkeys({
    refresh: {
      disabled: loading,
      perform: () => void refreshDetailQueries(),
    },
  });

  const vendorMap = useMemo(
    () => new Map(vendors.map((entry) => [entry.id, entry])),
    [vendors]
  );
  const selectedVendor = useMemo(
    () => vendorMap.get(po?.vendor_id) ?? null,
    [po?.vendor_id, vendorMap]
  );
  const editVendor = useMemo(
    () => vendorMap.get(editForm.vendor_id) ?? null,
    [editForm.vendor_id, vendorMap]
  );
  const paymentTermOptions = useMemo(
    () =>
      paymentTerms.map((entry) => ({
        value: entry.id,
        label: `${entry.code || entry.name} | ${entry.name}`,
      })),
    [paymentTerms]
  );
  const costCenterOptions = useMemo(
    () =>
      costCenters.map((entry) => ({
        value: entry.id,
        label: `${entry.cost_center_code || entry.id} | ${entry.cost_center_name || entry.name || ""}`,
      })),
    [costCenters]
  );
  const paymentTermMap = useMemo(
    () => new Map(paymentTermOptions.map((entry) => [entry.value, entry.label])),
    [paymentTermOptions]
  );
  const costCenterMap = useMemo(
    () => new Map(costCenterOptions.map((entry) => [entry.value, entry.label])),
    [costCenterOptions]
  );
  // The PO's own vendor_type decides import vs domestic, not Vendor Master: a High Sea Sale
  // PO is IMPORT even when its vendor is DOMESTIC in the master, and stays IMPORT on edit.
  const tradeType = String(po?.import_trade_type || "").toUpperCase();
  const isVendorClearedPo = tradeType === "VENDOR_CLEARED";
  const isHssPo = tradeType === "HIGH_SEA_SALE" || isVendorClearedPo;
  const isImportPo = useMemo(
    () => String(po?.vendor_type || selectedVendor?.vendor_type || "").toUpperCase() === "IMPORT",
    [po?.vendor_type, selectedVendor]
  );
  const isImportEditPo = useMemo(
    () => isHssPo || String(editVendor?.vendor_type || editForm.vendor_type || "").toUpperCase() === "IMPORT",
    [editForm.vendor_type, editVendor, isHssPo]
  );
  const deliveryDateLabel = isImportPo ? "ETA to Port" : "Delivery Date";
  const editDeliveryDateLabel = isImportEditPo ? "ETA to Port" : "Delivery Date";

  // Detail/vendors/payment-terms don't depend on each other — fetch them in
  // parallel instead of three sequential round trips. CSNs and cost centers
  // need the PO's company_id (known only once detail resolves), so they
  // form a second parallel batch right after.
  useEffect(() => {
    if (!id) {
      setError("PROCUREMENT_PO_NOT_FOUND");
      return;
    }
    const nextError =
      poDetailQuery.error?.message ||
      vendorQuery.error?.message ||
      paymentTermQuery.error?.message ||
      csnQuery.error?.message ||
      costCenterQuery.error?.message ||
      "";
    setError(nextError);
  }, [
    costCenterQuery.error?.message,
    csnQuery.error?.message,
    id,
    paymentTermQuery.error?.message,
    poDetailQuery.error?.message,
    vendorQuery.error?.message,
  ]);

  useEffect(() => {
    if (!po) {
      return;
    }
    setAmendmentForm(buildAmendmentState(po?.lines, po));
  }, [po]);

  function addLotDraft() {
    setLotDrafts((current) => [...current, { key: `lot-draft-${Date.now()}-${current.length}`, qty: "", delivery_date: "" }]);
  }

  function updateLotDraft(key, patch) {
    setLotDrafts((current) => current.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)));
  }

  function removeLotDraft(key) {
    setLotDrafts((current) => current.filter((draft) => draft.key !== key));
  }

  async function handleSaveLots() {
    if (lotDrafts.length === 0) {
      setError("Add at least one lot first.");
      return;
    }
    if (lotDrafts.some((draft) => !(Number(draft.qty) > 0) || !draft.delivery_date)) {
      setError("Every new lot needs a quantity greater than zero and a delivery date.");
      return;
    }
    await runAction(async () => {
      await addPoLots(id, {
        lots: lotDrafts.map((draft) => ({ qty: Number(draft.qty), delivery_date: draft.delivery_date })),
      });
      setLotDrafts([]);
      await queryClient.invalidateQueries({ queryKey: ["procurement", "po-lot-orders"] });
    }, "Lot sent for approval. It counts only after the purchase order is approved.");
  }

  async function refreshDetailQueries() {
    await Promise.all([
      poDetailQuery.refetch(),
      vendorQuery.refetch(),
      paymentTermQuery.refetch(),
      csnQuery.refetch(),
      costCenterQuery.refetch(),
    ]);
  }

  async function runAction(action, successMessage) {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(successMessage);
      await refreshDetailQueries();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "PROCUREMENT_PO_ACTION_FAILED");
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirm() {
    await runAction(
      () => confirmPurchaseOrder(id, { approval_required: true }),
      "Purchase order moved for approval."
    );
  }

  async function handleCancelPo() {
    const isDraft = po?.status === "DRAFT";
    const reason = await openActionPrompt({
      eyebrow: "Purchase Order",
      title: isDraft ? "Remove this item from the order?" : "Cancel this PO?",
      label: isDraft ? "Removal reason" : "Cancellation reason",
      required: true,
    });
    if (!reason) return;
    await runAction(
      () => cancelPurchaseOrder(id, { reason }),
      isDraft ? "Item removed from the order." : "Purchase order cancelled."
    );
  }

  // A cancelled PO comes back under the same number and goes for approval like a new one; its cancelled
  // CSNs return when it is approved. The backend lists possible replacement POs as a soft warning.
  async function handleReinstatePo() {
    const reason = await openActionPrompt({
      eyebrow: "Purchase Order",
      title: "Reinstate this PO?",
      label: "Reinstate reason",
      message: "The PO returns under the same number and goes for approval like a new one.",
      required: true,
    });
    if (!reason) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await reinstatePurchaseOrder(id, { reason });
      const replacements = (result?.reinstate_warnings ?? []).map((row) => row.po_number).filter(Boolean);
      setNotice(
        replacements.length > 0
          ? `Reinstate sent for approval. Check first: ${replacements.join(", ")} (same vendor and item, made after the cancel) may already replace it.`
          : "Reinstate sent for approval."
      );
      await refreshDetailQueries();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "PROCUREMENT_PO_ACTION_FAILED");
    } finally {
      setSaving(false);
    }
  }

  // §3.7 "Bulk PO/STO — Effective Date + Cutoff mechanism" — a Bulk PO with
  // no later successor (same vendor+company+material) can't knock off
  // unbounded; the backend replies PROCUREMENT_BULK_CUTOFF_DATE_REQUIRED and
  // this prompts for a Cutoff Date, then retries once with it.
  async function promptForCutoffDate() {
    const cutoff = await openActionPrompt({
      eyebrow: "Purchase Order",
      title: "Cutoff Date required",
      label: "Cutoff Date (YYYY-MM-DD)",
      message: "No later Bulk PO exists yet for this vendor/company/material — a Cutoff Date bounds this PO's Effective Date window instead of leaving it open-ended.",
      required: true,
    });
    if (cutoff && !/^\d{4}-\d{2}-\d{2}$/.test(cutoff)) {
      setError("Cutoff Date must be in YYYY-MM-DD format.");
      return null;
    }
    return cutoff || null;
  }

  async function handleKnockOffPo() {
    const reason = await openActionPrompt({ eyebrow: "Purchase Order", title: "Knock off this PO?", label: "Knock-off reason", required: true });
    if (!reason) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await knockOffPO(id, { reason });
      setNotice("Purchase order knocked off.");
      await refreshDetailQueries();
    } catch (actionError) {
      if (actionError?.code === "PROCUREMENT_BULK_CUTOFF_DATE_REQUIRED") {
        setSaving(false);
        const cutoff = await promptForCutoffDate();
        if (!cutoff) return;
        await runAction(() => knockOffPO(id, { reason, cutoff_date: cutoff }), "Purchase order knocked off.");
        return;
      }
      setError(actionError instanceof Error ? actionError.message : "PROCUREMENT_PO_ACTION_FAILED");
    } finally {
      setSaving(false);
    }
  }

  async function handleKnockOffLine(lineId) {
    // Line knock-off only auto-cancels CSNs still at ORD (server-side,
    // deliberately -- an in-transit shipment shouldn't be silently
    // cancelled). Anything already TRN/GED for this line will be left
    // untouched by the knock-off, so surface that before the user commits.
    const inTransitCsns = csns.filter(
      (csn) => csn.po_line_id === lineId && ["TRN", "GED"].includes(String(csn.status || "").toUpperCase())
    );
    if (inTransitCsns.length > 0) {
      const csnList = inTransitCsns.map((csn) => `${csn.csn_number} (${csn.status})`).join(", ");
      const proceed = await openActionConfirm({
        eyebrow: "Purchase Order",
        title: "Material already in transit for this line",
        message: `${csnList} — already dispatched, this knock-off will NOT cancel or affect them. Only the remaining un-dispatched balance will be closed. Continue?`,
        confirmLabel: "Continue",
      });
      if (!proceed) return;
    }

    const reason = await openActionPrompt({ eyebrow: "Purchase Order", title: "Knock off this line?", label: "Knock-off reason", required: true });
    if (!reason) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await knockOffPOLine(id, lineId, { reason });
      setNotice("PO line knocked off.");
      await refreshDetailQueries();
    } catch (actionError) {
      if (actionError?.code === "PROCUREMENT_BULK_CUTOFF_DATE_REQUIRED") {
        setSaving(false);
        const cutoff = await promptForCutoffDate();
        if (!cutoff) return;
        await runAction(() => knockOffPOLine(id, lineId, { reason, cutoff_date: cutoff }), "PO line knocked off.");
        return;
      }
      setError(actionError instanceof Error ? actionError.message : "PROCUREMENT_PO_ACTION_FAILED");
    } finally {
      setSaving(false);
    }
  }

  async function handleSubmitAmendment() {
    const changedLines = amendmentForm.lines.filter(
      (line) => line.ordered_qty !== line.original_qty || line.unit_rate !== line.original_rate
    );
    const headerChanged =
      amendmentForm.delivery_date !== String(po?.expected_delivery_date ?? "") ||
      amendmentForm.payment_term_id !== String(po?.payment_term_id ?? po?.lines?.[0]?.payment_term_id ?? "") ||
      amendmentForm.delivery_type !== String(po?.delivery_type ?? "STANDARD") ||
      amendmentForm.freight_term !== String(po?.freight_term ?? po?.lines?.[0]?.freight_term ?? "FOR") ||
      amendmentForm.remarks.trim() !== "";

    if (!headerChanged && changedLines.length === 0) {
      setError("No amendment changes to submit.");
      return;
    }

    setSaving(true);
    setError("");
    setNotice("");
    try {
      if (headerChanged) {
        await amendPurchaseOrder(id, {
          po_line_id: po?.lines?.[0]?.id,
          delivery_date: amendmentForm.delivery_date || null,
          payment_term_id: amendmentForm.payment_term_id || null,
          delivery_type: amendmentForm.delivery_type || null,
          freight_term: amendmentForm.freight_term || null,
          remarks: amendmentForm.remarks.trim() || null,
        });
      }
      for (const line of changedLines) {
        await amendPurchaseOrder(id, {
          po_line_id: line.id,
          ordered_qty: Number(line.ordered_qty),
          unit_rate: Number(line.unit_rate),
          remarks: amendmentForm.remarks.trim() || null,
        });
      }
      setAmendmentOpen(false);
      setNotice("Purchase order amendment submitted.");
      await refreshDetailQueries();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "PROCUREMENT_PO_AMEND_FAILED");
    } finally {
      setSaving(false);
    }
  }

  function openEditModal() {
    const vendorType = isHssPo ? "IMPORT" : po?.vendor_type || vendorMap.get(po?.vendor_id)?.vendor_type || "";
    setEditForm(buildEditState(po, vendorType));
    setEditOpen(true);
    setError("");
    setNotice("");
  }

  function closeEditModal() {
    setEditOpen(false);
  }

  function updateEditField(key, value) {
    setEditForm((current) => ({ ...current, [key]: value }));
  }

  async function handleSubmitEdit() {
    if (!po?.company_id || !editForm.vendor_id) {
      setError("Company and vendor are required.");
      return;
    }
    if (!editForm.payment_term_id) {
      setError("Payment term is required.");
      return;
    }
    if (!editForm.cost_center_id) {
      setError("Cost center is required.");
      return;
    }
    if (!editForm.ordered_qty || !editForm.unit_rate) {
      setError("Qty and rate are required.");
      return;
    }
    if (isImportEditPo && !isVendorClearedPo && !editForm.incoterm.trim()) {
      setError("Incoterm is required for import purchase orders.");
      return;
    }
    if (editForm.has_rebate && (editForm.rebate_rate === "" || !editForm.rebate_rate_uom_basis)) {
      setError("Rebate rate and basis are required when rebate is enabled.");
      return;
    }

    setSaving(true);
    setError("");
    setNotice("");
    try {
      const resolvedVendorType = isHssPo
        ? "IMPORT"
        : String(editVendor?.vendor_type || editForm.vendor_type || "DOMESTIC").toUpperCase();
      await updatePurchaseOrder(id, {
        company_id: po.company_id,
        vendor_id: editForm.vendor_id,
        payment_term_id: editForm.payment_term_id,
        vendor_type: resolvedVendorType,
        delivery_type: editForm.delivery_type,
        freight_term: editForm.freight_term,
        incoterm: resolvedVendorType === "IMPORT" ? editForm.incoterm.trim() || null : null,
        gst_terms: editForm.gst_terms || null,
        has_rebate: editForm.has_rebate,
        rebate_remarks: editForm.has_rebate ? editForm.rebate_remarks.trim() || null : null,
        rebate_rate: editForm.has_rebate && editForm.rebate_rate !== "" ? Number(editForm.rebate_rate) : null,
        rebate_rate_uom_basis: editForm.has_rebate ? editForm.rebate_rate_uom_basis || null : null,
        cost_center_id: editForm.cost_center_id,
        expected_delivery_date: editForm.expected_delivery_date || null,
        remarks: editForm.remarks.trim() || null,
        lines: [
          {
            material_id: editForm.line_material_id,
            ordered_qty: Number(editForm.ordered_qty),
            unit_rate: Number(editForm.unit_rate),
            po_uom_code: editForm.po_uom_code.trim() || null,
            remarks: editForm.line_remarks.trim() || null,
            cost_center_id: editForm.cost_center_id,
          },
        ],
      });
      await refreshDetailQueries();
      setEditOpen(false);
      setNotice("Purchase order updated.");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "PROCUREMENT_PO_UPDATE_FAILED");
    } finally {
      setSaving(false);
    }
  }

  // §113.10-style bug: PO line grid showed Ordered vs Received (open_qty,
  // which only moves on GRN) but nothing about what's already dispatched --
  // a knock-off decision needs to know whether the balance is truly free or
  // already committed to a CSN that's TRN/GED (in transit / at the gate).
  // CSN rows are already fetched on this page (csnQuery, below) with
  // po_line_id + status, so this is a pure client-side join, no new call.
  const grnSummaryRows = useMemo(
    () =>
      Array.isArray(po?.lines)
        ? po.lines.map((line) => {
            const lineCsns = csns.filter((csn) => csn.po_line_id === line.id);
            const sumByStatuses = (statuses) =>
              lineCsns
                .filter((csn) => statuses.includes(String(csn.status || "").toUpperCase()))
                .reduce((sum, csn) => sum + Number(csn.po_qty ?? 0), 0);
            return {
              id: line.id,
              material_id: line.material_id,
              material_display: line.material_display,
              ordered_qty: Number(line.ordered_qty ?? 0),
              received_qty: Number((Number(line.ordered_qty ?? 0) - Number(line.open_qty ?? 0)).toFixed(6)),
              open_qty: Number(line.open_qty ?? 0),
              csn_not_dispatched_qty: sumByStatuses(["ORD"]),
              csn_in_transit_qty: sumByStatuses(["TRN", "GED"]),
            };
          })
        : [],
    [po?.lines, csns]
  );

  return (
    <>
    <ErpScreenScaffold
      eyebrow="Procurement"
      title="Purchase Order Detail"
      notices={[
        ...(error ? [{ key: "po-detail-error", tone: "error", message: error }] : []),
        ...(notice ? [{ key: "po-detail-notice", tone: "success", message: notice }] : []),
      ]}
      actions={[
        { key: "back", label: "Back", tone: "neutral", onClick: () => popScreen() },
        // PENDING_APPROVAL Edit is deliberately narrower than the DRAFT case:
        // it only appears for this PO's own configured approver
        // (can_edit_pending_approval, computed server-side by
        // getPOHandler/canActAsProcurementHead) -- otherwise every viewer who
        // can open this page (not just approvers) would see an Edit button
        // that 403s for them. Same fields, same modal, same submit path as
        // DRAFT edit; the backend (updatePOHandler) re-checks approver
        // authority independently regardless of this flag.
        ...(po?.status === "DRAFT" || (po?.status === "PENDING_APPROVAL" && po?.can_edit_pending_approval)
          ? [{ key: "edit", label: "Edit", tone: "neutral", onClick: openEditModal, disabled: saving }]
          : []),
        ...(po?.status === "DRAFT" ? [{ key: "confirm", label: saving ? "Confirming..." : "Confirm", tone: "primary", onClick: () => void handleConfirm(), disabled: saving }] : []),
        // Multi-item PO create is actually one purchase_order row per
        // material, bundled under one po_order_group -- but before this,
        // the only way to drop a single wrong item pre-confirm was to
        // confirm/reject the WHOLE group (all-or-nothing). cancelPOHandler
        // already scopes to one PO row and has no status gate of its own
        // (only blocks post-GRN), so this reuses it as-is at DRAFT;
        // syncOrderGroupStatus + confirmPOOrderGroupHandler's own
        // draft-only filter already handle a group with one item removed
        // correctly -- confirmed by reading both, no backend change needed.
        ...(po?.status === "DRAFT" ? [{ key: "remove", label: "Remove Item", tone: "danger", onClick: () => void handleCancelPo(), disabled: saving }] : []),
        // Approve/Reject/Approve-Amendment are deliberately NOT exposed here —
        // approval authority lives only on the dedicated "Pending PO
        // Approvals" page (PROC_PO_ORDER_APPROVALS, gated to the Procurement
        // Head/Buyer capability), per 87.12A batch-approval design. Anyone
        // who can open a PO's detail page should not also be able to
        // approve it from here, even if they happen to hold an approver role.
        ...(po?.status === "CANCELLED"
          ? [{ key: "reinstate", label: "Reinstate PO", tone: "primary", onClick: () => void handleReinstatePo(), disabled: saving }]
          : []),
        ...(po?.reinstate_pending === true
          ? [{ key: "withdraw-reinstate", label: "Withdraw Reinstate", tone: "danger", onClick: () => void handleCancelPo(), disabled: saving }]
          : []),
        ...(po?.status === "CONFIRMED"
          ? [
              { key: "amend", label: "Amend", tone: "neutral", onClick: () => setAmendmentOpen(true), disabled: saving },
              { key: "cancel", label: "Cancel PO", tone: "danger", onClick: () => void handleCancelPo(), disabled: saving },
              { key: "knockoff", label: "Knock-Off PO", tone: "neutral", onClick: () => void handleKnockOffPo(), disabled: saving },
            ]
          : []),
        // CRCP (Cross Company) — §3.7 Point 3.2.9: editable at any status
        // except CANCELLED/CLOSED, a lightweight action independent of the
        // amend flow above.
        ...(canEditCrcp
          ? [{ key: "crcp", label: po?.crcp_enabled ? "CRCP (On)" : "CRCP", tone: "neutral", onClick: () => setCrcpModalOpen(true) }]
          : []),
        // §3.7 "Bulk PO/STO — Effective Date + Cutoff mechanism" — BULK only,
        // editable at any status except CANCELLED/CLOSED (same guard as CRCP).
        ...(canEditCrcp && String(po?.delivery_type || "").toUpperCase() === "BULK"
          ? [{ key: "effective-date", label: po?.effective_start_date ? `Effective Date: ${po.effective_start_date}` : "Set Effective Date", tone: "neutral", onClick: () => setEffectiveDateModalOpen(true) }]
          : []),
        ...(canSetContinuity
          ? [{ key: "po-continuity", label: "PO Continuity", tone: "neutral", onClick: () => { setContinuityError(""); setContinuityModalOpen(true); } }]
          : []),
      ]}
    >
      {loading || !po ? (
        <div className="border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-sm text-slate-500">
          {loading ? "Loading purchase order detail..." : "Purchase order detail is unavailable."}
        </div>
      ) : (
        <div className="grid gap-4">
          <ErpSectionCard eyebrow="Header" title={`${po.po_number || "-"} | ${vendorMap.get(po.vendor_id)?.vendor_name || po.vendor_id || "-"}`}>
            <div className="grid gap-3 md:grid-cols-3 xl:grid-cols-6">
              <ErpFieldPreview label="Status" value={po.reinstate_pending === true ? `${po.status} (reinstate request)` : po.status} tone={getHeaderStatusTone(po.status)} />
              {po.reinstate_pending === true ? <ErpFieldPreview label="Reinstate Reason" value={po.reinstate_reason || "-"} /> : null}
              <ErpFieldPreview label="PO Date" value={po.po_date} />
              <ErpFieldPreview label="Company" value={po.company_name || po.company_id} />
              <ErpFieldPreview label="Delivery Type" value={po.delivery_type} />
              {po.order_in_lot ? <ErpFieldPreview label="Order in LOT" value="Yes" /> : null}
              <ErpFieldPreview label="GST Terms" value={po.gst_terms || "Not specified"} />
              <ErpFieldPreview label={deliveryDateLabel} value={po.expected_delivery_date || "—"} />
              {isImportPo && !isVendorClearedPo ? (
                <ErpFieldPreview label="Incoterm" value={po.incoterm || "—"} />
              ) : null}
              {isHssPo ? <ErpFieldPreview label="Import Trade Type" value={tradeType === "VENDOR_CLEARED" ? "Import – cleared by vendor" : "High Sea Sale (HSS)"} /> : null}
              {isHssPo ? (
                <ErpFieldPreview label="Mother Company" value={po.hss_mother_vendor_name || "None — PO vendor's own import lead time"} />
              ) : null}
              <ErpFieldPreview label="Freight Term" value={po.freight_term || "—"} />
              <ErpFieldPreview label="Remarks" value={po.remarks || "—"} />
            </div>
          </ErpSectionCard>

          {po.has_rebate ? (
            <ErpSectionCard eyebrow="Commercials" title="Rebate">
              <div className="grid gap-3 md:grid-cols-3">
                <ErpFieldPreview label="Rebate Rate" value={po.rebate_rate ?? "—"} />
                <ErpFieldPreview label="Basis" value={getRebateBasisLabel(po.rebate_rate_uom_basis)} />
                <ErpFieldPreview label="Rebate Remarks" value={po.rebate_remarks || "—"} />
              </div>
            </ErpSectionCard>
          ) : null}

          {/* Section 145 -- Lots sit above the lines grid: the grid reserves a tall empty area that pushed this below the fold. */}
          {po.order_in_lot ? (
            <ErpSectionCard
              eyebrow="Order in LOT"
              title={lotAmendMode ? "Lots — add the next lot" : "Lots"}
            >
              <div className="grid gap-3">
                {lotAmendMode && po.status !== "CONFIRMED" ? (
                  <div className="border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">
                    {po.status === "PENDING_APPROVAL"
                      ? "A lot is already waiting for approval on this purchase order. Approve or reject it before adding another."
                      : `This purchase order is ${po.status} and cannot take a new lot.`}
                  </div>
                ) : null}
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[820px] border-collapse text-sm">
                    <thead>
                      <tr className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                        <th className="border-b px-3 py-2 text-left">Lot No.</th>
                        <th className="border-b px-3 py-2 text-left">Material</th>
                        <th className="border-b px-3 py-2 text-left">UOM</th>
                        <th className="border-b px-3 py-2 text-right">Rate</th>
                        <th className="border-b px-3 py-2 text-right">Lot Qty</th>
                        <th className="border-b px-3 py-2 text-left">Delivery Date</th>
                        <th className="border-b px-3 py-2 text-left">Status</th>
                        <th className="border-b px-3 py-2 text-right">Received</th>
                        <th className="border-b px-3 py-2 text-right">Balance</th>
                        <th className="border-b px-3 py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {(po.lots ?? []).map((lot) => {
                        const line = (po.lines ?? []).find((entry) => entry.id === lot.po_line_id) ?? (po.lines ?? [])[0] ?? {};
                        const pending = String(lot.status || "").toUpperCase() === "PENDING";
                        return (
                          <tr key={lot.id} className={pending ? "bg-amber-50" : "bg-slate-50/60 text-slate-500"}>
                            <td className="border-b border-slate-100 px-3 py-2 font-mono">{lot.lot_number}</td>
                            <td className="border-b border-slate-100 px-3 py-2">{line.material_display || "—"}</td>
                            <td className="border-b border-slate-100 px-3 py-2">{line.po_uom_code || "—"}</td>
                            <td className="border-b border-slate-100 px-3 py-2 text-right font-mono">{line.unit_rate ?? "—"}</td>
                            <td className="border-b border-slate-100 px-3 py-2 text-right font-mono">{Number(lot.lot_qty ?? 0).toLocaleString(undefined, { maximumFractionDigits: 6 })}</td>
                            <td className="border-b border-slate-100 px-3 py-2">{lot.delivery_date || "—"}</td>
                            <td className="border-b border-slate-100 px-3 py-2">
                              <span className={`inline-flex rounded-full px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.08em] ${pending ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"}`}>
                                {pending ? "Awaiting approval" : "Active"}
                              </span>
                            </td>
                            <td className="border-b border-slate-100 px-3 py-2 text-right font-mono">{pending ? "—" : Number(lot.received_qty ?? 0).toLocaleString(undefined, { maximumFractionDigits: 6 })}</td>
                            <td className="border-b border-slate-100 px-3 py-2 text-right font-mono">{pending ? "—" : Number(lot.balance_qty ?? 0).toLocaleString(undefined, { maximumFractionDigits: 6 })}</td>
                            <td className="border-b border-slate-100 px-3 py-2" />
                          </tr>
                        );
                      })}
                      {lotAmendMode && po.status === "CONFIRMED" ? lotDrafts.map((draft) => {
                        const line = (po.lines ?? [])[0] ?? {};
                        return (
                          <tr key={draft.key} className="bg-sky-50">
                            <td className="border-b border-slate-100 px-3 py-2 font-mono text-slate-400">auto</td>
                            <td className="border-b border-slate-100 px-3 py-2 text-slate-500">{line.material_display || "—"}</td>
                            <td className="border-b border-slate-100 px-3 py-2 text-slate-500">{line.po_uom_code || "—"}</td>
                            <td className="border-b border-slate-100 px-3 py-2 text-right font-mono text-slate-500">{line.unit_rate ?? "—"}</td>
                            <td className="border-b border-slate-100 px-3 py-2 text-right">
                              <input
                                type="number"
                                min="0"
                                step="0.001"
                                value={draft.qty}
                                onChange={(event) => updateLotDraft(draft.key, { qty: event.target.value })}
                                className="h-8 w-28 border border-slate-300 bg-white px-2 text-right text-sm outline-none focus:border-sky-500"
                              />
                            </td>
                            <td className="border-b border-slate-100 px-3 py-2">
                              <input
                                type="date"
                                value={draft.delivery_date}
                                onChange={(event) => updateLotDraft(draft.key, { delivery_date: event.target.value })}
                                className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                              />
                            </td>
                            <td className="border-b border-slate-100 px-3 py-2 text-xs font-semibold text-sky-700">New</td>
                            <td className="border-b border-slate-100 px-3 py-2" />
                            <td className="border-b border-slate-100 px-3 py-2" />
                            <td className="border-b border-slate-100 px-3 py-2 text-right">
                              <button
                                type="button"
                                onClick={() => removeLotDraft(draft.key)}
                                className="border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700"
                              >
                                Remove
                              </button>
                            </td>
                          </tr>
                        );
                      }) : null}
                      {(po.lots ?? []).length === 0 && lotDrafts.length === 0 ? (
                        <tr>
                          <td colSpan={10} className="px-3 py-6 text-center text-sm text-slate-400">No lots yet.</td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
                {lotAmendMode && po.status === "CONFIRMED" ? (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={addLotDraft}
                      disabled={saving}
                      className="border border-slate-300 bg-white px-3 py-2 text-xs font-semibold uppercase tracking-[0.06em] text-slate-700"
                    >
                      + Add Lot
                    </button>
                    {lotDrafts.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => void handleSaveLots()}
                        disabled={saving}
                        className="border border-sky-700 bg-sky-600 px-3 py-2 text-xs font-semibold uppercase tracking-[0.06em] text-white disabled:opacity-60"
                      >
                        {saving ? "Saving..." : "Save & Send for Approval"}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </ErpSectionCard>
          ) : null}

          <ErpSectionCard eyebrow="Lines" title="PO lines">
            <ErpDenseGrid
              columns={[
                { key: "line_number", label: "Line", width: "70px" },
                {
                  key: "material_id",
                  label: "Material",
                  render: (row) => row.material_display || row.material_id || "—",
                },
                { key: "ordered_qty", label: "Qty", width: "90px" },
                { key: "po_uom_code", label: "UOM", width: "90px" },
                { key: "unit_rate", label: "Rate", width: "90px" },
                {
                  key: "cost_center_id",
                  label: "Cost Center",
                  render: (row) =>
                    row.cost_center_display ||
                    costCenterMap.get(row.cost_center_id) ||
                    row.cost_center_id ||
                    "—",
                },
                {
                  key: "payment_term_id",
                  label: "Payment Term",
                  render: (row) =>
                    row.payment_term_display ||
                    paymentTermMap.get(row.payment_term_id) ||
                    row.payment_term_id ||
                    "—",
                },
                {
                  key: "line_status",
                  label: "Status",
                  width: "140px",
                  render: (row) => (
                    <span className={`inline-flex rounded-full px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.08em] ${getLineStatusTone(row.line_status)}`}>
                      {row.line_status}
                    </span>
                  ),
                },
                {
                  key: "actions",
                  label: "Actions",
                  width: "120px",
                  render: (row) =>
                    po.status === "CONFIRMED" ? (
                      <button
                        type="button"
                        onClick={() => void handleKnockOffLine(row.id)}
                        className="border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700"
                      >
                        Knock-off
                      </button>
                    ) : "—",
                },
              ]}
              rows={po.lines ?? []}
              rowKey={(row) => row.id}
              emptyMessage="No PO lines found."
            />
          </ErpSectionCard>

          <ErpSectionCard eyebrow="CSNs" title="CSN links">
            <div className="grid gap-2">
              {csns.length === 0 ? (
                <div className="text-sm text-slate-500">No CSNs are linked to this purchase order yet.</div>
              ) : (
                csns.map((row) => (
                  <Link
                    key={row.id}
                    to={`/dashboard/procurement/csns/${encodeURIComponent(row.id)}`}
                    className="text-sm font-semibold text-sky-700 underline underline-offset-2"
                  >
                    {row.csn_number || row.id}
                  </Link>
                ))
              )}
            </div>
          </ErpSectionCard>

          <ErpSectionCard eyebrow="Approval Log" title="Approval history">
            <ErpDenseGrid
              columns={[
                { key: "action", label: "Action", width: "120px" },
                { key: "from_status", label: "From", width: "120px" },
                { key: "to_status", label: "To", width: "120px" },
                { key: "remarks", label: "Remarks" },
                { key: "actioned_at", label: "At", width: "180px" },
              ]}
              rows={po.approval_log ?? []}
              rowKey={(row) => row.id}
              emptyMessage="No approval log rows available."
            />
          </ErpSectionCard>

          <ErpSectionCard eyebrow="Amendment Log" title="Amendment history">
            <ErpDenseGrid
              columns={[
                { key: "amendment_number", label: "Amendment #", width: "120px" },
                { key: "field_changed", label: "Field", width: "160px" },
                { key: "old_value", label: "Old Value" },
                { key: "new_value", label: "New Value" },
                { key: "approval_status", label: "Approval", width: "120px" },
                { key: "amended_at", label: "At", width: "180px" },
              ]}
              rows={po.amendment_log ?? []}
              rowKey={(row) => row.id}
              emptyMessage="No amendment log rows available."
            />
          </ErpSectionCard>

          <ErpSectionCard eyebrow="Dispatch & Receipt Summary" title="Ordered vs dispatched vs received — before knocking off a balance, check it isn't already in transit">
            <ErpDenseGrid
              columns={[
                { key: "material_id", label: "Material", render: (row) => row.material_display || row.material_id || "—" },
                { key: "ordered_qty", label: "Ordered Qty", width: "110px", align: "right" },
                { key: "csn_not_dispatched_qty", label: "Not Yet Dispatched", width: "130px", align: "right" },
                { key: "csn_in_transit_qty", label: "In Transit / At Gate", width: "130px", align: "right" },
                { key: "received_qty", label: "Received (GRN)", width: "120px", align: "right" },
                { key: "open_qty", label: "Open Qty (Balance)", width: "130px", align: "right" },
              ]}
              rows={grnSummaryRows}
              rowKey={(row) => row.id}
              emptyMessage="No dispatch/receipt summary rows available."
            />
          </ErpSectionCard>

          <ErpSectionCard eyebrow="Audit" title="Audit">
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
              <ErpFieldPreview label="Created By" value={po.created_by_display || po.created_by || "—"} />
              <ErpFieldPreview label="Last Updated By" value={po.last_updated_by_display || "—"} />
              {po.cancelled_by_display ? (
                <ErpFieldPreview label="Cancelled By" value={po.cancelled_by_display} />
              ) : null}
              {po.knocked_off_by_display ? (
                <ErpFieldPreview label="Knocked Off By" value={po.knocked_off_by_display} />
              ) : null}
            </div>
          </ErpSectionCard>

          <DocumentFlowSection docType="PO" docId={po.id} />
        </div>
      )}

      {editOpen ? (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/30 p-4">
          <div className="w-full max-w-5xl border border-slate-300 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
              <h2 className="text-sm font-semibold text-slate-900">
                {po?.status === "PENDING_APPROVAL" ? "Edit Purchase Order (Pending Approval)" : "Edit Draft Purchase Order"}
              </h2>
              <button type="button" onClick={closeEditModal} className="border border-slate-300 px-2 py-1 text-xs font-semibold text-slate-700">
                Close
              </button>
            </div>
            <div className="grid gap-4 p-4">
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Vendor
                  <select
                    value={editForm.vendor_id}
                    onChange={(event) => {
                      const nextVendor = vendorMap.get(event.target.value);
                      const nextVendorType = isHssPo ? "IMPORT" : String(nextVendor?.vendor_type || "DOMESTIC").toUpperCase();
                      setEditForm((current) => ({
                        ...current,
                        vendor_id: event.target.value,
                        vendor_type: nextVendorType,
                        incoterm: nextVendorType === "IMPORT" ? current.incoterm : "",
                      }));
                    }}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    <option value="">Select vendor</option>
                    {vendors.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {`${entry.vendor_code || ""} ${entry.vendor_name || entry.id}`.trim()}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Delivery Type
                  <select
                    value={editForm.delivery_type}
                    onChange={(event) => updateEditField("delivery_type", event.target.value)}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    {["STANDARD", "BULK", "TANKER"].map((option) => (
                      <option key={option} value={option}>{option}</option>
                    ))}
                  </select>
                </label>
                {isImportEditPo && !isVendorClearedPo ? (
                  <label className="grid gap-1 text-xs font-semibold text-slate-700">
                    Incoterm
                    <input
                      value={editForm.incoterm}
                      onChange={(event) => updateEditField("incoterm", event.target.value.toUpperCase())}
                      className="h-8 border border-slate-300 bg-[#fffef7] px-2 text-sm outline-none focus:border-sky-500"
                    />
                  </label>
                ) : null}
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Payment Term
                  <select
                    value={editForm.payment_term_id}
                    onChange={(event) => updateEditField("payment_term_id", event.target.value)}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    <option value="">Select payment term</option>
                    {paymentTermOptions.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Freight Term
                  <select
                    value={editForm.freight_term}
                    onChange={(event) => updateEditField("freight_term", event.target.value)}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    <option value="FOR">FOR</option>
                    <option value="FREIGHT_SEPARATE">Freight Separate</option>
                    <option value="FREIGHT_AT_ACTUALS">Freight at Actuals</option>
                    <option value="EX_TRANSPORTER_GODOWN">Ex Transporter Godown</option>
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  GST Terms
                  <select
                    value={editForm.gst_terms}
                    onChange={(event) => updateEditField("gst_terms", event.target.value)}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    <option value="">Select GST terms</option>
                    <option value="INCLUSIVE">GST Inclusive</option>
                    <option value="EXCLUSIVE">GST Exclusive</option>
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Cost Center
                  <select
                    value={editForm.cost_center_id}
                    onChange={(event) => updateEditField("cost_center_id", event.target.value)}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    <option value="">Select cost center</option>
                    {costCenterOptions.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Material
                  <input
                    value={editForm.line_material_display}
                    readOnly
                    className="h-8 border border-slate-300 bg-slate-100 px-2 text-sm text-slate-500 outline-none"
                  />
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Qty
                  <input
                    type="number"
                    min="0"
                    step="0.0001"
                    value={editForm.ordered_qty}
                    onChange={(event) => updateEditField("ordered_qty", event.target.value)}
                    className="h-8 border border-slate-300 bg-[#fffef7] px-2 text-sm outline-none focus:border-sky-500"
                  />
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Rate
                  <input
                    type="number"
                    min="0"
                    step="0.0001"
                    value={editForm.unit_rate}
                    onChange={(event) => updateEditField("unit_rate", event.target.value)}
                    className="h-8 border border-slate-300 bg-[#fffef7] px-2 text-sm outline-none focus:border-sky-500"
                  />
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  UOM
                  <input
                    value={editForm.po_uom_code}
                    onChange={(event) => updateEditField("po_uom_code", event.target.value.toUpperCase())}
                    className="h-8 border border-slate-300 bg-[#fffef7] px-2 text-sm outline-none focus:border-sky-500"
                  />
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  {editDeliveryDateLabel}
                  <input
                    type="date"
                    value={editForm.expected_delivery_date}
                    onChange={(event) => updateEditField("expected_delivery_date", event.target.value)}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  />
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700 md:col-span-2 xl:col-span-3">
                  Remarks
                  <input
                    value={editForm.remarks}
                    onChange={(event) => updateEditField("remarks", event.target.value)}
                    className="h-8 border border-slate-300 bg-[#fffef7] px-2 text-sm outline-none focus:border-sky-500"
                  />
                </label>
              </div>

              <div className="grid gap-1 text-xs font-semibold text-slate-700">
                <span>Has Rebate</span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setEditForm((current) => ({
                        ...current,
                        has_rebate: true,
                        rebate_rate_uom_basis: current.rebate_rate_uom_basis || "BASE_UOM",
                      }))
                    }
                    className={`px-3 py-2 text-xs font-semibold ${
                      editForm.has_rebate
                        ? "border border-emerald-700 bg-emerald-100 text-emerald-900"
                        : "border border-slate-300 bg-white text-slate-700"
                    }`}
                  >
                    Yes
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEditForm((current) => ({
                        ...current,
                        has_rebate: false,
                        rebate_rate: "",
                        rebate_rate_uom_basis: "BASE_UOM",
                        rebate_remarks: "",
                      }))
                    }
                    className={`px-3 py-2 text-xs font-semibold ${
                      !editForm.has_rebate
                        ? "border border-slate-700 bg-slate-200 text-slate-950"
                        : "border border-slate-300 bg-white text-slate-700"
                    }`}
                  >
                    No
                  </button>
                </div>
              </div>

              {editForm.has_rebate ? (
                <div className="grid gap-3 md:grid-cols-3">
                  <label className="grid gap-1 text-xs font-semibold text-slate-700">
                    Rebate Rate
                    <input
                      type="number"
                      min="0"
                      step="0.0001"
                      value={editForm.rebate_rate}
                      onChange={(event) => updateEditField("rebate_rate", event.target.value)}
                      className="h-8 border border-slate-300 bg-[#fffef7] px-2 text-sm outline-none focus:border-sky-500"
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-slate-700">
                    Basis
                    <select
                      value={editForm.rebate_rate_uom_basis}
                      onChange={(event) => updateEditField("rebate_rate_uom_basis", event.target.value)}
                      className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                    >
                      <option value="BASE_UOM">Base UOM</option>
                      <option value="PO_UOM">PO UOM</option>
                    </select>
                  </label>
                  <label className="grid gap-1 text-xs font-semibold text-slate-700 md:col-span-3">
                    Rebate Remarks
                    <input
                      value={editForm.rebate_remarks}
                      onChange={(event) => updateEditField("rebate_remarks", event.target.value)}
                      className="h-8 border border-slate-300 bg-[#fffef7] px-2 text-sm outline-none focus:border-sky-500"
                    />
                  </label>
                </div>
              ) : null}

              <div className="flex justify-end gap-2">
                <button type="button" onClick={closeEditModal} className="border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700">
                  Cancel
                </button>
                <button type="button" disabled={saving} onClick={() => void handleSubmitEdit()} className="border border-sky-700 bg-sky-100 px-3 py-2 text-sm font-semibold text-sky-950 disabled:cursor-not-allowed disabled:opacity-50">
                  {saving ? "Saving..." : "Save Changes"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {amendmentOpen ? (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/30 p-4">
          <div className="w-full max-w-5xl border border-slate-300 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
              <h2 className="text-sm font-semibold text-slate-900">Amend Purchase Order</h2>
              <button type="button" onClick={() => setAmendmentOpen(false)} className="border border-slate-300 px-2 py-1 text-xs font-semibold text-slate-700">
                Close
              </button>
            </div>
            <div className="grid gap-4 p-4">
              <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                Requires Procurement Head approval.
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  {deliveryDateLabel}
                  <input
                    type="date"
                    value={amendmentForm.delivery_date}
                    onChange={(event) => setAmendmentForm((current) => ({ ...current, delivery_date: event.target.value }))}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  />
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Payment Term
                  <select
                    value={amendmentForm.payment_term_id}
                    onChange={(event) => setAmendmentForm((current) => ({ ...current, payment_term_id: event.target.value }))}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    <option value="">Select payment term</option>
                    {paymentTermOptions.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Delivery Type
                  <select
                    value={amendmentForm.delivery_type}
                    onChange={(event) => setAmendmentForm((current) => ({ ...current, delivery_type: event.target.value }))}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    {["STANDARD", "BULK", "TANKER"].map((option) => (
                      <option key={option} value={option}>{option}</option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Freight Term
                  <select
                    value={amendmentForm.freight_term}
                    onChange={(event) => setAmendmentForm((current) => ({ ...current, freight_term: event.target.value }))}
                    className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                  >
                    <option value="FOR">FOR</option>
                    <option value="FREIGHT_SEPARATE">Freight Separate</option>
                    <option value="FREIGHT_AT_ACTUALS">Freight at Actuals</option>
                    <option value="EX_TRANSPORTER_GODOWN">Ex Transporter Godown</option>
                  </select>
                </label>
                <label className="grid gap-1 text-xs font-semibold text-slate-700">
                  Remarks
                  <input
                    value={amendmentForm.remarks}
                    onChange={(event) => setAmendmentForm((current) => ({ ...current, remarks: event.target.value }))}
                    className="h-8 border border-slate-300 bg-[#fffef7] px-2 text-sm outline-none focus:border-sky-500"
                  />
                </label>
              </div>
              <div className="grid gap-3">
                {amendmentForm.lines.map((line, index) => (
                  <div key={line.id} className="grid gap-3 border border-slate-200 bg-slate-50 p-3 md:grid-cols-3">
                    <div className="text-xs font-semibold uppercase tracking-[0.08em] text-slate-500">
                      Line {index + 1} | {line.material_id}
                    </div>
                    <label className="grid gap-1 text-xs font-semibold text-slate-700">
                      Qty
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={line.ordered_qty}
                        onChange={(event) =>
                          setAmendmentForm((current) => ({
                            ...current,
                            lines: current.lines.map((entry) =>
                              entry.id === line.id ? { ...entry, ordered_qty: event.target.value } : entry
                            ),
                          }))
                        }
                        className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                      />
                    </label>
                    <label className="grid gap-1 text-xs font-semibold text-slate-700">
                      Rate
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={line.unit_rate}
                        onChange={(event) =>
                          setAmendmentForm((current) => ({
                            ...current,
                            lines: current.lines.map((entry) =>
                              entry.id === line.id ? { ...entry, unit_rate: event.target.value } : entry
                            ),
                          }))
                        }
                        className="h-8 border border-slate-300 bg-white px-2 text-sm outline-none focus:border-sky-500"
                      />
                    </label>
                  </div>
                ))}
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setAmendmentOpen(false)} className="border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700">
                  Cancel
                </button>
                <button type="button" disabled={saving} onClick={() => void handleSubmitAmendment()} className="border border-sky-700 bg-sky-100 px-3 py-2 text-sm font-semibold text-sky-950 disabled:cursor-not-allowed disabled:opacity-50">
                  {saving ? "Submitting..." : "Submit Amendment"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </ErpScreenScaffold>

      {crcpModalOpen ? (
        <CrcpEditModal
          visible={crcpModalOpen}
          onClose={() => setCrcpModalOpen(false)}
          ownCompanyId={po?.company_id}
          companies={crcpCompanies}
          initialEnabled={po?.crcp_enabled}
          initialCompanyIds={po?.crcp_company_ids}
          saving={crcpSaving}
          error={crcpError}
          onSave={handleSaveCrcp}
        />
      ) : null}
      {effectiveDateModalOpen ? (
        <EffectiveDateEditModal
          visible={effectiveDateModalOpen}
          onClose={() => setEffectiveDateModalOpen(false)}
          initialValue={po?.effective_start_date}
          saving={effectiveDateSaving}
          error={effectiveDateError}
          onSave={handleSaveEffectiveDate}
        />
      ) : null}
      {continuityModalOpen && !continuityQuery.isLoading ? (
        <PoContinuityModal
          key={continuityQuery.dataUpdatedAt}
          visible={continuityModalOpen}
          onClose={() => setContinuityModalOpen(false)}
          candidates={continuityQuery.data?.candidates ?? []}
          loading={false}
          loadError={continuityQuery.error ? continuityQuery.error.message || "PROCUREMENT_PO_CONTINUITY_LOOKUP_FAILED" : ""}
          saving={continuitySaving}
          error={continuityError}
          onSave={handleSaveContinuity}
        />
      ) : null}
    </>
  );
}
