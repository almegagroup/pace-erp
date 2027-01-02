import { resolveErrorMessage } from "../../../utils/errorMessages.js";

/*
 * File-ID: 27.FE-API
 * File-Path: frontend/src/pages/dashboard/production/prodApi.js
 * Gate: 27
 * Domain: PRODUCTION
 * Purpose: All /api/production/* API calls for Gate-27 production domain.
 */

async function readJsonSafe(res) {
  try { return await res.clone().json(); } catch { return null; }
}

async function fetchProd(method, path, body, params) {
  const q = new URLSearchParams();
  Object.entries(params ?? {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  });
  const url = `${import.meta.env.VITE_API_BASE}${path}${q.toString() ? `?${q}` : ""}`;
  const res = await fetch(url, {
    method,
    credentials: "include",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await readJsonSafe(res);
  if (!res.ok || !json?.ok) {
    const code = json?.code ?? "PROD_REQUEST_FAILED";
    const error = new Error(resolveErrorMessage(code, json?.message, res.status));
    error.code = code;
    error.status = res.status;
    error.backendMessage = json?.message ?? null;
    throw error;
  }
  const payload = json.data;
  if (payload && typeof payload === "object" && "data" in payload) {
    if ("pagination" in payload) return payload;
    return payload.data;
  }
  return payload;
}

// ── Pack Codes ────────────────────────────────────────────────────────────────
export const listPackCodes = (p) => fetchProd("GET", "/api/production/pack-codes", undefined, p);
export const createPackCode = (body) => fetchProd("POST", "/api/production/pack-codes", body);
export const updatePackCode = (id, body) => fetchProd("PATCH", `/api/production/pack-codes/${id}`, body);
export const togglePackCode = (body) => fetchProd("POST", "/api/production/pack-codes/toggle", body);
export const listApprovedProdshades = (p) => fetchProd("GET", "/api/production/prodshades", undefined, p);

// ── Pack Configs ──────────────────────────────────────────────────────────────
export const listPackConfigs = (p) => fetchProd("GET", "/api/production/pack-configs", undefined, p);
export const upsertPackConfig = (body) => fetchProd("POST", "/api/production/pack-configs", body);
export const deletePackConfig = (id) => fetchProd("DELETE", `/api/production/pack-configs/${id}`);

// ── Batch Number Series ───────────────────────────────────────────────────────
export const listBatchSeries = (p) => fetchProd("GET", "/api/production/batch-series", undefined, p);
export const createBatchSeries = (body) => fetchProd("POST", "/api/production/batch-series", body);
export const updateBatchSeries = (id, body) => fetchProd("PATCH", `/api/production/batch-series/${id}`, body);

// Vendor Code (§140) -- SA global master
export const listVendorCodes = (p) => fetchProd("GET", "/api/production/vendor-codes", undefined, p);
export const createVendorCode = (body) => fetchProd("POST", "/api/production/vendor-codes", body);
export const updateVendorCode = (id, body) => fetchProd("PATCH", `/api/production/vendor-codes/${id}`, body);
// Vendor Code (§140) -- ACL Accounts "Company Vendor Code" (AC11)
export const getCompanyVendorCodeWorkspace = (p) => fetchProd("GET", "/api/production/company-vendor-codes", undefined, p);
export const mapCompanyVendorCode = (body) => fetchProd("POST", "/api/production/company-vendor-codes/map", body);
export const setCompanyVendorCodePrimary = (body) => fetchProd("POST", "/api/production/company-vendor-codes/primary", body);
export const unmapCompanyVendorCode = (body) => fetchProd("POST", "/api/production/company-vendor-codes/unmap", body);
export const createVendorCodeOverride = (body) => fetchProd("POST", "/api/production/company-vendor-codes/override", body);
// §141 — SO01 read-only cross-module (same PROC_SO_CREATE exposure pattern as AC06 approved-months below).
export const listCompanyVendorCodesForSalesOrder = (p) => fetchProd("GET", "/api/production/company-vendor-codes/for-so", undefined, p);
export const deleteVendorCodeOverride = (body) => fetchProd("POST", "/api/production/company-vendor-codes/override/delete", body);
export const listBatchNumbers = (p) => fetchProd("GET", "/api/production/batch-numbers", undefined, p);
export const releaseBatchNumber = (id, body) => fetchProd("POST", `/api/production/batch-numbers/${id}/release`, body);
// MTS Page 3 "Batch Range" live duplicate-check (2026-09-17)
export const checkMtsBatchRange = (p) => fetchProd("GET", "/api/production/mts-batch-range-check", undefined, p);

// ── Shifts (MTS Page 3 field, inline-create-as-you-go) ────────────────────────
export const listShifts = (p) => fetchProd("GET", "/api/production/shifts", undefined, p);
export const createShift = (body) => fetchProd("POST", "/api/production/shifts", body);

// ── Segment Location Config ───────────────────────────────────────────────────
export const listSegmentLocations = (p) => fetchProd("GET", "/api/production/segment-locations", undefined, p);
export const upsertSegmentLocation = (body) => fetchProd("POST", "/api/production/segment-locations", body);

// ── Conversion Cost Config (Accounts ACL — §104.8) ────────────────────────────
export const listConversionRates = (p) => fetchProd("GET", "/api/production/conversion-rates", undefined, p);
export const createConversionRate = (body) => fetchProd("POST", "/api/production/conversion-rates", body);
export const updateConversionRate = (id, body) => fetchProd("PATCH", `/api/production/conversion-rates/${id}`, body);
export const listConversionRateProdshades = (p) => fetchProd("GET", "/api/production/conversion-rate-prodshades", undefined, p);
// §104.8 — stroke-derived opening-rate suggestion, consumed by IN05 Opening Stock
export const getDerivedOpeningRate = (p) => fetchProd("GET", "/api/production/derived-opening-rate", undefined, p);
// AC05 MTS SKU Costing (§142). Manual rate fields are authoritative; the list
// endpoint's `verification` object is display-only and has no write API.
export const listAc05MtsSkuRates = (p) => fetchProd("GET", "/api/production/ac05-mts-sku-rates", undefined, p);
export const listAc05MtsSkuVendorCodes = (p) => fetchProd("GET", "/api/production/ac05-mts-sku-rates/vendor-codes", undefined, p);
export const listAc05MtsSkuEligibleSkus = (p) => fetchProd("GET", "/api/production/ac05-mts-sku-rates/eligible-skus", undefined, p);
export const createAc05MtsSkuRate = (body) => fetchProd("POST", "/api/production/ac05-mts-sku-rates", body);
export const updateAc05MtsSkuPendingRate = (id, body) => fetchProd("POST", `/api/production/ac05-mts-sku-rates/${id}/rate`, body);
export const deleteAc05MtsSkuPendingRate = (id, body) => fetchProd("POST", `/api/production/ac05-mts-sku-rates/${id}/delete`, body);
export const pendingAc05MtsSkuRateCount = (p) => fetchProd("GET", "/api/production/ac05-mts-sku-rates/pending-count", undefined, p);
export const resolveAc05MtsSkuRateForSo = (p) => fetchProd("GET", "/api/production/ac05-mts-sku-rates/resolve", undefined, p);
// ── AC06 Monthly Costing Rate Workspace (PO11-parity, Dispatch rate source) ───
export const getAc06Workspace = (p) => fetchProd("GET", "/api/production/ac06/workspace", undefined, p);
export const createAc06SlocGroup = (body) => fetchProd("POST", "/api/production/ac06/sloc-groups", body);
export const updateAc06SlocGroup = (id, body) => fetchProd("PATCH", `/api/production/ac06/sloc-groups/${id}`, body);
export const deleteAc06SlocGroup = (id, body) => fetchProd("DELETE", `/api/production/ac06/sloc-groups/${id}`, body);
export const createAc06CostingGroup = (body) => fetchProd("POST", "/api/production/ac06/costing-groups", body);
export const updateAc06CostingGroup = (id, body) => fetchProd("PATCH", `/api/production/ac06/costing-groups/${id}`, body);
export const deleteAc06CostingGroup = (id, body) => fetchProd("DELETE", `/api/production/ac06/costing-groups/${id}`, body);
export const assignAc06CostingGroup = (body) => fetchProd("POST", "/api/production/ac06/costing-groups/assign", body);
export const unassignAc06CostingGroup = (body) => fetchProd("POST", "/api/production/ac06/costing-groups/unassign", body);
export const setAc06MaterialInclusion = (body) => fetchProd("POST", "/api/production/ac06/material-inclusion", body);
export const setAc06FgTypeScope = (body) => fetchProd("POST", "/api/production/ac06/fg-type-scope", body);
export const saveAc06Rates = (body) => fetchProd("POST", "/api/production/ac06/rates", body);
export const insertAc06RateSplit = (body) => fetchProd("POST", "/api/production/ac06/rates/split", body);
export const deleteAc06RateSplit = (body) => fetchProd("POST", "/api/production/ac06/rates/split/delete", body);
export const verifyAc06Rates = (body) => fetchProd("POST", "/api/production/ac06/verify", body);
export const closeAc06Month = (body) => fetchProd("POST", "/api/production/ac06/close", body);
// §147 Reopen Month -- own routes so Director (REOPEN grant, no CLOSE/RATE grant) can reopen, edit, re-close.
export const reopenAc06Month = (body) => fetchProd("POST", "/api/production/ac06/reopen", body);
export const saveAc06ReopenedRates = (body) => fetchProd("POST", "/api/production/ac06/reopen/rates", body);
export const closeAc06ReopenedMonth = (body) => fetchProd("POST", "/api/production/ac06/reopen/close", body);
export const getAc06Report = (p) => fetchProd("GET", "/api/production/ac06/report", undefined, p);
export const getAc06History = (p) => fetchProd("GET", "/api/production/ac06/history", undefined, p);
// SO01 §133.8-E "Costing Rate Month" dropdown source — months where every AC06 item is verified.
export const listAc06ApprovedMonths = (p) => fetchProd("GET", "/api/production/ac06/approved-months", undefined, p);

// ── Opening Genealogy (§104.9) — PR22 Old Process PO / PR23 Old Packing PO ────
export const createOldProcessPo = (body) => fetchProd("POST", "/api/production/old-process-po", body);
export const listOldProcessPoBatches = (p) => fetchProd("GET", "/api/production/old-process-po/batches", undefined, p);
export const createOldPackingPo = (body) => fetchProd("POST", "/api/production/old-packing-po", body);
export const listOldPackingPoBatches = (p) => fetchProd("GET", "/api/production/old-packing-po/batches", undefined, p);

// ── PR24 Order Information System (§122) ──────────────────────────────────────
export const getOrderInformationReport = (p) => fetchProd("GET", "/api/production/order-information-system", undefined, p);
export const getBatchCountsReport = (p) => fetchProd("GET", "/api/production/order-information-system/batch-counts", undefined, p);
// PR24's own Stroke filter list (id + stroke_number), gated on PR24's own resource -- not Stroke Master's.
export const listOisStrokeOptions = (p) => fetchProd("GET", "/api/production/order-information-system/stroke-options", undefined, p);
export const getMtsProductionRegister = (p) => fetchProd("GET", "/api/production/order-information-system/mts-register", undefined, p);
export const getMtsHoldTrail = (p) => fetchProd("GET", "/api/production/mts-hold-trail", undefined, p);
export const getMtsFormulationReport = (p) => fetchProd("GET", "/api/production/mts-formulation-report", undefined, p);
export const getMtsProductionRegisterPendingCount = (p) => fetchProd("GET", "/api/production/order-information-system/mts-register/pending-count", undefined, p);

// ── PR14 Batch Variance Report (§123) ──────────────────────────────────────────
export const searchBatchVarianceReport = (p) => fetchProd("GET", "/api/production/batch-variance-report", undefined, p);
export const getBatchVarianceDetail = (id) => fetchProd("GET", `/api/production/batch-variance-report/${id}`);

// ── PR25 RM/PM Sale Report + PR26 Excess Consumption Report ────────────────────
export const listRmPmSaleReport = (p) => fetchProd("GET", "/api/production/rm-pm-sale-report", undefined, p);
export const listExcessConsumptionReport = (p) => fetchProd("GET", "/api/production/excess-consumption-report", undefined, p);

// ── Stroke Masters ────────────────────────────────────────────────────────────
export const listStrokeMasters = (p) => fetchProd("GET", "/api/production/stroke-masters", undefined, p);
export const getStrokeMaster = (id) => fetchProd("GET", `/api/production/stroke-masters/${id}`);
export const getProcessPoExclusion = (companyId) => fetchProd("GET", "/api/production/process-po-exclusion", undefined, { company_id: companyId });
export const saveProcessPoExclusion = (body) => fetchProd("POST", "/api/production/process-po-exclusion", body);
export const createStrokeMaster = (body) => fetchProd("POST", "/api/production/stroke-masters", body);
export const shareStrokeMaster = (body) => fetchProd("POST", "/api/production/stroke-shares", body);
export const listMtsCurrentStroke = (companyId) => fetchProd("GET", "/api/production/mts-current-stroke", undefined, { company_id: companyId });
export const setMtsCurrentStroke = (body) => fetchProd("POST", "/api/production/mts-current-stroke", body);
export const updateStrokeMaster = (id, body) => fetchProd("PATCH", `/api/production/stroke-masters/${id}`, body);
export const approveStrokeMaster = (id) => fetchProd("POST", `/api/production/stroke-masters/${id}/approve`);
export const revertStrokeMaster = (id) => fetchProd("POST", `/api/production/stroke-masters/${id}/revert`);
export const rejectStrokeMaster = (id) => fetchProd("POST", `/api/production/stroke-masters/${id}/reject`);
export const deactivateStrokeMaster = (id) => fetchProd("POST", `/api/production/stroke-masters/${id}/deactivate`);
export const reactivateStrokeMaster = (id) => fetchProd("POST", `/api/production/stroke-masters/${id}/reactivate`);

// ── Plan Feed (FO) ────────────────────────────────────────────────────────────
export const listPlanFeed = (p) => fetchProd("GET", "/api/production/plan-feed", undefined, p);
export const getPlanFeed = (id) => fetchProd("GET", `/api/production/plan-feed/${id}`);
export const createPlanFeed = (body) => fetchProd("POST", "/api/production/plan-feed", body);
export const addPlanFeedItem = (foId, body) => fetchProd("POST", `/api/production/plan-feed/${foId}/items`, body);
export const updatePlanFeedItem = (foId, itemId, body) => fetchProd("PATCH", `/api/production/plan-feed/${foId}/items/${itemId}`, body);
export const deletePlanFeedItem = (foId, itemId) => fetchProd("DELETE", `/api/production/plan-feed/${foId}/items/${itemId}`);
export const addMtestPlanFeedItem = (foId, body) => fetchProd("POST", `/api/production/plan-feed/${foId}/items-mtest`, body);
export const updateMtestPlanFeedItem = (foId, itemId, body) => fetchProd("PATCH", `/api/production/plan-feed/${foId}/items-mtest/${itemId}`, body);
export const deleteMtestPlanFeedItem = (foId, itemId) => fetchProd("DELETE", `/api/production/plan-feed/${foId}/items-mtest/${itemId}`);
export const updatePlanFeed = (id, body) => fetchProd("PATCH", `/api/production/plan-feed/${id}`, body);
export const updateMtestPlanFeed = (id, body) => fetchProd("PATCH", `/api/production/plan-feed/${id}/edit-mtest`, body);
export const cancelPlanFeed = (id) => fetchProd("POST", `/api/production/plan-feed/${id}/cancel`);
export const reactivatePlanFeed = (id) => fetchProd("POST", `/api/production/plan-feed/${id}/reactivate`);
export const getPlanFeedSummary = (p) => fetchProd("GET", "/api/production/plan-feed/summary", undefined, p);
export const listFoAllocations = (foId) => fetchProd("GET", `/api/production/plan-feed/${foId}/allocations`);
export const upsertFoAllocation = (foId, body) => fetchProd("POST", `/api/production/plan-feed/${foId}/allocations`, body);
export const upsertMtestFoAllocation = (foId, body) => fetchProd("POST", `/api/production/plan-feed/${foId}/allocations-mtest`, body);
export const getUnmappedStock = (p) => fetchProd("GET", "/api/production/plan-feed/unmapped-stock", undefined, p);
export const checkOrderedStroke = (p) => fetchProd("GET", "/api/production/plan-feed/check-stroke", undefined, p);
export const listStrokeOptions = (p) => fetchProd("GET", "/api/production/plan-feed/stroke-options", undefined, p);
export const findPlanFeedByNumber = (p) => fetchProd("GET", "/api/production/plan-feed/find", undefined, p);
export const listMtestSkus = (p) => fetchProd("GET", "/api/production/plan-feed/mtest-skus", undefined, p);
// Same 5 MTEST sample SKUs, same handler, reached via the Packing PO Create-scoped
// route (PROD_PO_CREATE ACL, not PROD_PLAN_FEED) — see route-acl-registry.ts comment.
export const listMtestSkusForPacking = (p) => fetchProd("GET", "/api/production/mtest-skus", undefined, p);
export const getMtestPlanFeedCapability = (companyId) => fetchProd("GET", "/api/production/plan-feed/mtest-capability", undefined, { company_id: companyId });
export const listPlanFeedPrioritize = (p) => fetchProd("GET", "/api/production/plan-feed/prioritize", undefined, p);
export const savePlanFeedPriority = (body) => fetchProd("POST", "/api/production/plan-feed/prioritize", body);
export const getPlanFeedCategoryReport = (p) => fetchProd("GET", "/api/production/plan-feed/category-report", undefined, p);

// ── Process Orders ────────────────────────────────────────────────────────────
export const listProcessOrders = (p) => fetchProd("GET", "/api/production/process-orders", undefined, p);
export const availabilityPreviewProcessOrder = (params = {}) => fetchProd(
  "GET",
  "/api/production/process-orders/availability-preview",
  undefined,
  {
    ...params,
    overrides: Array.isArray(params.overrides) ? JSON.stringify(params.overrides) : params.overrides,
    // §144: [{ material_id, storage_location_id, qty }] — "what is available for these (item, location) pairs?"
    needs: Array.isArray(params.needs) ? JSON.stringify(params.needs) : params.needs,
  },
);
export const getProcessOrder =(id) => fetchProd("GET", `/api/production/process-orders/${id}`);
// §131.2 (2026-08-26): { standard, mtest } — which po_type family this user can
// actually create at this company, so PR09 can disable options it can't use.
export const getProcessOrderCreateCapability = (companyId) => fetchProd(
  "GET", "/api/production/process-orders/create-capability", undefined, { company_id: companyId },
);
// §131.2 (2026-08-26): MTEST is QA-exclusive, gated by its OWN resource code at the
// route level (route-acl-registry.ts can't see the request body, so it needs a
// distinct URL) — createProcessOrder branches on body.po_type itself since that's
// always present; startBatch/finalizeProcessOrder take an explicit poType param
// instead, since at that point all the caller has is the existing order/po object.
export const createProcessOrder = (body) => fetchProd(
  "POST",
  body?.po_type === "MTEST" ? "/api/production/process-orders/mtest" : "/api/production/process-orders",
  body,
);
export const updateProcessOrderLines = (id, body) => fetchProd("PATCH", `/api/production/process-orders/${id}/lines`, body);
export const editProcessOrder = (id, body) => fetchProd("PATCH", `/api/production/process-orders/${id}/edit`, body);
export const qaApproveProcessOrder = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/qa-approve`, body);
export const qaRejectProcessOrder = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/qa-reject`, body);
// §136 (2026-09-04) -- Urgent-only gate between QA_APPROVED and Start Batch.
export const managerApproveProcessOrder = (id) => fetchProd("POST", `/api/production/process-orders/${id}/manager-approve`);
// §136 follow-up (2026-09-08) -- Manager Reject, symmetric to Manager Approve.
export const managerRejectProcessOrder = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/manager-reject`, body);
export const startBatch = (id, body, poType) => fetchProd(
  "POST",
  `/api/production/process-orders/${id}/${poType === "MTEST" ? "start-batch-mtest" : "start-batch"}`,
  body ?? {},
);
export const finalizeProcessOrder = (id, body, poType) => fetchProd(
  "POST",
  `/api/production/process-orders/${id}/${poType === "MTEST" ? "finalize-mtest" : "finalize"}`,
  body,
);
export const verifyProcessOrder = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/verify`, body);
export const correctProcessOrder = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/correct`, body);
export const reverseProcessOrder = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/reverse`, body);
// §138.12/§138.15 (2026-09-18) -- MTS Page 4 RM auto-derive material plan.
export const getMtsMaterialPlan = (id) => fetchProd("GET", `/api/production/process-orders/${id}/mts-material-plan`);
export const saveMtsMaterialPlan = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/mts-material-plan`, body);
// §138.16 (2026-09-18) -- MTS Page 5 batch->pack-size packing plan.
export const getMtsPackingPlan = (id) => fetchProd("GET", `/api/production/process-orders/${id}/mts-packing-plan`);
export const saveMtsPackingPlan = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/mts-packing-plan`, body);
export const getMtsPackingCombine = (id, storageOverrides = null) => {
  const query = storageOverrides && Object.keys(storageOverrides).length > 0
    ? `?storage_overrides=${encodeURIComponent(JSON.stringify(storageOverrides))}`
    : "";
  return fetchProd("GET", `/api/production/process-orders/${id}/mts-packing-combine${query}`);
};
export const saveMtsPackingCombine = (id, body) => fetchProd("POST", `/api/production/process-orders/${id}/mts-packing-combine`, body);
// MTS Pages 1-6 creation session: preview calls are deliberately stateless;
// only commit creates Process/Packing POs, reservations and batch claims.
export const previewMtsCreationMaterialPlan = (body) => fetchProd("POST", "/api/production/mts-creation/material-plan", body);
export const previewMtsCreationPackingPlan = (body) => fetchProd("POST", "/api/production/mts-creation/packing-plan", body);
export const previewMtsCreationPackingCombine = (body) => fetchProd("POST", "/api/production/mts-creation/packing-combine", body);
export const commitMtsCreation = (body) => fetchProd("POST", "/api/production/mts-creation/commit", body);

// —— SFG QA Result Recording ————————————————————————————————————————————————————————
export const listSfgQaDocuments = (p) => fetchProd("GET", "/api/production/sfg-qa-documents", undefined, p);
export const getSfgQaDocument = (id) => fetchProd("GET", `/api/production/sfg-qa-documents/${id}`);
export const addSfgQaTestLine = (id, body) => fetchProd("POST", `/api/production/sfg-qa-documents/${id}/test-lines`, body);
export const updateSfgQaTestLine = (id, lineId, body) => fetchProd("PUT", `/api/production/sfg-qa-documents/${id}/test-lines/${lineId}`, body);
export const submitSfgQaDecision = (id, body) => fetchProd("POST", `/api/production/sfg-qa-documents/${id}/decision`, body);

// ── Packing Orders ────────────────────────────────────────────────────────────
export const listPackingOrders = (p) => fetchProd("GET", "/api/production/packing-orders", undefined, p);
export const getPackingOrder = (id) => fetchProd("GET", `/api/production/packing-orders/${id}`);
export const availabilityPreviewPackingOrder = (p) => fetchProd("GET", "/api/production/packing-orders/availability-preview", undefined, p);
export const listPackingSfgBatches = (p) => fetchProd("GET", "/api/production/packing-orders/sfg-batches", undefined, p);
// §131.2 (2026-08-26): PTEST is QA-exclusive, gated by its own resource code at the
// route level — same reasoning as createProcessOrder/startBatch/finalizeProcessOrder
// above. createPackingOrder branches on body.po_type itself (always present);
// finalizePackingOrder takes an explicit poType param since the caller only has the
// existing po object at that point.
export const createPackingOrder = (body) => fetchProd(
  "POST",
  body?.po_type === "PTEST" ? "/api/production/packing-orders/mtest" : "/api/production/packing-orders",
  body,
);
// §131.4 item #11: which Prodshade+Stroke combos have SFG stock at L003, for PTEST's
// Standard-time picker (no Pack BOM SFG row to derive material_id from — item #10).
export const listMtestSfgProdshadeOptions = (companyId) => fetchProd(
  "GET", "/api/production/packing-orders/mtest-sfg-options", undefined, { company_id: companyId },
);
export const updatePackingOrderLines = (id, body) => fetchProd("PATCH", `/api/production/packing-orders/${id}/lines`, body);
export const editPackingOrder = (id, body) => fetchProd("PATCH", `/api/production/packing-orders/${id}/edit`, body);
export const cancelPackingOrder = (id, body) => fetchProd("POST", `/api/production/packing-orders/${id}/cancel`, body);
export const finalizePackingOrder = (id, body, poType) => fetchProd(
  "POST",
  `/api/production/packing-orders/${id}/${poType === "PTEST" ? "finalize-mtest" : "finalize"}`,
  body,
);
export const reversePackingOrder = (id, body) => fetchProd("POST", `/api/production/packing-orders/${id}/reverse`, body);
export const correctPackingOrder = (id, body) => fetchProd("POST", `/api/production/packing-orders/${id}/correct`, body);
export const getFgStockBreakdown = (p) => fetchProd("GET", "/api/production/fg-stock-breakdown", undefined, p);

// ── Stroke Change Requests (PR03/PR04) ────────────────────────────────────────
export const listStrokeChangeRequests = (p) => fetchProd("GET", "/api/production/stroke-change-requests", undefined, p);
export const getStrokeChangeRequest = (id) => fetchProd("GET", `/api/production/stroke-change-requests/${id}`);
export const createStrokeChangeRequest = (body) => fetchProd("POST", "/api/production/stroke-change-requests", body);
export const approveStrokeChangeRequest = (id, body) => fetchProd("POST", `/api/production/stroke-change-requests/${id}/approve`, body ?? {});
export const rejectStrokeChangeRequest = (id, body) => fetchProd("POST", `/api/production/stroke-change-requests/${id}/reject`, body);

// ── Pack BOMs (PR05/PR06/PR07/PR08) ──────────────────────────────────────────
export const listPackBoms = (p) => fetchProd("GET", "/api/production/pack-boms", undefined, p);
export const listPackBomEligibleSkus = (p) => fetchProd("GET", "/api/production/pack-boms/eligible-skus", undefined, p);
export const getPackBom = (id) => fetchProd("GET", `/api/production/pack-boms/${id}`);
export const createPackBom = (body) => fetchProd("POST", "/api/production/pack-boms", body);
export const approvePackBom = (id, body) => fetchProd("POST", `/api/production/pack-boms/${id}/approve`, body ?? {});
export const rejectPackBom = (id, body) => fetchProd("POST", `/api/production/pack-boms/${id}/reject`, body);
export const createPackBomChangeRequest = (id, body) => fetchProd("POST", `/api/production/pack-boms/${id}/change-request`, body);
export const listPackBomChangeRequests = (p) => fetchProd("GET", "/api/production/pack-bom-change-requests", undefined, p);
export const getPackBomChangeRequest = (id) => fetchProd("GET", `/api/production/pack-bom-change-requests/${id}`);
export const approvePackBomChangeRequest = (id, body) => fetchProd("POST", `/api/production/pack-bom-change-requests/${id}/approve`, body ?? {});
export const rejectPackBomChangeRequest = (id, body) => fetchProd("POST", `/api/production/pack-bom-change-requests/${id}/reject`, body);

// ── Partial Batch Reversal (PR19) + Partial Reversal Report (PR20) ──────────
export const listPartialReversalProdshades = (p) => fetchProd("GET", "/api/production/partial-reversals/prodshades", undefined, p);
export const resolvePartialReversalBatch = (p) => fetchProd("GET", "/api/production/partial-reversals/resolve-batch", undefined, p);
export const listPartialReversalStockLines = (p) => fetchProd("GET", "/api/production/partial-reversals/stock-lines", undefined, p);
export const listSalvageBatchOptions = (p) => fetchProd("GET", "/api/production/partial-reversals/salvage-batches", undefined, p);
export const getPartialReversalDetail = (p) => fetchProd("GET", "/api/production/partial-reversals/detail", undefined, p);
export const createPartialBatchReversal = (body) => fetchProd("POST", "/api/production/partial-reversals", body);
export const listPartialBatchReversals = (p) => fetchProd("GET", "/api/production/partial-reversals", undefined, p);
export const getPartialBatchReversal = (id) => fetchProd("GET", `/api/production/partial-reversals/${id}`);

// ── AC07 Admixture Costing (read-only report) ───────────────────────────────
export const listAc07Skus = (p) => fetchProd("GET", "/api/production/ac07/skus", undefined, p);
export const listAc07Strokes = (p) => fetchProd("GET", "/api/production/ac07/strokes", undefined, p);
export const listAc07Months = (p) => fetchProd("GET", "/api/production/ac07/months", undefined, p);
export const getAc07Costing = (p) => fetchProd("GET", "/api/production/ac07/costing", undefined, p);
