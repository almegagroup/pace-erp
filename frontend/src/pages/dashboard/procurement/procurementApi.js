import { resolveErrorMessage } from "../../../utils/errorMessages.js";

async function readJsonSafe(response) {
  try {
    return await response.clone().json();
  } catch {
    return null;
  }
}

async function fetchProcurement(method, path, body, params) {
  const query = new URLSearchParams();

  Object.entries(params ?? {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, String(value));
    }
  });

  const url = `${import.meta.env.VITE_API_BASE}${path}${query.toString() ? `?${query.toString()}` : ""}`;
  const response = await fetch(url, {
    method,
    credentials: "include",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (response.status === 204) {
    if (!response.ok) {
      throw new Error("PROCUREMENT_REQUEST_FAILED");
    }
    return null;
  }

  const json = await readJsonSafe(response);

  if (!response.ok || !json?.ok) {
    const code = json?.code ?? "PROCUREMENT_REQUEST_FAILED";
    // The UI-facing message is deliberately generic for 5xx/unmapped codes (see
    // resolveErrorMessage) so end users don't see raw backend errors. Log the real
    // response here so it's still visible in the browser console during development.
    console.error(`[PROCUREMENT_API_ERROR] ${method} ${path} -> ${response.status} ${code}: ${json?.message ?? "(no message body)"}`, json);
    const error = new Error(resolveErrorMessage(code, json?.message, response.status));
    error.code = code;
    error.status = response.status;
    error.backendMessage = json?.message ?? null;
    throw error;
  }

  const payload = json.data;

  if (payload && typeof payload === "object" && "data" in payload) {
    if ("total" in payload || "next_cursor" in payload) {
      return payload;
    }
    return payload.data;
  }

  return payload;
}

export function listPaymentTerms(params) {
  return fetchProcurement("GET", "/api/procurement/payment-terms", undefined, params);
}

export function createPaymentTerm(payload) {
  return fetchProcurement("POST", "/api/procurement/payment-terms", payload);
}

export function getPaymentTerm(id) {
  return fetchProcurement("GET", `/api/procurement/payment-terms/${encodeURIComponent(id)}`);
}

export function updatePaymentTerm(id, payload) {
  return fetchProcurement("PUT", `/api/procurement/payment-terms/${encodeURIComponent(id)}`, payload);
}

export function deletePaymentTerm(id) {
  return fetchProcurement("DELETE", `/api/procurement/payment-terms/${encodeURIComponent(id)}`);
}

export function togglePaymentTerm(payload) {
  return fetchProcurement("POST", "/api/procurement/payment-terms/toggle", payload);
}

export function getPoFilterOptions(params) {
  return fetchProcurement("GET", "/api/procurement/po-filter-options", undefined, params);
}

export function listMaterialUomConversionsForProcurement(materialId) {
  return fetchProcurement("GET", "/api/procurement/materials/uom-conversion", undefined, { material_id: materialId });
}

// SO01 FG rows must use the production-derived SKU eligibility and conversion
// data; the generic material picker has neither of those relationships.
export function listSalesOrderFgSkuOptions(params) {
  return fetchProcurement("GET", "/api/procurement/sales-orders/fg-sku-options", undefined, params);
}

// §141 — company+vendor-code-aware SFG material list (mirrors the FG SKU
// options endpoint above, but material_id IS its own Prodshade reference).
export function listSalesOrderSfgMaterialOptions(params) {
  return fetchProcurement("GET", "/api/procurement/sales-orders/sfg-material-options", undefined, params);
}

// §133.21 — SO01 MTO/HPS FG-line Stroke Number red-dot check reference set
// (one fetch per company, checked client-side per line).
export function listSalesOrderStrokeCheckOptions(params) {
  return fetchProcurement("GET", "/api/procurement/sales-orders/stroke-check-options", undefined, params);
}

export function listSalesOrderAddressOptions(params) {
  return fetchProcurement("GET", "/api/procurement/sales-orders/address-options", undefined, params);
}

export function listReferenceDateTypes(params) {
  return fetchProcurement("GET", "/api/procurement/reference-date-types", undefined, params);
}

export function createReferenceDateType(payload) {
  return fetchProcurement("POST", "/api/procurement/reference-date-type", payload);
}

export function toggleReferenceDateType(payload) {
  return fetchProcurement("POST", "/api/procurement/reference-date-type/toggle", payload);
}

export function listPorts(params) {
  return fetchProcurement("GET", "/api/procurement/ports", undefined, params);
}

export function createPort(payload) {
  return fetchProcurement("POST", "/api/procurement/ports", payload);
}

export function updatePort(id, payload) {
  return fetchProcurement("PUT", `/api/procurement/ports/${encodeURIComponent(id)}`, payload);
}

export function deletePort(id) {
  return fetchProcurement("DELETE", `/api/procurement/ports/${encodeURIComponent(id)}`);
}

export function togglePort(payload) {
  return fetchProcurement("POST", "/api/procurement/ports/toggle", payload);
}

export function listTransitTimes(params) {
  return fetchProcurement("GET", "/api/procurement/port-transit", undefined, params);
}

export function upsertTransitTime(payload) {
  return fetchProcurement("POST", "/api/procurement/port-transit", payload);
}

export function deleteTransitTime(id) {
  return fetchProcurement("DELETE", `/api/procurement/port-transit/${encodeURIComponent(id)}`);
}

export function listCompanies() {
  return fetchProcurement("GET", "/api/procurement/companies");
}

export function listImportLeadTimes(params) {
  return fetchProcurement("GET", "/api/procurement/lead-times/import", undefined, params);
}

export function upsertImportLeadTime(payload) {
  return fetchProcurement("POST", "/api/procurement/lead-times/import", payload);
}

export function listDomesticLeadTimes(params) {
  return fetchProcurement("GET", "/api/procurement/lead-times/domestic", undefined, params);
}

export function upsertDomesticLeadTime(payload) {
  return fetchProcurement("POST", "/api/procurement/lead-times/domestic", payload);
}

export function deleteImportLeadTime(id) {
  return fetchProcurement("DELETE", `/api/procurement/lead-times/import/${encodeURIComponent(id)}`);
}

export function deleteDomesticLeadTime(id) {
  return fetchProcurement("DELETE", `/api/procurement/lead-times/domestic/${encodeURIComponent(id)}`);
}

export function updateImportLeadTime(id, payload) {
  return fetchProcurement("PATCH", `/api/procurement/lead-times/import/${encodeURIComponent(id)}`, payload);
}

export function updateDomesticLeadTime(id, payload) {
  return fetchProcurement("PATCH", `/api/procurement/lead-times/domestic/${encodeURIComponent(id)}`, payload);
}

export function listCompanyLeadTimes(params) {
  return fetchProcurement("GET", "/api/procurement/lead-times/company", undefined, params);
}

export function upsertCompanyLeadTime(payload) {
  return fetchProcurement("POST", "/api/procurement/lead-times/company", payload);
}

export function updateCompanyLeadTime(id, payload) {
  return fetchProcurement("PATCH", `/api/procurement/lead-times/company/${encodeURIComponent(id)}`, payload);
}

export function deleteCompanyLeadTime(id) {
  return fetchProcurement("DELETE", `/api/procurement/lead-times/company/${encodeURIComponent(id)}`);
}

export function listTransporters(params) {
  return fetchProcurement("GET", "/api/procurement/transporters", undefined, params);
}

export function createTransporter(payload) {
  return fetchProcurement("POST", "/api/procurement/transporters", payload);
}

export function updateTransporter(id, payload) {
  return fetchProcurement("PUT", `/api/procurement/transporters/${encodeURIComponent(id)}`, payload);
}

export function deleteTransporter(id) {
  return fetchProcurement("DELETE", `/api/procurement/transporters/${encodeURIComponent(id)}`);
}

export function lookupGstProfile(gstNumber) {
  return fetchProcurement("GET", "/api/procurement/gst-profile", undefined, { gst_number: gstNumber });
}

export function listTransporterContacts(transporterId) {
  return fetchProcurement("GET", "/api/procurement/transporters/contacts", undefined, { transporter_id: transporterId });
}

export function saveTransporterContacts(transporterId, contacts) {
  return fetchProcurement("POST", "/api/procurement/transporters/contacts", { transporter_id: transporterId, contacts });
}

export function listTransporterEmails(transporterId) {
  return fetchProcurement("GET", "/api/procurement/transporters/emails", undefined, { transporter_id: transporterId });
}

export function saveTransporterEmails(transporterId, emails) {
  return fetchProcurement("POST", "/api/procurement/transporters/emails", { transporter_id: transporterId, emails });
}

export function listTransporterCompanyMaps(transporterId) {
  return fetchProcurement("GET", "/api/procurement/transporters/company-map", undefined, { transporter_id: transporterId });
}

export function mapTransporterToCompany(payload) {
  return fetchProcurement("POST", "/api/procurement/transporters/company-map", payload);
}

export function listCHAs(params) {
  return fetchProcurement("GET", "/api/procurement/chas", undefined, params);
}

export function createCHA(payload) {
  return fetchProcurement("POST", "/api/procurement/chas", payload);
}

export function updateCHA(id, payload) {
  return fetchProcurement("PATCH", `/api/procurement/chas/${encodeURIComponent(id)}`, payload);
}

export function deleteCHA(id) {
  return fetchProcurement("DELETE", `/api/procurement/chas/${encodeURIComponent(id)}`);
}

export function toggleCHA(payload) {
  return fetchProcurement("POST", "/api/procurement/chas/toggle", payload);
}

export function listCHAPorts(id) {
  return fetchProcurement("GET", `/api/procurement/chas/${encodeURIComponent(id)}/ports`);
}

export function mapCHAToPort(id, payload) {
  return fetchProcurement("POST", `/api/procurement/chas/${encodeURIComponent(id)}/ports`, payload);
}

export function unmapCHAPort(chaId, portId) {
  return fetchProcurement("DELETE", `/api/procurement/chas/${encodeURIComponent(chaId)}/ports/${encodeURIComponent(portId)}`);
}

export function listChaContacts(chaId) {
  return fetchProcurement("GET", "/api/procurement/chas/contacts", undefined, { cha_id: chaId });
}

export function saveChaContacts(chaId, contacts) {
  return fetchProcurement("POST", "/api/procurement/chas/contacts", { cha_id: chaId, contacts });
}

export function listChaEmails(chaId) {
  return fetchProcurement("GET", "/api/procurement/chas/emails", undefined, { cha_id: chaId });
}

export function saveChaEmails(chaId, emails) {
  return fetchProcurement("POST", "/api/procurement/chas/emails", { cha_id: chaId, emails });
}

export function listChaCompanyMaps(chaId) {
  return fetchProcurement("GET", "/api/procurement/chas/company-map", undefined, { cha_id: chaId });
}

export function mapChaToCompany(payload) {
  return fetchProcurement("POST", "/api/procurement/chas/company-map", payload);
}

export function listMaterialCategories(params) {
  return fetchProcurement("GET", "/api/procurement/material-categories", undefined, params);
}

export function createMaterialCategory(payload) {
  return fetchProcurement("POST", "/api/procurement/material-categories", payload);
}

export function listPurchaseOrders(params) {
  return fetchProcurement("GET", "/api/procurement/purchase-orders", undefined, params);
}

export function getPurchaseOrder(id) {
  return fetchProcurement("GET", `/api/procurement/purchase-orders/${encodeURIComponent(id)}`);
}

export function createPurchaseOrder(data) {
  return fetchProcurement("POST", "/api/procurement/purchase-orders", data);
}

export function updatePurchaseOrder(id, data) {
  return fetchProcurement("PUT", `/api/procurement/purchase-orders/${encodeURIComponent(id)}`, data);
}

export function listPOOrderGroups(params) {
  return fetchProcurement("GET", "/api/procurement/po-order-groups", undefined, params);
}

export function getPOOrderGroup(id) {
  return fetchProcurement("GET", `/api/procurement/po-order-groups/${encodeURIComponent(id)}`);
}

export function confirmPOOrderGroup(id, payload) {
  return fetchProcurement("POST", `/api/procurement/po-order-groups/${encodeURIComponent(id)}/confirm`, payload);
}

export function approvePOOrderGroup(id, payload) {
  return fetchProcurement("POST", `/api/procurement/po-order-groups/${encodeURIComponent(id)}/approve`, payload);
}

export function rejectPOOrderGroup(id, payload) {
  return fetchProcurement("POST", `/api/procurement/po-order-groups/${encodeURIComponent(id)}/reject`, payload);
}

export function confirmPurchaseOrder(id, data) {
  return fetchProcurement("POST", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/confirm`, data);
}

export function approvePurchaseOrder(id, data) {
  return fetchProcurement("POST", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/approve`, data);
}

export function rejectPurchaseOrder(id, data) {
  return fetchProcurement("POST", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/reject`, data);
}

export function amendPurchaseOrder(id, data) {
  return fetchProcurement("PUT", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/amend`, data);
}

export function approveAmendment(id) {
  return fetchProcurement("POST", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/approve-amendment`);
}

export function cancelPurchaseOrder(id, data) {
  return fetchProcurement("POST", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/cancel`, data);
}

// Reinstate a cancelled PO under the same number; it goes back through approval. Result carries reinstate_warnings.
export function reinstatePurchaseOrder(id, data) {
  return fetchProcurement("POST", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/reinstate`, data);
}

export function knockOffPOLine(id, lineId, data) {
  return fetchProcurement(
    "POST",
    `/api/procurement/purchase-orders/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}/knock-off`,
    data
  );
}

export function knockOffPO(id, data) {
  return fetchProcurement("POST", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/knock-off`, data);
}

// CRCP (Cross Company) — PROCUREMENT-DESIGN-DOC.md §3.7 Point 3.2.2/3.2.9.
export function setPoCrcp(id, data) {
  return fetchProcurement("PATCH", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/crcp`, data);
}

export function setStoCrcp(id, data) {
  return fetchProcurement("PATCH", `/api/procurement/stos/${encodeURIComponent(id)}/crcp`, data);
}

export function setPoEffectiveDate(id, data) {
  return fetchProcurement("PATCH", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/effective-date`, data);
}

// PO Continuity (2026-10-27) — exception to the Bulk Effective Date rule.
// The response has no total/next_cursor key, so fetchProcurement unwraps it
// to { po_id, candidates } (bug pattern #15).
export function getPoContinuity(id) {
  return fetchProcurement("GET", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/continuity`);
}

export function setPoContinuity(id, data) {
  return fetchProcurement("PUT", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/continuity`, data);
}

// Section 145 -- Bulk "Order in LOT". The list handler returns okResponse({ data: rows }) with no
// total/next_cursor, so fetchProcurement already hands back the BARE ARRAY (bug pattern #15).
export function listPoLotOrders(params) {
  return fetchProcurement("GET", "/api/procurement/po-lot-orders", undefined, params);
}

// Lot Amend: add one or more lots ({ qty, delivery_date }) to an Order in LOT PO and send it for approval.
export function addPoLots(id, data) {
  return fetchProcurement("POST", `/api/procurement/purchase-orders/${encodeURIComponent(id)}/lots`, data);
}

export function setStoEffectiveDate(id, data) {
  return fetchProcurement("PATCH", `/api/procurement/stos/${encodeURIComponent(id)}/effective-date`, data);
}

export function listCSNs(params) {
  return fetchProcurement("GET", "/api/procurement/csns", undefined, params);
}

export function getCSN(id) {
  return fetchProcurement("GET", `/api/procurement/csns/${encodeURIComponent(id)}`);
}

export function updateCSN(id, data) {
  return fetchProcurement("PUT", `/api/procurement/csns/${encodeURIComponent(id)}`, data);
}

export function getCsnTrackerCapability(companyId) {
  return fetchProcurement("GET", "/api/procurement/csn-tracker-capability", undefined, { company_id: companyId });
}

export function holdCSN(id, data) {
  return fetchProcurement("POST", `/api/procurement/csns/${encodeURIComponent(id)}/hold`, { ...data, action: "HOLD" });
}

export function releaseCSN(id, data) {
  return fetchProcurement("POST", `/api/procurement/csns/${encodeURIComponent(id)}/release`, { ...data, action: "RELEASE" });
}

export function createSubCSN(id, data) {
  return fetchProcurement("POST", `/api/procurement/csns/${encodeURIComponent(id)}/sub-csns`, data);
}

export function listAvailableSubCsnsForSto(params) {
  return fetchProcurement("GET", "/api/procurement/csns/available-for-sto", undefined, params);
}

export function deleteSubCSN(id, subId) {
  return fetchProcurement(
    "DELETE",
    `/api/procurement/csns/${encodeURIComponent(id)}/sub-csns/${encodeURIComponent(subId)}`
  );
}

export function getAllAlertCounts(params) {
  return fetchProcurement("GET", "/api/procurement/alerts/counts", undefined, params);
}

export function getLCAlertList(params) {
  return fetchProcurement("GET", "/api/procurement/alerts/lc", undefined, params);
}

export function getVesselBookingAlertList(params) {
  return fetchProcurement("GET", "/api/procurement/alerts/vessel-booking", undefined, params);
}

export function getCSNTracker(params) {
  return fetchProcurement("GET", "/api/procurement/tracker", undefined, params);
}

export function listCSNTrackerLayouts() {
  return fetchProcurement("GET", "/api/procurement/tracker/layouts");
}

export function createCSNTrackerLayout(data) {
  return fetchProcurement("POST", "/api/procurement/tracker/layouts", data);
}

export function deleteCSNTrackerLayout(id) {
  return fetchProcurement("DELETE", `/api/procurement/tracker/layouts/${encodeURIComponent(id)}`);
}

export function getCSNFieldHistory(id, params) {
  return fetchProcurement("GET", `/api/procurement/csns/${encodeURIComponent(id)}/history`, undefined, params);
}

export function previewCSNDispatchQty(id, data) {
  return fetchProcurement("POST", `/api/procurement/csns/${encodeURIComponent(id)}/dispatch-qty/preview`, data);
}

export function confirmCSNDispatchQty(id, data) {
  return fetchProcurement("POST", `/api/procurement/csns/${encodeURIComponent(id)}/dispatch-qty/confirm`, data);
}

export function inlineUpdateCSN(id, data) {
  return fetchProcurement("PUT", `/api/procurement/tracker/${encodeURIComponent(id)}/inline`, data);
}

export function listGateEntries({ company_id, status, date_from, date_to, search, limit = 50, offset = 0 } = {}) {
  const params = { company_id, status, date_from, date_to, search, limit, offset };
  Object.keys(params).forEach((k) => params[k] === undefined && delete params[k]);
  return fetchProcurement("GET", "/api/procurement/gate-entries", undefined, params);
}

export function getGateEntry(id) {
  return fetchProcurement("GET", `/api/procurement/gate-entries/${encodeURIComponent(id)}`);
}

export function getGateEntryByNumber(geNumber) {
  return fetchProcurement("GET", "/api/procurement/gate-entries/by-number", undefined, { ge_number: geNumber });
}

export function getGateReport(params) {
  const p = { ...params };
  Object.keys(p).forEach((k) => (p[k] === undefined || p[k] === "") && delete p[k]);
  return fetchProcurement("GET", "/api/procurement/gate-report", undefined, p);
}

export function createGateEntry(data) {
  return fetchProcurement("POST", "/api/procurement/gate-entries", data);
}

export function updateGateEntry(id, data) {
  return fetchProcurement("PUT", `/api/procurement/gate-entries/${encodeURIComponent(id)}`, data);
}

export function pruneGateEntry(id) {
  return fetchProcurement("POST", `/api/procurement/gate-entries/${encodeURIComponent(id)}/prune`);
}

export function listOpenCSNsForGE(params) {
  return fetchProcurement("GET", "/api/procurement/gate-entries/open-csns", undefined, params);
}

export function listOpenPOsForGE(params) {
  return fetchProcurement("GET", "/api/procurement/gate-entries/open-pos", undefined, params);
}

export function listOpenSTOsForGE(params) {
  return fetchProcurement("GET", "/api/procurement/gate-entries/open-stos", undefined, params);
}

export function getGePersonNameContext() {
  return fetchProcurement("GET", "/api/procurement/gate-entries/person-name-context");
}

export function getGexPersonNameContext() {
  return fetchProcurement("GET", "/api/procurement/gate-exits/person-name-context");
}

export function createGateExitInbound(data) {
  return fetchProcurement("POST", "/api/procurement/gate-exits/inbound", data);
}

export function getGateExitInbound(id) {
  return fetchProcurement("GET", `/api/procurement/gate-exits/inbound/${encodeURIComponent(id)}`);
}

export function listGRNs(params) {
  return fetchProcurement("GET", "/api/procurement/grns", undefined, params);
}

// Every GRN matching `params`, not just the newest page. /grns returns at most `limit` rows (RTV Create / IV Create used to
// ask for 200 and so never saw anything older); this pages through it. The server orders by (grn_date desc, id) so pages
// neither repeat nor skip a row. MAX_PAGES is only a runaway guard.
export async function listAllGRNs(params = {}) {
  const PAGE = 200;
  const MAX_PAGES = 50;
  const all = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await listGRNs({ ...params, limit: PAGE, offset: page * PAGE });
    const items = Array.isArray(result?.items) ? result.items : [];
    all.push(...items);
    if (items.length < PAGE) break;
  }
  return all;
}

// GRN register report (two-page screen): every GRN in the range in one response, with { items, total }.
export function getGrnReport(params) {
  const p = { ...params };
  Object.keys(p).forEach((key) => (p[key] === undefined || p[key] === "") && delete p[key]);
  return fetchProcurement("GET", "/api/procurement/grn-report", undefined, p);
}

export function getGRN(id) {
  return fetchProcurement("GET", `/api/procurement/grns/${encodeURIComponent(id)}`);
}

export function getGELinesForGRN(geNumber) {
  return fetchProcurement("GET", "/api/procurement/grns/ge-lines", undefined, { ge_number: geNumber });
}

export function createAndPostGRNFromLine(data) {
  return fetchProcurement("POST", "/api/procurement/grns/from-line", data);
}

export function getMaterialVendorDocNames(materialId, vendorId) {
  return fetchProcurement("GET", "/api/procurement/grns/material-vendor-doc-names", undefined, {
    material_id: materialId,
    vendor_id: vendorId,
  });
}

export function reverseGRN(id, data) {
  return fetchProcurement("POST", `/api/procurement/grns/${encodeURIComponent(id)}/reverse`, data);
}

// §3.9.2 "GRN Invoice Mapping" — Bulk-only, Store maps a vendor invoice to
// one or more already-posted GRNs after the fact.
export function listGrnInvoiceMappingCandidates(companyId, tab) {
  return fetchProcurement("GET", "/api/procurement/grns/invoice-mapping-candidates", undefined, {
    company_id: companyId,
    tab,
  });
}

export function checkExistingGrnInvoice(companyId, invoiceNumber) {
  return fetchProcurement("GET", "/api/procurement/grns/invoice-mapping/check-invoice", undefined, {
    company_id: companyId,
    invoice_number: invoiceNumber,
  });
}

export function mapGrnInvoice(data) {
  return fetchProcurement("POST", "/api/procurement/grns/invoice-mapping/map", data);
}

export function unmapGrnInvoice(data) {
  return fetchProcurement("POST", "/api/procurement/grns/invoice-mapping/unmap", data);
}

// §3.9.5 "GRN Split" (1 GRN : many Invoices) — Bulk-only.
export function splitGrn(data) {
  return fetchProcurement("POST", "/api/procurement/grns/split", data);
}

export function listQADocuments(params) {
  return fetchProcurement("GET", "/api/procurement/qa-documents", undefined, params);
}

export function getQADocument(id) {
  return fetchProcurement("GET", `/api/procurement/qa-documents/${encodeURIComponent(id)}`);
}

export function addQATestLine(id, data) {
  return fetchProcurement("POST", `/api/procurement/qa-documents/${encodeURIComponent(id)}/test-lines`, data);
}

export function updateQATestLine(id, lineId, data) {
  return fetchProcurement(
    "PUT",
    `/api/procurement/qa-documents/${encodeURIComponent(id)}/test-lines/${encodeURIComponent(lineId)}`,
    data
  );
}

export function deleteQATestLine(id, lineId) {
  return fetchProcurement(
    "DELETE",
    `/api/procurement/qa-documents/${encodeURIComponent(id)}/test-lines/${encodeURIComponent(lineId)}`
  );
}

export function submitUsageDecision(id, data) {
  return fetchProcurement("POST", `/api/procurement/qa-documents/${encodeURIComponent(id)}/decision`, data);
}

export function listQaTestMethods(params) {
  return fetchProcurement("GET", "/api/procurement/qa-test-methods", undefined, params);
}

export function createQaTestMethod(payload) {
  return fetchProcurement("POST", "/api/procurement/qa-test-methods", payload);
}

export function listQaCategoryTestConfig(params) {
  return fetchProcurement("GET", "/api/procurement/qa-category-test-config", undefined, params);
}

export function createQaCategoryTestConfig(payload) {
  return fetchProcurement("POST", "/api/procurement/qa-category-test-config", payload);
}

export function updateQaCategoryTestConfig(id, payload) {
  return fetchProcurement("PATCH", `/api/procurement/qa-category-test-config/${encodeURIComponent(id)}`, payload);
}

export function deleteQaCategoryTestConfig(id) {
  return fetchProcurement("DELETE", `/api/procurement/qa-category-test-config/${encodeURIComponent(id)}`);
}

export function listSTOs(params) {
  return fetchProcurement("GET", "/api/procurement/stos", undefined, params);
}

export function getSTO(id) {
  return fetchProcurement("GET", `/api/procurement/stos/${encodeURIComponent(id)}`);
}

export function getLastStoPaymentTerm(params) {
  return fetchProcurement("GET", "/api/procurement/stos/last-payment-term", undefined, params);
}

export function getStoLaneTransit(params) {
  return fetchProcurement("GET", "/api/procurement/stos/lane-transit", undefined, params);
}

export function listFgStoMaterials(params) {
  return fetchProcurement("GET", "/api/procurement/fg-stos/materials", undefined, params);
}

export function listFgStoReceivingCompanies(params) {
  return fetchProcurement("GET", "/api/procurement/fg-stos/receiving-companies", undefined, params);
}

export function getFgStoLastPaymentTerm(params) {
  return fetchProcurement("GET", "/api/procurement/fg-stos/last-payment-term", undefined, params);
}

export function getFgStoLaneTransit(params) {
  return fetchProcurement("GET", "/api/procurement/fg-stos/lane-transit", undefined, params);
}

export function createFgSto(data) {
  return fetchProcurement("POST", "/api/procurement/fg-stos", data);
}

export function listFgStos(params) {
  return fetchProcurement("GET", "/api/procurement/fg-stos", undefined, params);
}

export function cancelFgSto(id, data) {
  return fetchProcurement("POST", `/api/procurement/fg-stos/${encodeURIComponent(id)}/cancel`, data);
}

export function getFgSto(id) {
  return fetchProcurement("GET", `/api/procurement/fg-stos/${encodeURIComponent(id)}`);
}

export function createSTO(data) {
  return fetchProcurement("POST", "/api/procurement/stos", data);
}

export function updateSTO(id, data) {
  return fetchProcurement("PUT", `/api/procurement/stos/${encodeURIComponent(id)}`, data);
}

export function cancelSTO(id, data) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/cancel`, data);
}

// Reinstate a cancelled STO under the same number; it goes back through approval.
export function reinstateSTO(id, data) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/reinstate`, data);
}

export function knockOffSTOLine(id, lineId, data) {
  return fetchProcurement(
    "POST",
    `/api/procurement/stos/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}/knock-off`,
    data
  );
}

export function confirmSTO(id, data) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/confirm`, data);
}

export function approveSTO(id, data) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/approve`, data);
}

export function rejectSTO(id, data) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/reject`, data);
}

export function amendSTO(id, data) {
  return fetchProcurement("PUT", `/api/procurement/stos/${encodeURIComponent(id)}/amend`, data);
}

export function approveSTOAmendment(id, data) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/approve-amendment`, data);
}

export function dispatchSTO(id, data) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/dispatch`, data);
}

export function updateGateExitWeight(id, data) {
  return fetchProcurement("PUT", `/api/procurement/gate-exits/outbound/${encodeURIComponent(id)}/weight`, data);
}

export function confirmSTOReceipt(id) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/confirm-receipt`);
}

export function closeSTO(id) {
  return fetchProcurement("POST", `/api/procurement/stos/${encodeURIComponent(id)}/close`);
}

export function transformSubCSNToSTO(csnId, data) {
  return fetchProcurement("POST", `/api/procurement/csns/${encodeURIComponent(csnId)}/transform-to-sto`, data);
}

export function listRTVs(params) {
  return fetchProcurement("GET", "/api/procurement/rtvs", undefined, params);
}

export function getRTV(id) {
  return fetchProcurement("GET", `/api/procurement/rtvs/${encodeURIComponent(id)}`);
}

export function createRTV(data) {
  return fetchProcurement("POST", "/api/procurement/rtvs", data);
}

export function addRTVLine(id, data) {
  return fetchProcurement("POST", `/api/procurement/rtvs/${encodeURIComponent(id)}/lines`, data);
}

export function postRTV(id, data) {
  return fetchProcurement("POST", `/api/procurement/rtvs/${encodeURIComponent(id)}/post`, data);
}

export function listDebitNotes(params) {
  return fetchProcurement("GET", "/api/procurement/debit-notes", undefined, params);
}

export function getDebitNote(id) {
  return fetchProcurement("GET", `/api/procurement/debit-notes/${encodeURIComponent(id)}`);
}

export function createDebitNote(data) {
  return fetchProcurement("POST", "/api/procurement/debit-notes", data);
}

export function markDebitNoteSent(id) {
  return fetchProcurement("POST", `/api/procurement/debit-notes/${encodeURIComponent(id)}/mark-sent`);
}

export function acknowledgeDebitNote(id) {
  return fetchProcurement("POST", `/api/procurement/debit-notes/${encodeURIComponent(id)}/acknowledge`);
}

export function settleDebitNote(id) {
  return fetchProcurement("POST", `/api/procurement/debit-notes/${encodeURIComponent(id)}/settle`);
}

export function listExchangeRefs(params) {
  return fetchProcurement("GET", "/api/procurement/exchange-refs", undefined, params);
}

export function createExchangeRef(data) {
  return fetchProcurement("POST", "/api/procurement/exchange-refs", data);
}

export function linkReplacementGRN(id, data) {
  return fetchProcurement("PUT", `/api/procurement/exchange-refs/${encodeURIComponent(id)}/link-grn`, data);
}

export function listIVs(params) {
  return fetchProcurement("GET", "/api/procurement/invoice-verifications", undefined, params);
}

export function getIV(id) {
  return fetchProcurement("GET", `/api/procurement/invoice-verifications/${encodeURIComponent(id)}`);
}

export function createIVDraft(data) {
  return fetchProcurement("POST", "/api/procurement/invoice-verifications", data);
}

export function addIVLine(id, data) {
  return fetchProcurement("POST", `/api/procurement/invoice-verifications/${encodeURIComponent(id)}/lines`, data);
}

export function removeIVLine(id, lineId) {
  return fetchProcurement(
    "DELETE",
    `/api/procurement/invoice-verifications/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`
  );
}

export function runIVMatch(id) {
  return fetchProcurement("POST", `/api/procurement/invoice-verifications/${encodeURIComponent(id)}/run-match`);
}

export function postIV(id) {
  return fetchProcurement("POST", `/api/procurement/invoice-verifications/${encodeURIComponent(id)}/post`);
}

export function listBlockedIVs(params) {
  return fetchProcurement("GET", "/api/procurement/invoice-verifications/blocked", undefined, params);
}

// ── AC01 GRN Landed Cost Hub ─────────────────────────────────────────────
export function listAC01GRNs(params) {
  return fetchProcurement("GET", "/api/procurement/ac01/grns", undefined, params);
}

export function getAC01GRN(grnId) {
  return fetchProcurement("GET", `/api/procurement/ac01/grns/${encodeURIComponent(grnId)}`);
}

export function saveAC01GRNCost(grnId, data) {
  return fetchProcurement("POST", `/api/procurement/ac01/grns/${encodeURIComponent(grnId)}/save`, data);
}

export function listDeductionTypes(params) {
  return fetchProcurement("GET", "/api/procurement/ac01/deduction-types", undefined, params);
}

export function createDeductionType(data) {
  return fetchProcurement("POST", "/api/procurement/ac01/deduction-types", data);
}

export function getProcurementPlanning(params) {
  return fetchProcurement("GET", "/api/procurement/planning", undefined, params);
}

export function saveProcurementPlanningLines(data) {
  return fetchProcurement("POST", "/api/procurement/planning/lines/bulk-upsert", data);
}

export function listProcurementPlanningSlocGroups(params) {
  return fetchProcurement("GET", "/api/procurement/planning/sloc-groups", undefined, params);
}

export function createProcurementPlanningSlocGroup(data) {
  return fetchProcurement("POST", "/api/procurement/planning/sloc-groups", data);
}

export function updateProcurementPlanningSlocGroup(id, data) {
  return fetchProcurement("PUT", `/api/procurement/planning/sloc-groups/${encodeURIComponent(id)}`, data);
}

export function deleteProcurementPlanningSlocGroup(id) {
  return fetchProcurement("DELETE", `/api/procurement/planning/sloc-groups/${encodeURIComponent(id)}`);
}

export function listProcurementPlanningItemGroups(params) {
  return fetchProcurement("GET", "/api/procurement/planning/item-groups", undefined, params);
}

export function createProcurementPlanningItemGroup(data) {
  return fetchProcurement("POST", "/api/procurement/planning/item-groups", data);
}

export function updateProcurementPlanningItemGroup(id, data) {
  return fetchProcurement("PUT", `/api/procurement/planning/item-groups/${encodeURIComponent(id)}`, data);
}

export function deleteProcurementPlanningItemGroup(id) {
  return fetchProcurement("DELETE", `/api/procurement/planning/item-groups/${encodeURIComponent(id)}`);
}

export function closeProcurementPlanningMonth(data) {
  return fetchProcurement("POST", "/api/procurement/planning/close", data);
}

export function getProcurementPlanningHistory(params) {
  return fetchProcurement("GET", "/api/procurement/planning/history", undefined, params);
}

// ── MTS Customer Plan (3-tab page) ─────────────────────────────────────────
// Responses deliberately carry no top-level `data` key (rows/prodshades/...),
// so fetchProcurement returns them unchanged — no shape-dependent unwrap
// (CLAUDE.md bug pattern #15).
export function getMtsPlanAccess(params) {
  return fetchProcurement("GET", "/api/procurement/mts-plan/access", undefined, params);
}

export function getMtsPlanEntryGrid(params) {
  return fetchProcurement("GET", "/api/procurement/mts-plan/entry-grid", undefined, params);
}

export function getMtsPlanHistory(params) {
  return fetchProcurement("GET", "/api/procurement/mts-plan/history", undefined, params);
}

export function saveMtsPlanBaseLines(data) {
  return fetchProcurement("POST", "/api/procurement/mts-plan/base-lines", data);
}

export function saveMtsPlanAddonLines(data) {
  return fetchProcurement("POST", "/api/procurement/mts-plan/addon-lines", data);
}

export function getMtsPlanStrokeSettings(params) {
  return fetchProcurement("GET", "/api/procurement/mts-plan/stroke-settings", undefined, params);
}

export function saveMtsPlanStrokeSetting(data) {
  return fetchProcurement("POST", "/api/procurement/mts-plan/stroke-settings", data);
}

export function saveMtsPlanProductionCompany(data) {
  return fetchProcurement("POST", "/api/procurement/mts-plan/production-company", data);
}

export function getMtsPlanReport(params) {
  return fetchProcurement("GET", "/api/procurement/mts-plan/report", undefined, params);
}

export function getMtsPlanningActuals(params) {
  return fetchProcurement("GET", "/api/procurement/mts-plan/actuals", undefined, params);
}

// Historical Operations Import (POTMP). The caller supplies source codes and
// rows only; the server resolves master records and enforces company scope.
export function dryRunHistoricalOperationsImport(data) {
  return fetchProcurement("POST", "/api/procurement/mts-plan/historical-import/dry-run", data);
}

export function commitHistoricalOperationsImport(data) {
  return fetchProcurement("POST", "/api/procurement/mts-plan/historical-import/commit", data);
}

// Historical procurement uses the same POTMP page and ACL, but its dedicated
// endpoint/contract keeps procurement records out of the Production/Dispatch
// actuals importer.
export function dryRunHistoricalProcurementImport(data) {
  return fetchProcurement("POST", "/api/procurement/historical-procurement-import/dry-run", data);
}

export function commitHistoricalProcurementImport(data) {
  return fetchProcurement("POST", "/api/procurement/historical-procurement-import/commit", data);
}

export function getHistoricalProcurementEvidence(params) {
  return fetchProcurement("GET", "/api/procurement/historical/procurement-evidence", undefined, params);
}

export function getMtsPlanProductGroups(params) {
  return fetchProcurement("GET", "/api/procurement/mts-plan/product-groups", undefined, params);
}

export function saveMtsPlanProductGroups(data) {
  return fetchProcurement("POST", "/api/procurement/mts-plan/product-groups", data);
}

export function listPTOs(params) {
  return fetchProcurement("GET", "/api/procurement/ptos", undefined, params);
}

export function getPTO(id) {
  return fetchProcurement("GET", `/api/procurement/ptos/${encodeURIComponent(id)}`);
}

export function createPTO(data) {
  return fetchProcurement("POST", "/api/procurement/ptos", data);
}

export function approvePTO(id) {
  return fetchProcurement("POST", `/api/procurement/ptos/${encodeURIComponent(id)}/approve`);
}

export function oneStepTransfer(id) {
  return fetchProcurement("POST", `/api/procurement/ptos/${encodeURIComponent(id)}/one-step`);
}

export function issueTransfer(id) {
  return fetchProcurement("POST", `/api/procurement/ptos/${encodeURIComponent(id)}/issue`);
}

export function receiveTransfer(id, data) {
  return fetchProcurement("POST", `/api/procurement/ptos/${encodeURIComponent(id)}/receive`, data);
}

export function cancelPTO(id, data) {
  return fetchProcurement("POST", `/api/procurement/ptos/${encodeURIComponent(id)}/cancel`, data);
}

// ── PO12 Tab 2 — Returnable Material Transfer (2026-10-05 lock) ──────────────────────

export function listTransferGroups() {
  return fetchProcurement("GET", "/api/procurement/transfer-groups");
}

export function upsertTransferGroup(data) {
  return fetchProcurement("POST", "/api/procurement/transfer-groups", data);
}

export function toggleTransferGroup(id, isActive) {
  return fetchProcurement("POST", `/api/procurement/transfer-groups/${encodeURIComponent(id)}/toggle`, { is_active: isActive });
}

export function listTransferGroupPartners(companyId) {
  return fetchProcurement("GET", "/api/procurement/transfer-groups/partners", undefined, { company_id: companyId });
}

export function createReturnableTransfer(data) {
  return fetchProcurement("POST", "/api/procurement/returnable-transfers", data);
}

export function listPendingReturnableTransfers(companyId) {
  return fetchProcurement("GET", "/api/procurement/returnable-transfers/pending", undefined, { company_id: companyId });
}

export function listOutgoingReturnableTransfers(companyId) {
  return fetchProcurement("GET", "/api/procurement/returnable-transfers/outgoing", undefined, { company_id: companyId });
}

export function reverseReturnableTransfer(id, data) {
  return fetchProcurement("POST", `/api/procurement/returnable-transfers/${encodeURIComponent(id)}/reverse`, data);
}

export function getReturnableTransfer(id) {
  return fetchProcurement("GET", `/api/procurement/returnable-transfers/${encodeURIComponent(id)}`);
}

export function receiveReturnableTransfer(id, data) {
  return fetchProcurement("POST", `/api/procurement/returnable-transfers/${encodeURIComponent(id)}/receive`, data);
}

export function listReturnableTransferLedger(params) {
  return fetchProcurement("GET", "/api/procurement/returnable-transfers/ledger", undefined, params);
}

export function getOutstandingReturnableBalance(companyA, companyB, materialId) {
  return fetchProcurement("GET", "/api/procurement/returnable-transfers/balance", undefined, {
    company_a: companyA, company_b: companyB, material_id: materialId,
  });
}

export function createReturnableSettlement(data) {
  return fetchProcurement("POST", "/api/procurement/returnable-transfers/settlements", data);
}

export function listReturnableSettlements(companyId) {
  return fetchProcurement("GET", "/api/procurement/returnable-transfers/settlements", undefined, { company_id: companyId });
}

export function slocTransfer(data) {
  return fetchProcurement("POST", "/api/procurement/sloc-transfer", data);
}

// PO12 (PTO) Phase C — Tab 1 Discrepancy List + CRCP Cost Component Entry +
// Settlement (Leg 2 Invoice). Design: PROCUREMENT-DESIGN-DOC.md.
export function listCrcpDiscrepancy(params) {
  return fetchProcurement("GET", "/api/procurement/crcp-discrepancy", undefined, params);
}

export function createCrcpCostComponent(data) {
  return fetchProcurement("POST", "/api/procurement/crcp-cost-components", data);
}

// "Bulk Component Map" -- shared page reached from both AC01's and PO12
// Tab 1's own button. Design: PROCUREMENT-DESIGN-DOC.md Point 3.5.8.
export function previewBulkComponentMap(data) {
  return fetchProcurement("POST", "/api/procurement/bulk-component-map/preview", data);
}

export function applyBulkComponentMap(data) {
  return fetchProcurement("POST", "/api/procurement/bulk-component-map/apply", data);
}

export function listBulkComponentMapChaOptions(companyId) {
  return fetchProcurement("GET", "/api/procurement/bulk-component-map/cha-options", undefined, { company_id: companyId });
}

export function listSettlementInvoices(params) {
  return fetchProcurement("GET", "/api/procurement/settlements", undefined, params);
}

export function listSettlementPending(params) {
  return fetchProcurement("GET", "/api/procurement/settlements/pending", undefined, params);
}

export function getSettlementByTallyInvoice(params) {
  return fetchProcurement("GET", "/api/procurement/settlements/lookup", undefined, params);
}

export function createSettlementInvoice(data) {
  return fetchProcurement("POST", "/api/procurement/settlements", data);
}

export function reverseSettlementInvoice(data) {
  return fetchProcurement("POST", "/api/procurement/settlements/reverse", data);
}

export function getSettlementPrintData(settlementInvoiceId) {
  return fetchProcurement("GET", `/api/procurement/settlements/${encodeURIComponent(settlementInvoiceId)}/print`);
}

export function listLandedCosts(params) {
  return fetchProcurement("GET", "/api/procurement/landed-costs", undefined, params);
}

export function getLandedCost(id) {
  return fetchProcurement("GET", `/api/procurement/landed-costs/${encodeURIComponent(id)}`);
}

export function createLandedCost(data) {
  return fetchProcurement("POST", "/api/procurement/landed-costs", data);
}

export function addLCLine(id, data) {
  return fetchProcurement("POST", `/api/procurement/landed-costs/${encodeURIComponent(id)}/lines`, data);
}

export function updateLCLine(id, lineId, data) {
  return fetchProcurement(
    "PUT",
    `/api/procurement/landed-costs/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`,
    data
  );
}

export function deleteLCLine(id, lineId) {
  return fetchProcurement(
    "DELETE",
    `/api/procurement/landed-costs/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`
  );
}

export function postLandedCost(id) {
  return fetchProcurement("POST", `/api/procurement/landed-costs/${encodeURIComponent(id)}/post`);
}

export function getLandedCostByGRN(grnId) {
  return fetchProcurement("GET", `/api/procurement/landed-costs/by-grn/${encodeURIComponent(grnId)}`);
}

export function listSalesOrders(params) {
  return fetchProcurement("GET", "/api/procurement/sales-orders", undefined, params);
}

export function listSalesReturns(params) {
  return fetchProcurement("GET", "/api/procurement/sales-returns", undefined, params);
}
export function createSalesReturn(data) {
  return fetchProcurement("POST", "/api/procurement/sales-returns", data);
}
export function listPendingSalesReturnInvoices(params) {
  return fetchProcurement("GET", "/api/procurement/sales-returns/pending-invoices", undefined, params);
}
export function saveSalesReturnInvoiceDetail(data) {
  return fetchProcurement("POST", "/api/procurement/sales-returns/invoice-detail", data);
}
export function listSalesReturnBatchOptions(params) {
  return fetchProcurement("GET", "/api/procurement/sales-returns/batch-options", undefined, params);
}
export function resolveSalesReturnPackingOrderOptions(params) {
  return fetchProcurement("GET", "/api/procurement/sales-returns/packing-order-options", undefined, params);
}
export function listSalesReturnRepackSkuOptions(params) {
  return fetchProcurement("GET", "/api/procurement/sales-returns/repack-sku-options", undefined, params);
}
export function listPendingSalesReturnStrokes(params) {
  return fetchProcurement("GET", "/api/procurement/sales-returns/pending-strokes", undefined, params);
}
export function listPendingSalesReturnGenealogy(params) {
  const suffix = params?.kind === "PROCESS" ? "pending-process-entries" : "pending-packing-entries";
  return fetchProcurement("GET", `/api/procurement/sales-returns/${suffix}`, undefined, params);
}
export function listSalesReturnStrokeCheckOptions(params) {
  return fetchProcurement("GET", "/api/procurement/sales-returns/stroke-check-options", undefined, params);
}
export function resolveSalesReturnProdshade(params) {
  return fetchProcurement("GET", "/api/procurement/sales-returns/prodshade", undefined, params);
}

export function getSalesOrder(id) {
  return fetchProcurement("GET", `/api/procurement/sales-orders/${encodeURIComponent(id)}`);
}

export function createSalesOrder(data) {
  return fetchProcurement("POST", "/api/procurement/sales-orders", data);
}

// SO01 unified RM/PM/INT/SFG/FG redesign — feasibility §133.7-§133.11.
export function createSalesOrderUnified(data) {
  return fetchProcurement("POST", "/api/procurement/sales-orders-v2", data);
}
export function updateSalesOrderUnified(id, data) {
  return fetchProcurement("PUT", `/api/procurement/sales-orders-v2/${encodeURIComponent(id)}`, data);
}
export function cancelSalesOrderUnified(id, data) {
  return fetchProcurement("POST", `/api/procurement/sales-orders-v2/${encodeURIComponent(id)}/cancel`, data);
}
export function closeSalesOrderUnified(id, data) {
  return fetchProcurement("POST", `/api/procurement/sales-orders-v2/${encodeURIComponent(id)}/close`, data);
}

// §4 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — SO01 MTS Excel Upload.
export function listDraftExcelUploadSalesOrders(params) {
  return fetchProcurement("GET", "/api/procurement/sales-orders/draft-excel-upload", undefined, params);
}
export function reviewSoExcelUploadBatch(data) {
  return fetchProcurement("POST", "/api/procurement/sales-orders/excel-upload/review", data);
}
export function submitSoExcelUploadBatch(data) {
  return fetchProcurement("POST", "/api/procurement/sales-orders/excel-upload/submit", data);
}

// SO Map (SO01 Tab 2) — feasibility §133.9.
export function listSoForMap(params) {
  return fetchProcurement("GET", "/api/procurement/so-map/so-list", undefined, params);
}
export function getSoMapStatus(soId) {
  return fetchProcurement("GET", `/api/procurement/so-map/${encodeURIComponent(soId)}/status`);
}
export function listMtsFoForSo(soId) {
  return fetchProcurement("GET", `/api/procurement/so-map/${encodeURIComponent(soId)}/mts-fo-list`);
}
export function listMtsFoForCompany(companyId) {
  return fetchProcurement("GET", "/api/procurement/so-map/mts-fo-list", undefined, { company_id: companyId });
}
export function listFoOptionsForSo(soId) {
  return fetchProcurement("GET", "/api/procurement/so-map/fo-options", undefined, { so_id: soId });
}
export function listCustomerAddressesForSo(soId) {
  return fetchProcurement("GET", "/api/procurement/so-map/address-options", undefined, { so_id: soId });
}
export function mapSoLineToFo(data) {
  return fetchProcurement("POST", "/api/procurement/so-map/map-fo", data);
}
export function mapSoLineToCustomerAddress(data) {
  return fetchProcurement("POST", "/api/procurement/so-map/map-address", data);
}
export function mapSoLineToDepot(data) {
  return fetchProcurement("POST", "/api/procurement/so-map/map-depot", data);
}
export function saveSoMapGroup(data) {
  return fetchProcurement("POST", "/api/procurement/so-map/save-group", data);
}
// §6 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — "Bulk DD SO Map" additive flow,
// VDC-only, same PROC_SO_LIST/EDIT resource as the rest of SO Map.
export function previewSoMapBulkUpload(data) {
  return fetchProcurement("POST", "/api/procurement/so-map/bulk/preview", data);
}
export function createMissingGstCustomersForSoMap(data) {
  return fetchProcurement("POST", "/api/procurement/so-map/bulk/create-missing-gst-customers", data);
}
export function saveSoMapBulkGroups(data) {
  return fetchProcurement("POST", "/api/procurement/so-map/bulk/save-groups", data);
}
export function releaseSoMapGroup(groupId) {
  return fetchProcurement("POST", `/api/procurement/so-map/groups/${encodeURIComponent(groupId)}/release`);
}
export function reviseMtsFoNumber(groupId, revisedFoNumber) {
  return fetchProcurement("POST", `/api/procurement/so-map/groups/${encodeURIComponent(groupId)}/revise-fo`, { revised_fo_number: revisedFoNumber });
}
export function unmapSoAllocation(allocationId) {
  return fetchProcurement("POST", `/api/procurement/so-map/${encodeURIComponent(allocationId)}/unmap`);
}

export function updateSalesOrder(id, data) {
  return fetchProcurement("PUT", `/api/procurement/sales-orders/${encodeURIComponent(id)}`, data);
}

export function updateSalesOrderLines(id, data) {
  return fetchProcurement("PATCH", `/api/procurement/sales-orders/${encodeURIComponent(id)}/lines`, data);
}

// §113 Stage 2 — Delivery Order (shared by SO + STO)
export function listDeliveryOrders(params) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders", undefined, params);
}

export function getDeliveryOrder(id) {
  return fetchProcurement("GET", `/api/procurement/delivery-orders/${encodeURIComponent(id)}`);
}

export function createDeliveryOrder(data) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders", data);
}

export function cancelDeliveryOrder(id, data) {
  return fetchProcurement("POST", `/api/procurement/delivery-orders/${encodeURIComponent(id)}/cancel`, data);
}

export function listDOSourceDocuments(params) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders/source-documents", undefined, params);
}

export function listDOSourceLines(params) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders/source-lines", undefined, params);
}

export function listDOStorageLocationOptions(params) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders/storage-locations", undefined, params);
}

// §133.12 unified multi-source DO redesign.
export function listDoAddSoOptions(soId) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/add-so-options", undefined, { so_id: soId });
}
export function listDoAddStoOptions(stoId) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/add-sto-options", undefined, { sto_id: stoId });
}
export function listDoStorageOptions(params) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/storage-options", undefined, params);
}
export function createDeliveryOrderUnified(data) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2", data);
}
// The normal SO03 screen always enters through this additive dispatcher. It
// delegates normal documents to the live create handler and selects the DD
// invoice-now/PGI-later contract only from the persisted source SO marker.
export function createDeliveryOrderDispatchAware(data) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/direct-dispatch", data);
}
export function updateDeliveryOrderUnified(id, data) {
  return fetchProcurement("PUT", `/api/procurement/delivery-orders-v2/${encodeURIComponent(id)}`, data);
}
export function getDeliveryOrderUnified(id) {
  return fetchProcurement("GET", `/api/procurement/delivery-orders-v2/${encodeURIComponent(id)}`);
}

// §6 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) -- "Bulk DO Upload", additive to
// SO03 (DOListPage.jsx). Both drive the existing createDeliveryOrderUnified
// path internally -- see do_bulk.handlers.ts's own header note.
export function previewDoBulkUpload(data) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/bulk/preview", data);
}
export function saveDoBulkUpload(data) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/bulk/save", data);
}
export function getDoBulkSubmissionStatus(params) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/bulk/submission-status", undefined, params);
}
export function findDoByFoNumber(params) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/bulk/find-by-fo", undefined, params);
}
export function editTransporterDetails(data) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/bulk/edit-transporter", data);
}
export function lookupAplInvoiceCase(params) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/apl-invoice-case", undefined, params);
}
export function saveAplInvoiceCase(data) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/apl-invoice-case", data);
}
export function cancelAplInvoiceCase(data) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/apl-invoice-case/cancel", data);
}
export function listBulkPostingQueue(companyId) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/bulk/posting", undefined, { company_id: companyId });
}
export function bulkPostDeliveryOrders(dcIds) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/bulk/post", { dc_ids: dcIds });
}
export function bulkPostingCorrections(companyId, rows, apply) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/bulk/posting/corrections", { company_id: companyId, rows, apply: apply === true });
}
export function listScheduledDdInvoiceCancellation(companyId) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/bulk/scheduled-invoice-cancellation", undefined, { company_id: companyId });
}
export function postScheduledDdInvoiceCancellation(companyId, dcIds, reason) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/bulk/scheduled-invoice-cancellation/post", { company_id: companyId, dc_ids: dcIds, reason });
}
export function listVdcTruckDispatchPending(companyId) {
  return fetchProcurement("GET", "/api/procurement/delivery-orders-v2/bulk/vdc-truck-dispatch", undefined, { company_id: companyId });
}
export function postVdcTruckDispatch(rows) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/bulk/vdc-truck-dispatch/post", { rows });
}
export function checkVdcTruckDispatchUpload(companyId, foNumbers, dcNumbers) {
  return fetchProcurement("POST", "/api/procurement/delivery-orders-v2/bulk/vdc-truck-dispatch/check", { company_id: companyId, fo_numbers: foNumbers, dc_numbers: dcNumbers });
}

// §133.13 -- IBN-driven multi-invoice preview + post, per DO.
export function previewInvoiceGroups(dcId) {
  return fetchProcurement("GET", `/api/procurement/delivery-orders-v2/${encodeURIComponent(dcId)}/invoice-groups`);
}
export function postPgiInvoiceGroups(dcId, data) {
  return fetchProcurement("POST", `/api/procurement/delivery-orders-v2/${encodeURIComponent(dcId)}/pgi-invoice-groups`, data);
}
export function createDdInvoiceOnly(dcId, data) {
  return fetchProcurement("POST", `/api/procurement/delivery-orders-v2/${encodeURIComponent(dcId)}/vdc-invoice-only`, data);
}
export function postDdInvoicePgi(invoiceId) {
  return fetchProcurement("POST", `/api/procurement/sales-invoices/${encodeURIComponent(invoiceId)}/vdc-pgi-only`, {});
}
export function cancelPgiInvoiceGroups(dcId, data) {
  return fetchProcurement("POST", `/api/procurement/delivery-orders-v2/${encodeURIComponent(dcId)}/cancel-invoice-groups`, data);
}
export function amendDeliveryOrderDispatchDetails(dcId, data) {
  return fetchProcurement("POST", `/api/procurement/delivery-orders-v2/${encodeURIComponent(dcId)}/amend-dispatch-details`, data);
}
export function listAdditionalCostCategories() {
  return fetchProcurement("GET", "/api/procurement/additional-cost-categories");
}
export function createAdditionalCostCategory(data) {
  return fetchProcurement("POST", "/api/procurement/additional-cost-categories", data);
}

export function cancelSalesOrder(id, data) {
  return fetchProcurement("POST", `/api/procurement/sales-orders/${encodeURIComponent(id)}/cancel`, data);
}

export function issueSOStock(id, data) {
  return fetchProcurement("POST", `/api/procurement/sales-orders/${encodeURIComponent(id)}/issue`, data);
}

export function knockOffSOLine(id, lineId, data) {
  return fetchProcurement(
    "POST",
    `/api/procurement/sales-orders/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}/knock-off`,
    data
  );
}

export function listSalesInvoices(params) {
  return fetchProcurement("GET", "/api/procurement/sales-invoices", undefined, params);
}

export function getDispatchReport(params) {
  return fetchProcurement("GET", "/api/procurement/dispatch-report", undefined, params);
}

export function getPoStatusReport(params) {
  return fetchProcurement("GET", "/api/procurement/po-status-report", undefined, params);
}

export function getPoItemStockReport(params) {
  return fetchProcurement("GET", "/api/procurement/po-item-stock-report", undefined, params);
}

export function getGrnReceivingReport(params) {
  return fetchProcurement("GET", "/api/procurement/grn-receiving-report", undefined, params);
}

export function getFgMovementReport(params) {
  return fetchProcurement("GET", "/api/procurement/fg-movement-report", undefined, params);
}

export function getFgMovementPlaces(params) {
  return fetchProcurement("GET", "/api/procurement/fg-movement-report/places", undefined, params);
}

export function getFgMovementOptions(params) {
  return fetchProcurement("GET", "/api/procurement/fg-movement-report/options", undefined, params);
}

// AC09 -- Batch Costing Report
export function getBatchCostingReport(params) {
  return fetchProcurement("GET", "/api/procurement/batch-costing-report", undefined, params);
}

// AC10 -- Reco Data
export function getRecoData(params) {
  return fetchProcurement("GET", "/api/procurement/reco-data", undefined, params);
}

// AC08 -- Manual Costing Rate Entry
export function listManualCostingRows(params) {
  return fetchProcurement("GET", "/api/procurement/manual-costing-rows", undefined, params);
}
export function getManualCostingRow(soLineId, params) {
  return fetchProcurement("GET", `/api/procurement/manual-costing-rows/${encodeURIComponent(soLineId)}`, undefined, params);
}
export function saveManualCostingRates(soLineId, data) {
  return fetchProcurement("POST", `/api/procurement/manual-costing-rows/${encodeURIComponent(soLineId)}/rates`, data);
}

export function getSalesInvoice(id) {
  return fetchProcurement("GET", `/api/procurement/sales-invoices/${encodeURIComponent(id)}`);
}

export function createSalesInvoice(data) {
  return fetchProcurement("POST", "/api/procurement/sales-invoices", data);
}

export function postSalesInvoice(id) {
  return fetchProcurement("POST", `/api/procurement/sales-invoices/${encodeURIComponent(id)}/post`);
}

export function createPgiInvoice(data) {
  return fetchProcurement("POST", "/api/procurement/sales-invoices/pgi", data);
}

export function reverseSalesInvoice(id, data) {
  return fetchProcurement("POST", `/api/procurement/sales-invoices/${encodeURIComponent(id)}/reverse`, data);
}

export function listGlobalNumberSeries() {
  return fetchProcurement("GET", "/api/procurement/number-series/global");
}

export function updateGlobalStartingNumber(docType, data) {
  return fetchProcurement("PATCH", `/api/procurement/number-series/global/${encodeURIComponent(docType)}`, data);
}

export function listCompanyNumberSeries(params) {
  return fetchProcurement("GET", "/api/procurement/number-series/company", undefined, params);
}

export function createCompanyNumberSeries(data) {
  return fetchProcurement("POST", "/api/procurement/number-series/company", data);
}

export function listCompanyCounters(companyId, docType) {
  return fetchProcurement(
    "GET",
    `/api/procurement/number-series/company/${encodeURIComponent(companyId)}/${encodeURIComponent(docType)}/counters`
  );
}

export function createCompanyCounter(companyId, docType, data) {
  return fetchProcurement(
    "POST",
    `/api/procurement/number-series/company/${encodeURIComponent(companyId)}/${encodeURIComponent(docType)}/counters`,
    data
  );
}

export function listOpeningStockDocuments(params) {
  return fetchProcurement("GET", "/api/procurement/opening-stock", undefined, params);
}

export function createOpeningStockDocument(data) {
  return fetchProcurement("POST", "/api/procurement/opening-stock", data);
}

export function getOpeningStockDocument(id) {
  return fetchProcurement("GET", `/api/procurement/opening-stock/${encodeURIComponent(id)}`);
}

export function getOpeningStockDocumentByNumber(documentNumber) {
  return fetchProcurement("GET", "/api/procurement/opening-stock/by-number", undefined, {
    document_number: documentNumber,
  });
}

export function addOpeningStockLine(id, data) {
  return fetchProcurement("POST", `/api/procurement/opening-stock/${encodeURIComponent(id)}/lines`, data);
}

export function batchUpdateOpeningStockLines(id, data) {
  return fetchProcurement("PUT", `/api/procurement/opening-stock/${encodeURIComponent(id)}/lines/batch`, data);
}

export function updateOpeningStockLine(id, lineId, data) {
  return fetchProcurement(
    "PUT",
    `/api/procurement/opening-stock/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`,
    data
  );
}

export function removeOpeningStockLine(id, lineId) {
  return fetchProcurement(
    "DELETE",
    `/api/procurement/opening-stock/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`
  );
}

export function submitOpeningStockDocument(id) {
  return fetchProcurement("POST", `/api/procurement/opening-stock/${encodeURIComponent(id)}/submit`);
}

export function approveOpeningStockDocument(id) {
  return fetchProcurement("POST", `/api/procurement/opening-stock/${encodeURIComponent(id)}/approve`);
}

export function postOpeningStockDocument(id) {
  return fetchProcurement("POST", `/api/procurement/opening-stock/${encodeURIComponent(id)}/post`);
}

// One-time correction of GRNs posted against GST-inclusive POs: { apply?, material_id?, reason? }. Returns the whole payload
// ({ data: ... } is unwrapped by fetchProcurement to the inner object here, which has no `total`).
export function grnGstInclusiveBackfill(payload) {
  return fetchProcurement("POST", "/api/procurement/grn-gst-inclusive-backfill", payload);
}

export function grnGstInclusiveBackfillJob(jobId) {
  return fetchProcurement("GET", "/api/procurement/grn-gst-inclusive-backfill/job", undefined, { job_id: jobId });
}

export function recalculateValuation(data) {
  return fetchProcurement("POST", "/api/procurement/opening-stock/recalculate-valuation", data);
}

export function listPIDocuments(params) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory", undefined, params);
}

export function createPIDocument(data) {
  return fetchProcurement("POST", "/api/procurement/physical-inventory", data);
}

export function getPIDocument(id) {
  return fetchProcurement("GET", `/api/procurement/physical-inventory/${encodeURIComponent(id)}`);
}

export function getPICountWorkspace(id) {
  return fetchProcurement("GET", `/api/procurement/physical-inventory/${encodeURIComponent(id)}/count-workspace`);
}

export function getPIRecountWorkspace(id) {
  return fetchProcurement("GET", `/api/procurement/physical-inventory/${encodeURIComponent(id)}/recount-workspace`);
}

// MI04/MI05 standalone entry — resolves a typed PID number to its id/company/status before
// Page 1 hands off to Page 2. §MI04-MI05-sidebar-restore.
export function resolvePIDByNumber(documentNumber) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-resolve", undefined, { document_number: documentNumber });
}

export function resolvePIDByNumberForCount(documentNumber) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-resolve-count", undefined, { document_number: documentNumber });
}

export function resolvePIDByNumberForRecount(documentNumber) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-resolve-recount", undefined, { document_number: documentNumber });
}

export function addPIItem(id, data) {
  return fetchProcurement("POST", `/api/procurement/physical-inventory/${encodeURIComponent(id)}/items`, data);
}

// MI04 (IN08) — blind first-pass count entry, OPEN-only.
export function enterPICount(id, itemId, data) {
  return fetchProcurement(
    "PUT",
    `/api/procurement/physical-inventory/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/count`,
    data
  );
}

// MI05 (IN09) — Change Count, COUNTED-only. §MI04-MI05-split-2026-08-14.
export function changePICount(id, itemId, data) {
  return fetchProcurement(
    "PUT",
    `/api/procurement/physical-inventory/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/change-count`,
    data
  );
}

export function requestPIRecount(id, itemId) {
  return fetchProcurement(
    "POST",
    `/api/procurement/physical-inventory/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/recount`
  );
}

// itemIds — the selected batch (§MI07-batch-2026-08-14) — required, non-empty.
// recoItemIds — §119.14.1 opt-in subset of itemIds whose batch-tracked SFG/FG
// reco (RM/PM/INT) should be proportionally adjusted; everything else posts
// 701/702 against the SFG/FG stock only.
export function postPIDifferences(id, itemIds, recoItemIds = []) {
  return fetchProcurement("POST", `/api/procurement/physical-inventory/${encodeURIComponent(id)}/post`, { item_ids: itemIds, reco_item_ids: recoItemIds });
}

// §119.11 MI02 — item remove / document cancel.
export function removePIItem(id, itemId) {
  return fetchProcurement("DELETE", `/api/procurement/physical-inventory/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}`);
}

export function cancelPIDocument(id, reason) {
  return fetchProcurement("POST", `/api/procurement/physical-inventory/${encodeURIComponent(id)}/cancel`, { reason });
}

// §119.6 — Submit for Approval / Reopen state-machine actions.
export function submitPIDForApproval(id) {
  return fetchProcurement("POST", `/api/procurement/physical-inventory/${encodeURIComponent(id)}/submit`);
}

export function reopenPIDocument(id, reason) {
  return fetchProcurement("POST", `/api/procurement/physical-inventory/${encodeURIComponent(id)}/reopen`, { reason });
}

// §119.15 — MI20 difference report (IN07), standalone.
export function listPIDifferences(params) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-differences", undefined, params);
}

// §Q6-2026-09-29 — MI20's own Document Number / Batch Number typeahead search, backing its
// MultiValueFilterField pickers (same shape as searchStockLedgerBatchNumbers/
// searchStockLedgerPackingPoNumbers in stock_reports.handlers.ts).
export function searchPIDocumentNumbers(params) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-differences/search-document-numbers", undefined, params);
}
export function searchPIBatchNumbers(params) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-differences/search-batch-numbers", undefined, params);
}

// §119.12 — Create page (ITEM_WISE) material-location breakdown preview.
export function getPIMaterialLocationBreakdown(params) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-material-locations", undefined, params);
}

export function listLocationTransferRequests(params) {
  return fetchProcurement("GET", "/api/procurement/location-transfer-requests", undefined, params);
}

export function createLocationTransferRequest(data) {
  return fetchProcurement("POST", "/api/procurement/location-transfer-requests", data);
}

export function getLocationTransferRequest(id) {
  return fetchProcurement("GET", `/api/procurement/location-transfer-requests/${encodeURIComponent(id)}`);
}

export function updateLocationTransferRequest(id, data) {
  return fetchProcurement("PUT", `/api/procurement/location-transfer-requests/${encodeURIComponent(id)}`, data);
}

export function cancelLocationTransferRequest(id, reason) {
  return fetchProcurement("POST", `/api/procurement/location-transfer-requests/${encodeURIComponent(id)}/cancel`, { reason });
}

export function getLocationTransferWorkbench(requestId) {
  return fetchProcurement("GET", "/api/procurement/location-transfer-workbench", undefined, { request_id: requestId });
}

export function getLocationTransferWorkbenchByNumber(params) {
  return fetchProcurement("GET", "/api/procurement/location-transfer-workbench", undefined, params);
}

export function previewLocationTransferAvailability(data) {
  return fetchProcurement("POST", "/api/procurement/location-transfer-availability-preview", data);
}

export function postLocationTransfer(data) {
  return fetchProcurement("POST", "/api/procurement/location-transfer-postings", data);
}

export function reverseLocationTransferPosting(postingId, remarks) {
  return fetchProcurement("POST", `/api/procurement/location-transfer-postings/${encodeURIComponent(postingId)}/reverse`, { remarks });
}

// §138.13/§138.13.1 -- IN11's "Distribute to Machine" drawer.
export function listUnassignedMachineStock(companyId) {
  return fetchProcurement("GET", "/api/procurement/machine-distribution/unassigned", undefined, { company_id: companyId });
}

export function postMachineDistribution(data) {
  return fetchProcurement("POST", "/api/procurement/machine-distribution/assign", data);
}

export function getMachineReleaseAvailability(params) {
  return fetchProcurement("GET", "/api/procurement/machine-distribution/release-availability", undefined, params);
}

export function postMachineRelease(data) {
  return fetchProcurement("POST", "/api/procurement/machine-distribution/release", data);
}

export function getStockLedgerReport(params) {
  return fetchProcurement("GET", "/api/procurement/stock-ledger", undefined, params);
}

export function getStockLedgerMachineWise(params) {
  return fetchProcurement("GET", "/api/procurement/stock-ledger/machine-wise", undefined, params);
}

export function listStockLedgerMovementTypes() {
  return fetchProcurement("GET", "/api/procurement/stock-ledger/movement-types");
}

export function searchStockLedgerBatchNumbers(params) {
  return fetchProcurement("GET", "/api/procurement/stock-ledger/batch-search", undefined, params);
}

export function searchStockLedgerPackingPoNumbers(params) {
  return fetchProcurement("GET", "/api/procurement/stock-ledger/po-search", undefined, params);
}

// PO22 column layouts (owner 2026-10-28): same storage, gated by the PO22 Requirement right; report codes start with PO22.
export function listMtsReportLayouts(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/layouts", undefined, params);
}

export function createMtsReportLayout(payload) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/layouts", payload);
}

export function updateMtsReportLayout(id, payload) {
  return fetchProcurement("PATCH", `/api/procurement/mts-requirement/layouts/${encodeURIComponent(id)}`, payload);
}

export function deleteMtsReportLayout(id) {
  return fetchProcurement("DELETE", `/api/procurement/mts-requirement/layouts/${encodeURIComponent(id)}`);
}

export function setDefaultMtsReportLayout(id) {
  return fetchProcurement("POST", `/api/procurement/mts-requirement/layouts/${encodeURIComponent(id)}/set-default`);
}

export function listReportLayouts(params) {
  return fetchProcurement("GET", "/api/procurement/report-layouts", undefined, params);
}

export function createReportLayout(payload) {
  return fetchProcurement("POST", "/api/procurement/report-layouts", payload);
}

export function updateReportLayout(id, payload) {
  return fetchProcurement("PATCH", `/api/procurement/report-layouts/${encodeURIComponent(id)}`, payload);
}

export function deleteReportLayout(id) {
  return fetchProcurement("DELETE", `/api/procurement/report-layouts/${encodeURIComponent(id)}`);
}

export function setDefaultReportLayout(id) {
  return fetchProcurement("POST", `/api/procurement/report-layouts/${encodeURIComponent(id)}/set-default`);
}

export function getCurrentStock(params) {
  return fetchProcurement("GET", "/api/procurement/current-stock", undefined, params);
}

export function getCurrentStockMachineWise(params) {
  return fetchProcurement("GET", "/api/procurement/current-stock/machine-wise", undefined, params);
}

export function searchCurrentStockBatchNumbers(params) {
  return fetchProcurement("GET", "/api/procurement/current-stock/batch-search", undefined, params);
}

export function searchCurrentStockPackingPoNumbers(params) {
  return fetchProcurement("GET", "/api/procurement/current-stock/po-search", undefined, params);
}

export function getStockValuation(params) {
  return fetchProcurement("GET", "/api/procurement/stock-valuation", undefined, params);
}

export function getStockHistory(params) {
  return fetchProcurement("GET", "/api/procurement/stock-history", undefined, params);
}

export function getStockHistoryMachineWise(params) {
  return fetchProcurement("GET", "/api/procurement/stock-history/machine-wise", undefined, params);
}

export function listReservations(params) {
  return fetchProcurement("GET", "/api/procurement/reservations", undefined, params);
}

export function getStockStatusChangeBalance(params) {
  return fetchProcurement("GET", "/api/procurement/stock-status-change/balance", undefined, params);
}

export function postStockStatusChange(payload) {
  return fetchProcurement("POST", "/api/procurement/stock-status-change/postings", payload);
}

export function listStockStatusChangePostings(params) {
  return fetchProcurement("GET", "/api/procurement/stock-status-change/postings", undefined, params);
}

export function approveStockStatusChangePosting(postingId) {
  return fetchProcurement("POST", `/api/procurement/stock-status-change/postings/${encodeURIComponent(postingId)}/approve`);
}

export function reverseStockStatusChangePosting(postingId, reason) {
  return fetchProcurement("POST", `/api/procurement/stock-status-change/postings/${encodeURIComponent(postingId)}/reverse`, { reason });
}

export function getDocumentFlow(params) {
  return fetchProcurement("GET", "/api/procurement/document-flow", undefined, params);
}

export function lookupPrintGroup(groupNumber) {
  return fetchProcurement("GET", "/api/procurement/print-groups", undefined, { group_number: groupNumber });
}

export function listPrintGroups(params) {
  return fetchProcurement("GET", "/api/procurement/print-groups", undefined, params);
}

export function createPrintLog(payload) {
  return fetchProcurement("POST", "/api/procurement/print-groups/log", payload);
}

// PO22 MTS Requirement (Requirement Report + Material Settings). Responses are
// plain objects without a `data`/`pagination` key, so read `.rows` directly.
export function getMtsRequirementAccess(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/access", undefined, params);
}

// PO25 Material Requirement by Group. Both responses are plain objects (no `data`/`total` key), returned as-is.
export function getMaterialReqOptions(params) {
  return fetchProcurement("GET", "/api/procurement/material-requirement-by-group/options", undefined, params);
}

export function postMaterialReqReport(body) {
  return fetchProcurement("POST", "/api/procurement/material-requirement-by-group/report", body);
}

export function getMtsRequirementReport(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/report", undefined, params);
}

export function getMtsRequirementPolicies(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/policies", undefined, params);
}

export function getMtsRequirementPolicyHistory(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/policy-history", undefined, params);
}

export function getMtsGroupUsageOrder(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/group-usage-order", undefined, params);
}

export function saveMtsGroupUsageOrder(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/group-usage-order", data);
}

export function getMtsGroupPolicy(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/group-policy", undefined, params);
}

export function saveMtsGroupPolicy(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/group-policy", data);
}

export function saveMtsRequirementPolicies(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/policies", data);
}

// PO22 cost settings (owner decisions D10/D11). Plain objects: read `.rows`.
export function getMtsFxRates(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/fx-rates", undefined, params);
}

export function saveMtsFxRate(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/fx-rates", data);
}

export function getMtsFinanceSettings(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/finance-settings", undefined, params);
}

export function getMtsRescheduleWindow(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/reschedule-window", undefined, params);
}

export function saveMtsRescheduleWindow(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/reschedule-window", data);
}

export function saveMtsFinanceSetting(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/finance-settings", data);
}

export function getMtsPlanning(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/planning", undefined, params);
}

export function saveMtsPlanningRun(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/planning/runs", data);
}

export function listMtsPlanningRuns(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/planning/runs", undefined, params);
}

export function getMtsPlanningRun(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/planning/run", undefined, params);
}

export function explainMtsPlanning(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/planning/ai-explain", data);
}

// PO22 P1 item / family plan (~6 months) and planning-side rescheduled ETA (CSN Tracker untouched).
export function getMtsItemPlan(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/item-plan", undefined, params);
}

export function getMtsItemPlanOtherCompanies(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/item-plan/other-companies", undefined, params);
}

// PO22 P4: the user's plan edits (versions) and the Engine + AI review.
export function saveMtsItemPlanScenario(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/item-plan/scenario", data);
}

export function listMtsItemPlanScenarios(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/item-plan/scenarios", undefined, params);
}

export function reviewMtsItemPlanWithAi(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/item-plan/ai-review", data);
}

// Owner 2026-10-21: Rolling Plan export data, one company per call.
export function getMtsRollingPlan(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/rolling-plan", undefined, params);
}

// Owner 2026-10-21: previews — nothing is saved.
export function simulateMtsItemPlan(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/item-plan/simulate", data);
}

export function whatIfMtsItemPlanTarget(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/item-plan/what-if-target", data);
}

export function previewMtsPlanningReschedule(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/planning/reschedule-preview", data);
}

export function saveMtsInboundReschedule(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/inbound-reschedule", data);
}

// PO22 optimizer six-month new-buy selection (Phase 3B endpoints).
export function getMtsOptimizerSelections(params) {
  return fetchProcurement("GET", "/api/procurement/mts-optimizer/selections", undefined, params);
}

export function saveMtsOptimizerSelections(data) {
  return fetchProcurement("POST", "/api/procurement/mts-optimizer/selections", data);
}

export function getMtsLocationPolicy(params) {
  return fetchProcurement("GET", "/api/procurement/mts-requirement/location-policy", undefined, params);
}

export function saveMtsLocationPolicy(data) {
  return fetchProcurement("POST", "/api/procurement/mts-requirement/location-policy", data);
}

// §149 — IN08 "Download Count Sheet". Neither response has a `data` key, so both arrive as-is.
export function listPICountSheetLocations() {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-count-sheet/locations");
}

export function getPICountSheet(params) {
  return fetchProcurement("GET", "/api/procurement/physical-inventory-count-sheet", null, params);
}
