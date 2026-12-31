/*
 * File-ID: 16.2.2
 * File-Path: supabase/functions/api/_routes/procurement.routes.ts
 * Gate: 16.2
 * Phase: 16
 * Domain: PROCUREMENT
 * Purpose: Dispatch purchase order backend routes under /api/procurement/.
 * Authority: Backend
 */

import type { ContextResolution } from "../_pipeline/context.ts";
import type { SessionResolution } from "../_pipeline/session.ts";
import {
  confirmDispatchQtyAdjustmentHandler,
  createSubCSNHandler,
  createTrackerLayoutHandler,
  deleteTrackerLayoutHandler,
  deleteSubCSNHandler,
  getAllAlertCountsHandler,
  getCSNHandler,
  getLCAlertCountHandler,
  getLCAlertListHandler,
  getTrackerHandler,
  getCsnTrackerCapabilityHandler,
  getVesselBookingAlertCountHandler,
  getVesselBookingAlertListHandler,
  inlineUpdateCSNHandler,
  listAvailableSubCsnsForStoHandler,
  listCsnFieldHistoryHandler,
  listCSNsHandler,
  listTrackerLayoutsHandler,
  previewDispatchQtyAdjustmentHandler,
  transitionCSNHoldHandler,
  updateCSNHandler,
} from "../_core/procurement/csn.handlers.ts";
import {
  createDeductionTypeHandler,
  getAC01GRNHandler,
  listAC01GRNsHandler,
  listDeductionTypesHandler,
  saveAC01GRNCostHandler,
} from "../_core/procurement/ac01.handlers.ts";
import {
  createGateEntryHandler,
  createGateExitInboundHandler,
  gateReportHandler,
  getGateEntryByNumberHandler,
  getGateEntryHandler,
  getGateExitInboundHandler,
  listGateEntriesHandler,
  getGePersonNameContextHandler,
  listOpenCSNsForGEHandler,
  listOpenPOsForGEHandler,
  listOpenSTOsForGEHandler,
  pruneGateEntryHandler,
  updateGateEntryHandler,
} from "../_core/procurement/gate_entry.handlers.ts";
import {
  checkExistingGrnInvoiceHandler,
  createAndPostGRNFromLineHandler,
  createGRNDraftHandler,
  getGELinesForGRNHandler,
  getGRNHandler,
  getMaterialVendorDocNamesHandler,
  listGRNsHandler,
  getGrnReportHandler,
  listGrnInvoiceMappingCandidatesHandler,
  mapGrnInvoiceHandler,
  postGRNHandler,
  reverseGRNHandler,
  splitGrnHandler,
  unmapGrnInvoiceHandler,
  updateGRNDraftHandler,
} from "../_core/procurement/grn.handlers.ts";
import {
  closeProcurementPlanningMonthHandler,
  createPlanningItemGroupHandler,
  createPlanningSlocGroupHandler,
  deletePlanningItemGroupHandler,
  deletePlanningSlocGroupHandler,
  getProcurementPlanningHandler,
  getProcurementPlanningHistoryHandler,
  listPlanningItemGroupsHandler,
  listPlanningSlocGroupsHandler,
  updatePlanningItemGroupHandler,
  updatePlanningSlocGroupHandler,
  upsertProcurementPlanningLinesHandler,
} from "../_core/procurement/planning.handlers.ts";
import {
  commitHistoricalImportHandler,
  dryRunHistoricalImportHandler,
  getMtsPlanningActualsHandler,
} from "../_core/procurement/historical_operations.handlers.ts";
import { getHistoricalLeadTimesHandler, getHistoricalProcurementEvidenceHandler, historicalProcurementImportHandler } from "../_core/procurement/historical_procurement.handlers.ts";
import {
  getMtsPlanAccessHandler,
  getMtsPlanEntryGridHandler,
  getMtsPlanHistoryHandler,
  getMtsPlanProductGroupsHandler,
  getMtsPlanProductionCompanyHandler,
  getMtsPlanReportHandler,
  getMtsPlanStrokeSettingsHandler,
  saveMtsPlanAddonLinesHandler,
  saveMtsPlanBaseLinesHandler,
  saveMtsPlanProductGroupsHandler,
  saveMtsPlanProductionCompanyHandler,
  saveMtsPlanStrokeSettingHandler,
} from "../_core/procurement/mts_customer_plan.handlers.ts";
import {
  getMtsRequirementAccessHandler,
  getMtsRequirementPoliciesHandler,
  getMtsRequirementPolicyHistoryHandler,
  getMtsRequirementReportHandler,
  saveMtsRequirementPoliciesHandler,
} from "../_core/procurement/mts_requirement.handlers.ts";
import {
  getMaterialReqOptionsHandler,
  postMaterialReqReportHandler,
} from "../_core/procurement/material_requirement_by_group.handlers.ts";
import { getMtsGroupUsageOrderHandler, saveMtsGroupUsageOrderHandler } from "../_core/procurement/mts_group_usage_order.handlers.ts";
import { getMtsGroupPolicyHandler, saveMtsGroupPolicyHandler } from "../_core/procurement/mts_group_policy.handlers.ts";
import {
  getMtsFinanceSettingsHandler,
  getMtsRescheduleWindowHandler,
  getMtsFxRatesHandler,
  getMtsLocationPolicyHandler,
  saveMtsLocationPolicyHandler,
  saveMtsFinanceSettingHandler,
  saveMtsRescheduleWindowHandler,
  saveMtsFxRateHandler,
} from "../_core/procurement/mts_planning_cost.handlers.ts";
import {
  explainMtsPlanningHandler,
  getMtsPlanningHandler,
  getMtsPlanningRunHandler,
  listMtsPlanningRunsHandler,
  saveMtsPlanningRunHandler,
} from "../_core/procurement/mts_planning.handlers.ts";
import { getMtsRollingPlanHandler } from "../_core/procurement/mts_rolling_plan.handlers.ts";
import { getMtsItemPlanHandler, getMtsItemPlanOtherCompaniesHandler, listMtsItemPlanScenariosHandler, previewPlanningRescheduleHandler, reviewMtsItemPlanWithAiHandler, saveInboundRescheduleHandler, saveMtsItemPlanScenarioHandler, simulateMtsItemPlanHandler, whatIfMtsItemPlanTargetHandler } from "../_core/procurement/mts_item_plan.handlers.ts";
import {
  getMtsOptimizerLifecycleEvidenceHandler,
  getMtsOptimizerRequirementDemandEvidenceHandler,
  getMtsOptimizerSelectionsHandler,
  listMtsOptimizerSnapshotsHandler,
  saveMtsOptimizerSelectionsHandler,
} from "../_core/procurement/mts_optimizer_phase3b.handlers.ts";
import { getDocumentFlowHandler } from "../_core/procurement/document_flow.handlers.ts";
import {
  createReportLayoutHandler,
  deleteReportLayoutHandler,
  listReportLayoutsHandler,
  setDefaultReportLayoutHandler,
  updateReportLayoutHandler,
} from "../_core/procurement/report_layout.handlers.ts";
import {
  createMtsReportLayoutHandler,
  deleteMtsReportLayoutHandler,
  listMtsReportLayoutsHandler,
  setDefaultMtsReportLayoutHandler,
  updateMtsReportLayoutHandler,
} from "../_core/procurement/mts_report_layout.handlers.ts";
import {
  getCurrentStockHandler,
  getCurrentStockMachineWiseHandler,
  getStockHistoryHandler,
  getStockHistoryMachineWiseHandler,
  getStockLedgerMachineWiseHandler,
  getStockLedgerReportHandler,
  listReservationsHandler,
  listStockLedgerMovementTypesHandler,
  searchCurrentStockBatchNumbersHandler,
  searchCurrentStockPackingPoNumbersHandler,
  searchStockLedgerBatchNumbersHandler,
  searchStockLedgerPackingPoNumbersHandler,
  getStockValuationHandler,
} from "../_core/procurement/stock_reports.handlers.ts";
import { getDispatchReportHandler } from "../_core/procurement/dispatch_report.handlers.ts";
import {
  getFgMovementOptionsHandler,
  getFgMovementPlacesHandler,
  getFgMovementReportHandler,
} from "../_core/procurement/fg_movement_report.handlers.ts";
import {
  getGrnReceivingReportHandler,
  getPoStatusReportHandler,
  getPoItemStockReportHandler,
} from "../_core/procurement/po_receiving_reports.handlers.ts";
import {
  listManualCostingRowsHandler,
  getManualCostingRowHandler,
  saveManualCostingRatesHandler,
} from "../_core/procurement/manual_costing_rate.handlers.ts";
import { getBatchCostingReportHandler } from "../_core/procurement/batch_costing_report.handlers.ts";
import { getRecoDataHandler } from "../_core/procurement/reco_data.handlers.ts";
import {
  approvePTOHandler,
  cancelPTOHandler,
  createPTOHandler,
  getPTOHandler,
  issueTransferHandler,
  listPTOsHandler,
  oneStepTransferHandler,
  receiveTransferHandler,
  storageLocationTransferHandler,
} from "../_core/procurement/pto.handlers.ts";
import {
  createCrcpCostComponentHandler,
  listCrcpDiscrepancyHandler,
} from "../_core/procurement/crcp_discrepancy.handlers.ts";
import {
  applyBulkComponentMapHandler,
  listBulkComponentMapChaOptionsHandler,
  previewBulkComponentMapHandler,
} from "../_core/procurement/bulk_component_map.handlers.ts";
import {
  createReturnableSettlementHandler,
  createReturnableTransferHandler,
  getOutstandingReturnableBalanceHandler,
  getReturnableTransferHandler,
  listOutgoingReturnableTransfersHandler,
  listPendingReturnableTransfersHandler,
  listReturnableSettlementsHandler,
  listReturnableTransferLedgerHandler,
  listTransferGroupPartnersHandler,
  listTransferGroupsHandler,
  receiveReturnableTransferHandler,
  reverseReturnableTransferHandler,
  toggleTransferGroupHandler,
  upsertTransferGroupHandler,
} from "../_core/procurement/returnable_transfer.handlers.ts";
import {
  createSettlementInvoiceHandler,
  getSettlementByTallyInvoiceHandler,
  getSettlementPrintDataHandler,
  listSettlementPendingHandler,
  reverseSettlementInvoiceHandler,
  listSettlementInvoicesHandler,
} from "../_core/procurement/settlement.handlers.ts";
import {
  addIVLineHandler,
  createIVDraftHandler,
  getIVHandler,
  listBlockedIVsHandler,
  listIVsHandler,
  postIVHandler,
  removeIVLineHandler,
  runMatchHandler,
} from "../_core/procurement/invoice_verification.handlers.ts";
import {
  addTestLineHandler,
  deleteTestLineHandler,
  getQADocumentHandler,
  listQADocumentsHandler,
  submitUsageDecisionHandler,
  updateTestLineHandler,
} from "../_core/procurement/inward_qa.handlers.ts";
import {
  createCategoryTestConfigHandler,
  createTestMethodHandler,
  deleteCategoryTestConfigHandler,
  listCategoryTestConfigHandler,
  listTestMethodsHandler,
  updateCategoryTestConfigHandler,
} from "../_core/procurement/qa_test_method.handlers.ts";
import {
  addLCLineHandler,
  createLandedCostHandler,
  deleteLCLineHandler,
  getLandedCostForGRNHandler,
  getLandedCostHandler,
  listLandedCostsHandler,
  postLandedCostHandler,
  updateLCLineHandler,
} from "../_core/procurement/landed_cost.handlers.ts";
import {
  createCompanyCounterHandler,
  createCompanySeriesHandler,
  deleteCompanyCounterHandler,
  deleteCompanySeriesHandler,
  listCompanyCountersHandler,
  listCompanySeriesHandler,
  listGlobalSeriesHandler,
  updateCompanySeriesHandler,
  updateGlobalStartingHandler,
} from "../_core/procurement/number_series.handlers.ts";
import {
  addOpeningStockLineHandler,
  approveOpeningStockDocumentHandler,
  batchUpdateOpeningStockLinesHandler,
  createOpeningStockDocumentHandler,
  getOpeningStockDocumentByNumberHandler,
  getOpeningStockDocumentHandler,
  listOpeningStockDocumentsHandler,
  postOpeningStockDocumentHandler,
  recalculateValuationHandler,
  removeOpeningStockLineHandler,
  submitOpeningStockDocumentHandler,
  updateOpeningStockLineHandler,
} from "../_core/procurement/opening_stock.handlers.ts";
import { grnGstInclusiveBackfillHandler, grnGstInclusiveBackfillJobHandler } from "../_core/procurement/grn_gst_backfill.handlers.ts";
import {
  addPIItemHandler,
  cancelPIDHandler,
  changeCountHandler,
  createPIDHandler,
  enterCountHandler,
  getMaterialLocationBreakdownHandler,
  getPIDCountWorkspaceHandler,
  getPIDHandler,
  getPIDRecountWorkspaceHandler,
  listPIDifferencesHandler,
  listPIDsHandler,
  postDifferencesHandler,
  removePIItemHandler,
  reopenPIDHandler,
  requestRecountHandler,
  resolvePIDByNumberForCountHandler,
  resolvePIDByNumberForRecountHandler,
  resolvePIDByNumberHandler,
  searchPIBatchNumbersHandler,
  searchPIDocumentNumbersHandler,
  submitPIDForApprovalHandler,
} from "../_core/procurement/physical_inventory.handlers.ts";
import {
  getPICountSheetHandler,
  listPICountSheetLocationsHandler,
} from "../_core/procurement/pid_count_sheet.handlers.ts";
import {
  cancelLocationTransferRequestHandler,
  createLocationTransferRequestHandler,
  getLocationTransferRequestHandler,
  getLocationTransferWorkbenchHandler,
  listLocationTransferRequestsHandler,
  listUnassignedMachineStockHandler,
  getMachineReleaseAvailabilityHandler,
  postLocationTransferHandler,
  postMachineDistributionHandler,
  postMachineReleaseHandler,
  previewLocationTransferAvailabilityHandler,
  reverseLocationTransferPostingHandler,
  updateLocationTransferRequestHandler,
} from "../_core/procurement/location_transfer.handlers.ts";
import {
  approveStockStatusChangePostingHandler,
  getStockStatusChangeBalanceHandler,
  listStockStatusChangePostingsHandler,
  postStockStatusChangeHandler,
  reverseStockStatusChangePostingHandler,
} from "../_core/procurement/stock_status_change.handlers.ts";
import {
  createCHAHandler,
  deleteImportLeadTimeHandler,
  deleteDomesticLeadTimeHandler,
  updateImportLeadTimeHandler,
  updateDomesticLeadTimeHandler,
  deleteTransitTimeHandler,
  listProcurementCompaniesHandler,
  createMaterialCategoryHandler,
  createPaymentTermsHandler,
  createPortHandler,
  createReferenceDateTypeHandler,
  createTransporterHandler,
  deleteCHAHandler,
  deletePaymentTermsHandler,
  deletePortHandler,
  deleteTransporterHandler,
  getChaContactsHandler,
  getChaEmailsHandler,
  getGstProfileLookupHandler,
  getPaymentTermsHandler,
  getTransporterContactsHandler,
  getTransporterEmailsHandler,
  listCHAPortsHandler,
  listCHAsHandler,
  listChaCompanyMapsHandler,
  listDomesticLeadTimesHandler,
  listCompanyLeadTimesHandler,
  upsertCompanyLeadTimeHandler,
  updateCompanyLeadTimeHandler,
  deleteCompanyLeadTimeHandler,
  listImportLeadTimesHandler,
  listMaterialCategoriesHandler,
  listPaymentTermsHandler,
  listPortsHandler,
  listReferenceDateTypesHandler,
  listTransitTimesHandler,
  listTransportersHandler,
  listTransporterCompanyMapsHandler,
  mapCHAToPortHandler,
  mapChaToCompanyHandler,
  mapTransporterToCompanyHandler,
  toggleCHAHandler,
  togglePaymentTermsHandler,
  togglePortHandler,
  toggleReferenceDateTypeHandler,
  unmapCHAPortHandler,
  updateCHAHandler,
  updatePaymentTermsHandler,
  updatePortHandler,
  updateTransporterHandler,
  upsertDomesticLeadTimeHandler,
  upsertImportLeadTimeHandler,
  upsertChaContactsHandler,
  upsertChaEmailsHandler,
  upsertTransitTimeHandler,
  upsertTransporterContactsHandler,
  upsertTransporterEmailsHandler,
} from "../_core/procurement/l2_masters.handlers.ts";
import {
  addPoLotsHandler,
  amendPOHandler,
  approveAmendmentHandler,
  approvePOHandler,
  approvePOOrderGroupHandler,
  cancelPOHandler,
  reinstatePOHandler,
  confirmPOHandler,
  confirmPOOrderGroupHandler,
  createPOHandler,
  deletePOHandler,
  getPOHandler,
  getPOOrderGroupHandler,
  getPoFilterOptionsHandler,
  knockOffPOLineHandler,
  knockOffPOHandler,
  listLotOrdersHandler,
  setPoCrcpHandler,
  setPoEffectiveDateHandler,
  getPoContinuityHandler,
  setPoContinuityHandler,
  listMaterialUomConversionsForProcurementHandler,
  listPOsHandler,
  listPOOrderGroupsHandler,
  rejectPOHandler,
  rejectPOOrderGroupHandler,
  updatePOHandler,
} from "../_core/procurement/po.handlers.ts";
import {
  createPrintLogHandler,
  lookupPrintGroupHandler,
} from "../_core/procurement/print_group.handlers.ts";
import {
  acknowledgeDebitNoteHandler,
  addRTVLineHandler,
  createDebitNoteHandler,
  createExchangeRefHandler,
  createRTVHandler,
  getDebitNoteHandler,
  getRTVHandler,
  linkReplacementGRNHandler,
  listDebitNotesHandler,
  listExchangeRefsHandler,
  listRTVsHandler,
  markDebitNoteSentHandler,
  postRTVHandler,
  settleDebitNoteHandler,
} from "../_core/procurement/rtv.handlers.ts";
import {
  cancelSOHandler,
  createSalesInvoiceHandler,
  createSalesOrderUnifiedHandler,
  listSalesOrderAddressOptionsHandler,
  listSalesOrderFgSkuOptionsHandler,
  listSalesOrderSfgMaterialOptionsHandler,
  listSalesOrderStrokeCheckOptionsHandler,
  createSOHandler,
  getSalesInvoiceHandler,
  getSOHandler,
  issueSOStockHandler,
  knockOffSOLineHandler,
  listSalesInvoicesHandler,
  listSOsHandler,
  postSalesInvoiceHandler,
  updateSOHandler,
  updateSOLinesHandler,
  cancelSalesOrderUnifiedHandler,
  closeSalesOrderUnifiedHandler,
  updateSalesOrderUnifiedHandler,
  listDraftExcelUploadSalesOrdersHandler,
  reviewExcelUploadBatchHandler,
  submitExcelUploadBatchHandler,
} from "../_core/procurement/sales_order.handlers.ts";
import {
  createSalesReturnReceiptHandler,
  listPendingGenealogyEntriesHandler,
  listPendingReturnInvoicesHandler,
  listPendingStrokesHandler,
  listRepackTargetSkuOptionsHandler,
  listSalesReturnReceiptsHandler,
  listSalesReturnStrokeCheckOptionsHandler,
  resolveBatchNumberOptionsHandler,
  resolveSalesReturnPackingOrderOptionsHandler,
  resolveSalesReturnProdshadeHandler,
  saveReturnInvoiceDetailHandler,
} from "../_core/procurement/sales_return.handlers.ts";
import {
  getSoMapStatusHandler,
  listMtsFoForCompanyHandler,
  listMtsFoForSoHandler,
  listCustomerAddressesForSoHandler,
  listFoOptionsForSoHandler,
  listSoForMapHandler,
  mapSoLineToCustomerAddressHandler,
  mapSoLineToDepotHandler,
  mapSoLineToFoHandler,
  releaseLegacySoMapMappingHandler,
  releaseSoMapGroupHandler,
  reviseMtsFoNumberHandler,
  saveSoMapGroupHandler,
  unmapSoAllocationHandler,
} from "../_core/procurement/so_map.handlers.ts";
import {
  createMissingGstCustomersForSoMapHandler,
  previewSoMapBulkUploadHandler,
  saveSoMapBulkGroupsHandler,
} from "../_core/procurement/so_map_bulk.handlers.ts";
import {
  previewDoBulkUploadHandler,
  saveDoBulkUploadHandler,
  getDoBulkSubmissionStatusHandler,
  findDoByFoNumberHandler,
  editTransporterDetailsHandler,
} from "../_core/procurement/do_bulk.handlers.ts";
import { cancelAplInvoiceCaseHandler, lookupAplInvoiceCaseHandler, saveAplInvoiceCaseHandler } from "../_core/procurement/apl_invoice_case.handlers.ts";
import {
  bulkPostDeliveryOrdersHandler,
  bulkPostingCorrectionsHandler,
  cancelScheduledDdInvoiceOnlyHandler,
  listBulkPostingQueueHandler,
  listScheduledDdInvoiceCancellationHandler,
} from "../_core/procurement/do_bulk_post.handlers.ts";
import { cancelVdcDeliveryOrderHandler, completeVdcPgiOnlyHandler, createVdcInvoiceOnlyHandler } from "../_core/procurement/vdc_invoice.handlers.ts";
import { listVdcTruckDispatchPendingHandler, postVdcTruckDispatchUploadHandler, checkVdcTruckDispatchUploadHandler } from "../_core/procurement/vdc_truck_dispatch.handlers.ts";
import {
  cancelDeliveryOrderHandler,
  createDeliveryOrderHandler,
  createPgiInvoiceHandler,
  getDeliveryOrderHandler,
  listDeliveryOrdersHandler,
  listDOSourceDocumentsHandler,
  listDOSourceLinesHandler,
  listDOStorageLocationOptionsHandler,
  reverseSalesInvoiceHandler,
} from "../_core/procurement/delivery_order.handlers.ts";
import {
  amendDispatchDetailsHandler,
  cancelPgiInvoiceGroupsHandler,
  createDeliveryOrderDirectDispatchHandler,
  createDeliveryOrderUnifiedHandler,
  getDeliveryOrderUnifiedHandler,
  listDoAddSoOptionsHandler,
  listDoAddStoOptionsHandler,
  listDoStorageOptionsHandler,
  postPgiInvoiceGroupsHandler,
  postPgiInvoiceGroupsDispatchAwareHandler,
  previewInvoiceGroupsHandler,
  updateDeliveryOrderUnifiedHandler,
} from "../_core/procurement/do_unified.handlers.ts";
import {
  createAdditionalCostCategoryHandler,
  listAdditionalCostCategoriesHandler,
} from "../_core/procurement/additional_cost_category.handlers.ts";
import {
  approveSTOHandler,
  approveSTOAmendmentHandler,
  cancelSTOHandler,
  reinstateSTOHandler,
  setStoCrcpHandler,
  setStoEffectiveDateHandler,
  amendSTOHandler,
  closeSTOHandler,
  confirmSTOHandler,
  confirmSTOReceiptHandler,
  createSTOHandler,
  dispatchSTOHandler,
  knockOffSTOLineHandler,
  getSTOHandler,
  listFgStosHandler,
  getFgStoHandler,
  cancelFgStoHandler,
  getLastStoPaymentTermHandler,
  listFgStoReceivingCompaniesHandler,
  getStoLaneTransitHandler,
  createFgStoHandler,
  listFgStoMaterialsHandler,
  listSTOsHandler,
  rejectSTOHandler,
  transformSubCSNToSTOHandler,
  updateGateExitOutboundWeightHandler,
  updateSTOHandler,
} from "../_core/procurement/sto.handlers.ts";

export async function dispatchProcurementRoutes(
  routeKey: string,
  req: Request,
  requestId: string,
  session: Extract<SessionResolution, { status: "ACTIVE" }>,
  context: Extract<ContextResolution, { status: "RESOLVED" }>,
): Promise<Response | null> {
  const ctx = {
    context,
    request_id: requestId,
    auth_user_id: session.authUserId,
    roleCode: context.roleCode,
  };
  const pathname = new URL(req.url).pathname;

  switch (routeKey) {
    case "GET:/api/procurement/csns":
      return await listCSNsHandler(req, ctx);
    case "GET:/api/procurement/csns/available-for-sto":
      return await listAvailableSubCsnsForStoHandler(req, ctx);
    case "GET:/api/procurement/alerts/lc-count":
      return await getLCAlertCountHandler(req, ctx);
    case "GET:/api/procurement/alerts/lc":
      return await getLCAlertListHandler(req, ctx);
    case "GET:/api/procurement/alerts/vessel-booking-count":
      return await getVesselBookingAlertCountHandler(req, ctx);
    case "GET:/api/procurement/alerts/vessel-booking":
      return await getVesselBookingAlertListHandler(req, ctx);
    case "GET:/api/procurement/alerts/counts":
      return await getAllAlertCountsHandler(req, ctx);
    case "GET:/api/procurement/tracker":
      return await getTrackerHandler(req, ctx);
    case "GET:/api/procurement/csn-tracker-capability":
      return await getCsnTrackerCapabilityHandler(req, ctx);
    case "GET:/api/procurement/tracker/layouts":
      return await listTrackerLayoutsHandler(req, ctx);
    case "POST:/api/procurement/tracker/layouts":
      return await createTrackerLayoutHandler(req, ctx);
    case "GET:/api/procurement/payment-terms":
      return await listPaymentTermsHandler(req, ctx);
    case "POST:/api/procurement/payment-terms":
      return await createPaymentTermsHandler(req, ctx);
    case "POST:/api/procurement/payment-terms/toggle":
      return await togglePaymentTermsHandler(req, ctx);
    case "GET:/api/procurement/reference-date-types":
      return await listReferenceDateTypesHandler(req, ctx);
    case "POST:/api/procurement/reference-date-type":
      return await createReferenceDateTypeHandler(req, ctx);
    case "POST:/api/procurement/reference-date-type/toggle":
      return await toggleReferenceDateTypeHandler(req, ctx);
    case "GET:/api/procurement/ports":
      return await listPortsHandler(req, ctx);
    case "POST:/api/procurement/ports":
      return await createPortHandler(req, ctx);
    case "POST:/api/procurement/ports/toggle":
      return await togglePortHandler(req, ctx);
    case "GET:/api/procurement/port-transit":
      return await listTransitTimesHandler(req, ctx);
    case "POST:/api/procurement/port-transit":
      return await upsertTransitTimeHandler(req, ctx);

    case "GET:/api/procurement/material-categories":
      return await listMaterialCategoriesHandler(req, ctx);
    case "POST:/api/procurement/material-categories":
      return await createMaterialCategoryHandler(req, ctx);
    case "GET:/api/procurement/lead-times/import":
      return await listImportLeadTimesHandler(req, ctx);
    case "POST:/api/procurement/lead-times/import":
      return await upsertImportLeadTimeHandler(req, ctx);
    case "GET:/api/procurement/lead-times/domestic":
      return await listDomesticLeadTimesHandler(req, ctx);
    case "POST:/api/procurement/lead-times/domestic":
      return await upsertDomesticLeadTimeHandler(req, ctx);
    case "GET:/api/procurement/lead-times/company":
      return await listCompanyLeadTimesHandler(req, ctx);
    case "POST:/api/procurement/lead-times/company":
      return await upsertCompanyLeadTimeHandler(req, ctx);
    case "GET:/api/procurement/transporters":
      return await listTransportersHandler(req, ctx);
    case "POST:/api/procurement/transporters":
      return await createTransporterHandler(req, ctx);
    case "GET:/api/procurement/gst-profile":
      return await getGstProfileLookupHandler(req, ctx);
    case "GET:/api/procurement/transporters/contacts":
      return await getTransporterContactsHandler(req, ctx);
    case "POST:/api/procurement/transporters/contacts":
      return await upsertTransporterContactsHandler(req, ctx);
    case "GET:/api/procurement/transporters/emails":
      return await getTransporterEmailsHandler(req, ctx);
    case "POST:/api/procurement/transporters/emails":
      return await upsertTransporterEmailsHandler(req, ctx);
    case "GET:/api/procurement/transporters/company-map":
      return await listTransporterCompanyMapsHandler(req, ctx);
    case "POST:/api/procurement/transporters/company-map":
      return await mapTransporterToCompanyHandler(req, ctx);
    case "GET:/api/procurement/chas":
      return await listCHAsHandler(req, ctx);
    case "POST:/api/procurement/chas":
      return await createCHAHandler(req, ctx);
    case "GET:/api/procurement/chas/contacts":
      return await getChaContactsHandler(req, ctx);
    case "POST:/api/procurement/chas/contacts":
      return await upsertChaContactsHandler(req, ctx);
    case "GET:/api/procurement/chas/emails":
      return await getChaEmailsHandler(req, ctx);
    case "POST:/api/procurement/chas/emails":
      return await upsertChaEmailsHandler(req, ctx);
    case "GET:/api/procurement/chas/company-map":
      return await listChaCompanyMapsHandler(req, ctx);
    case "POST:/api/procurement/chas/company-map":
      return await mapChaToCompanyHandler(req, ctx);
    case "GET:/api/procurement/companies":
      return await listProcurementCompaniesHandler(req, ctx);
    case "POST:/api/procurement/chas/toggle":
      return await toggleCHAHandler(req, ctx);
    case "GET:/api/procurement/number-series/global":
      return await listGlobalSeriesHandler(req, ctx);
    case "GET:/api/procurement/number-series/company":
      return await listCompanySeriesHandler(req, ctx);
    case "POST:/api/procurement/number-series/company":
      return await createCompanySeriesHandler(req, ctx);
    case "POST:/api/procurement/opening-stock":
      return await createOpeningStockDocumentHandler(req, ctx);
    case "GET:/api/procurement/opening-stock":
      return await listOpeningStockDocumentsHandler(req, ctx);
    case "GET:/api/procurement/opening-stock/by-number":
      return await getOpeningStockDocumentByNumberHandler(req, ctx);
    case "POST:/api/procurement/opening-stock/recalculate-valuation":
      return await recalculateValuationHandler(req, ctx);
    case "POST:/api/procurement/grn-gst-inclusive-backfill":
      return await grnGstInclusiveBackfillHandler(req, ctx);
    case "GET:/api/procurement/grn-gst-inclusive-backfill/job":
      return await grnGstInclusiveBackfillJobHandler(req, ctx);
    case "POST:/api/procurement/physical-inventory":
      return await createPIDHandler(req, ctx);
    case "GET:/api/procurement/physical-inventory":
      return await listPIDsHandler(req, ctx);
    // §119.15 — standalone, hyphenated path (not physical-inventory/:id) so it never
    // collides with the :id pattern route below.
    case "GET:/api/procurement/physical-inventory-differences":
      return await listPIDifferencesHandler(req, ctx);
    case "GET:/api/procurement/physical-inventory-differences/search-document-numbers":
      return await searchPIDocumentNumbersHandler(req, ctx);
    case "GET:/api/procurement/physical-inventory-differences/search-batch-numbers":
      return await searchPIBatchNumbersHandler(req, ctx);
    case "GET:/api/procurement/physical-inventory-material-locations":
      return await getMaterialLocationBreakdownHandler(req, ctx);
    case "GET:/api/procurement/location-transfer-requests":
      return await listLocationTransferRequestsHandler(req, ctx);
    case "POST:/api/procurement/location-transfer-requests":
      return await createLocationTransferRequestHandler(req, ctx);
    case "POST:/api/procurement/location-transfer-availability-preview":
      return await previewLocationTransferAvailabilityHandler(req, ctx);
    case "GET:/api/procurement/location-transfer-workbench":
      return await getLocationTransferWorkbenchHandler(req, ctx);
    case "POST:/api/procurement/location-transfer-postings":
      return await postLocationTransferHandler(req, ctx);
    case "GET:/api/procurement/machine-distribution/unassigned":
      return await listUnassignedMachineStockHandler(req, ctx);
    case "POST:/api/procurement/machine-distribution/assign":
      return await postMachineDistributionHandler(req, ctx);
    case "GET:/api/procurement/machine-distribution/release-availability":
      return await getMachineReleaseAvailabilityHandler(req, ctx);
    case "POST:/api/procurement/machine-distribution/release":
      return await postMachineReleaseHandler(req, ctx);
    case "GET:/api/procurement/stock-status-change/balance":
      return await getStockStatusChangeBalanceHandler(req, ctx);
    case "POST:/api/procurement/stock-status-change/postings":
      return await postStockStatusChangeHandler(req, ctx);
    case "GET:/api/procurement/stock-status-change/postings":
      return await listStockStatusChangePostingsHandler(req, ctx);
    // MI04/MI05 standalone entry — resolve a typed PID number to its id before either page's
    // own Page 2 loads. Hyphenated, non-slash-nested path, same reason as the two siblings above.
    case "GET:/api/procurement/physical-inventory-count-sheet":
      return await getPICountSheetHandler(req, ctx);
    case "GET:/api/procurement/physical-inventory-count-sheet/locations":
      return await listPICountSheetLocationsHandler(req, ctx);
    case "GET:/api/procurement/physical-inventory-resolve":
      return await resolvePIDByNumberHandler(req, ctx);
    case "GET:/api/procurement/physical-inventory-resolve-count":
      return await resolvePIDByNumberForCountHandler(req, ctx);
    case "GET:/api/procurement/physical-inventory-resolve-recount":
      return await resolvePIDByNumberForRecountHandler(req, ctx);
    case "POST:/api/procurement/gate-entries":
      return await createGateEntryHandler(req, ctx);
    case "GET:/api/procurement/gate-entries":
      return await listGateEntriesHandler(req, ctx);
    case "GET:/api/procurement/gate-report":
      return await gateReportHandler(req, ctx);
    case "GET:/api/procurement/gate-entries/open-csns":
      return await listOpenCSNsForGEHandler(req, ctx);
    case "GET:/api/procurement/gate-entries/open-pos":
      return await listOpenPOsForGEHandler(req, ctx);
    case "GET:/api/procurement/gate-entries/open-stos":
      return await listOpenSTOsForGEHandler(req, ctx);
    case "GET:/api/procurement/gate-entries/person-name-context":
      return await getGePersonNameContextHandler(req, ctx);
    case "GET:/api/procurement/gate-entries/by-number":
      return await getGateEntryByNumberHandler(req, ctx);
    case "POST:/api/procurement/gate-exits/inbound":
      return await createGateExitInboundHandler(req, ctx);
    // Gate Exit's own Person Name prefill — identical Security-department
    // manual-vs-auto-resolve mechanism as Gate Entry, so it reuses the same
    // handler (the logic is keyed on the logged-in user's own work context,
    // not on GE-specific data).
    case "GET:/api/procurement/gate-exits/person-name-context":
      return await getGePersonNameContextHandler(req, ctx);
    case "GET:/api/procurement/qa-documents":
      return await listQADocumentsHandler(req, ctx);
    case "GET:/api/procurement/qa-test-methods":
      return await listTestMethodsHandler(req, ctx);
    case "POST:/api/procurement/qa-test-methods":
      return await createTestMethodHandler(req, ctx);
    case "GET:/api/procurement/qa-category-test-config":
      return await listCategoryTestConfigHandler(req, ctx);
    case "POST:/api/procurement/qa-category-test-config":
      return await createCategoryTestConfigHandler(req, ctx);
    case "POST:/api/procurement/grns":
      return await createGRNDraftHandler(req, ctx);
    case "POST:/api/procurement/grns/from-line":
      return await createAndPostGRNFromLineHandler(req, ctx);
    case "GET:/api/procurement/grns":
      return await listGRNsHandler(req, ctx);
    case "GET:/api/procurement/grn-report":
      return await getGrnReportHandler(req, ctx);
    case "GET:/api/procurement/grns/ge-lines":
      return await getGELinesForGRNHandler(req, ctx);
    case "GET:/api/procurement/grns/material-vendor-doc-names":
      return await getMaterialVendorDocNamesHandler(req, ctx);
    case "GET:/api/procurement/grns/invoice-mapping-candidates":
      return await listGrnInvoiceMappingCandidatesHandler(req, ctx);
    case "GET:/api/procurement/grns/invoice-mapping/check-invoice":
      return await checkExistingGrnInvoiceHandler(req, ctx);
    case "POST:/api/procurement/grns/invoice-mapping/map":
      return await mapGrnInvoiceHandler(req, ctx);
    case "POST:/api/procurement/grns/invoice-mapping/unmap":
      return await unmapGrnInvoiceHandler(req, ctx);
    case "POST:/api/procurement/grns/split":
      return await splitGrnHandler(req, ctx);
    case "POST:/api/procurement/invoice-verifications":
      return await createIVDraftHandler(req, ctx);
    case "GET:/api/procurement/invoice-verifications":
      return await listIVsHandler(req, ctx);
    case "GET:/api/procurement/invoice-verifications/blocked":
      return await listBlockedIVsHandler(req, ctx);
    case "GET:/api/procurement/ac01/grns":
      return await listAC01GRNsHandler(req, ctx);
    case "GET:/api/procurement/ac01/deduction-types":
      return await listDeductionTypesHandler(req, ctx);
    case "POST:/api/procurement/ac01/deduction-types":
      return await createDeductionTypeHandler(req, ctx);
    case "GET:/api/procurement/planning":
      return await getProcurementPlanningHandler(req, ctx);
    case "POST:/api/procurement/planning/lines/bulk-upsert":
      return await upsertProcurementPlanningLinesHandler(req, ctx);
    case "GET:/api/procurement/planning/sloc-groups":
      return await listPlanningSlocGroupsHandler(req, ctx);
    case "POST:/api/procurement/planning/sloc-groups":
      return await createPlanningSlocGroupHandler(req, ctx);
    case "GET:/api/procurement/planning/item-groups":
      return await listPlanningItemGroupsHandler(req, ctx);
    case "POST:/api/procurement/planning/item-groups":
      return await createPlanningItemGroupHandler(req, ctx);
    case "POST:/api/procurement/planning/close":
      return await closeProcurementPlanningMonthHandler(req, ctx);
    case "GET:/api/procurement/planning/history":
      return await getProcurementPlanningHistoryHandler(req, ctx);
    case "GET:/api/procurement/mts-plan/access":
      return await getMtsPlanAccessHandler(req, ctx);
    case "GET:/api/procurement/mts-plan/entry-grid":
      return await getMtsPlanEntryGridHandler(req, ctx);
    case "GET:/api/procurement/mts-plan/history":
      return await getMtsPlanHistoryHandler(req, ctx);
    case "POST:/api/procurement/mts-plan/base-lines":
      return await saveMtsPlanBaseLinesHandler(req, ctx);
    case "POST:/api/procurement/mts-plan/addon-lines":
      return await saveMtsPlanAddonLinesHandler(req, ctx);
    case "GET:/api/procurement/mts-plan/stroke-settings":
      return await getMtsPlanStrokeSettingsHandler(req, ctx);
    case "POST:/api/procurement/mts-plan/stroke-settings":
      return await saveMtsPlanStrokeSettingHandler(req, ctx);
    case "GET:/api/procurement/mts-plan/report":
      return await getMtsPlanReportHandler(req, ctx);
    case "GET:/api/procurement/mts-plan/actuals":
      return await getMtsPlanningActualsHandler(req, ctx);
    case "GET:/api/procurement/historical/lead-times":
      return await getHistoricalLeadTimesHandler(req, ctx);
    case "GET:/api/procurement/historical/procurement-evidence":
      return await getHistoricalProcurementEvidenceHandler(req, ctx);
    case "POST:/api/procurement/historical-procurement-import/dry-run":
      return await historicalProcurementImportHandler(req, ctx, false);
    case "POST:/api/procurement/historical-procurement-import/commit":
      return await historicalProcurementImportHandler(req, ctx, true);
    case "POST:/api/procurement/mts-plan/historical-import/dry-run":
      return await dryRunHistoricalImportHandler(req, ctx);
    case "POST:/api/procurement/mts-plan/historical-import/commit":
      return await commitHistoricalImportHandler(req, ctx);
    case "GET:/api/procurement/mts-plan/product-groups":
      return await getMtsPlanProductGroupsHandler(req, ctx);
    case "POST:/api/procurement/mts-plan/product-groups":
      return await saveMtsPlanProductGroupsHandler(req, ctx);
    case "GET:/api/procurement/mts-plan/production-company":
      return await getMtsPlanProductionCompanyHandler(req, ctx);
    case "POST:/api/procurement/mts-plan/production-company":
      return await saveMtsPlanProductionCompanyHandler(req, ctx);
    case "GET:/api/procurement/material-requirement-by-group/options":
      return await getMaterialReqOptionsHandler(req, ctx);
    case "POST:/api/procurement/material-requirement-by-group/report":
      return await postMaterialReqReportHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/access":
      return await getMtsRequirementAccessHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/report":
      return await getMtsRequirementReportHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/policies":
      return await getMtsRequirementPoliciesHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/policy-history":
      return await getMtsRequirementPolicyHistoryHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/policies":
      return await saveMtsRequirementPoliciesHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/group-usage-order":
      return await getMtsGroupUsageOrderHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/group-usage-order":
      return await saveMtsGroupUsageOrderHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/group-policy":
      return await getMtsGroupPolicyHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/group-policy":
      return await saveMtsGroupPolicyHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/fx-rates":
      return await getMtsFxRatesHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/fx-rates":
      return await saveMtsFxRateHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/finance-settings":
      return await getMtsFinanceSettingsHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/finance-settings":
      return await saveMtsFinanceSettingHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/reschedule-window":
      return await getMtsRescheduleWindowHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/reschedule-window":
      return await saveMtsRescheduleWindowHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/location-policy":
      return await getMtsLocationPolicyHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/location-policy":
      return await saveMtsLocationPolicyHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/planning":
      return await getMtsPlanningHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/planning/runs":
      return await saveMtsPlanningRunHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/planning/runs":
      return await listMtsPlanningRunsHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/planning/run":
      return await getMtsPlanningRunHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/planning/ai-explain":
      return await explainMtsPlanningHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/item-plan":
      return await getMtsItemPlanHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/item-plan/other-companies":
      return await getMtsItemPlanOtherCompaniesHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/item-plan/scenario":
      return await saveMtsItemPlanScenarioHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/item-plan/scenarios":
      return await listMtsItemPlanScenariosHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/item-plan/ai-review":
      return await reviewMtsItemPlanWithAiHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/rolling-plan":
      return await getMtsRollingPlanHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/item-plan/simulate":
      return await simulateMtsItemPlanHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/item-plan/what-if-target":
      return await whatIfMtsItemPlanTargetHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/planning/reschedule-preview":
      return await previewPlanningRescheduleHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/inbound-reschedule":
      return await saveInboundRescheduleHandler(req, ctx);
    case "GET:/api/procurement/mts-optimizer/lifecycle-evidence":
      return await getMtsOptimizerLifecycleEvidenceHandler(req, ctx);
    case "GET:/api/procurement/mts-optimizer/requirement-demand-evidence":
      return await getMtsOptimizerRequirementDemandEvidenceHandler(req, ctx);
    case "GET:/api/procurement/mts-optimizer/selections":
      return await getMtsOptimizerSelectionsHandler(req, ctx);
    case "POST:/api/procurement/mts-optimizer/selections":
      return await saveMtsOptimizerSelectionsHandler(req, ctx);
    case "GET:/api/procurement/mts-optimizer/snapshots":
      return await listMtsOptimizerSnapshotsHandler(req, ctx);
    case "GET:/api/procurement/document-flow":
      return await getDocumentFlowHandler(req, ctx);
    case "GET:/api/procurement/stock-ledger":
      return await getStockLedgerReportHandler(req, ctx);
    case "GET:/api/procurement/stock-ledger/machine-wise":
      return await getStockLedgerMachineWiseHandler(req, ctx);
    case "GET:/api/procurement/stock-ledger/movement-types":
      return await listStockLedgerMovementTypesHandler(req, ctx);
    case "GET:/api/procurement/stock-ledger/batch-search":
      return await searchStockLedgerBatchNumbersHandler(req, ctx);
    case "GET:/api/procurement/stock-ledger/po-search":
      return await searchStockLedgerPackingPoNumbersHandler(req, ctx);
    case "GET:/api/procurement/mts-requirement/layouts":
      return await listMtsReportLayoutsHandler(req, ctx);
    case "POST:/api/procurement/mts-requirement/layouts":
      return await createMtsReportLayoutHandler(req, ctx);
    case "GET:/api/procurement/report-layouts":
      return await listReportLayoutsHandler(req, ctx);
    case "POST:/api/procurement/report-layouts":
      return await createReportLayoutHandler(req, ctx);
    case "GET:/api/procurement/current-stock/batch-search":
      return await searchCurrentStockBatchNumbersHandler(req, ctx);
    case "GET:/api/procurement/current-stock/po-search":
      return await searchCurrentStockPackingPoNumbersHandler(req, ctx);
    case "GET:/api/procurement/current-stock":
      return await getCurrentStockHandler(req, ctx);
    case "GET:/api/procurement/current-stock/machine-wise":
      return await getCurrentStockMachineWiseHandler(req, ctx);
    case "GET:/api/procurement/dispatch-report":
      return await getDispatchReportHandler(req, ctx);
    case "GET:/api/procurement/po-status-report":
      return await getPoStatusReportHandler(req, ctx);
    case "GET:/api/procurement/po-item-stock-report":
      return await getPoItemStockReportHandler(req, ctx);
    case "GET:/api/procurement/grn-receiving-report":
      return await getGrnReceivingReportHandler(req, ctx);
    case "GET:/api/procurement/fg-movement-report":
      return await getFgMovementReportHandler(req, ctx);
    case "GET:/api/procurement/fg-movement-report/places":
      return await getFgMovementPlacesHandler(req, ctx);
    case "GET:/api/procurement/fg-movement-report/options":
      return await getFgMovementOptionsHandler(req, ctx);
    case "GET:/api/procurement/batch-costing-report":
      return await getBatchCostingReportHandler(req, ctx);
    case "GET:/api/procurement/reco-data":
      return await getRecoDataHandler(req, ctx);
    case "GET:/api/procurement/manual-costing-rows":
      return await listManualCostingRowsHandler(req, ctx);
    case "GET:/api/procurement/stock-history":
      return await getStockHistoryHandler(req, ctx);
    case "GET:/api/procurement/stock-history/machine-wise":
      return await getStockHistoryMachineWiseHandler(req, ctx);
    case "GET:/api/procurement/stock-valuation":
      return await getStockValuationHandler(req, ctx);
    case "GET:/api/procurement/reservations":
      return await listReservationsHandler(req, ctx);
    case "POST:/api/procurement/ptos":
      return await createPTOHandler(req, ctx);
    case "GET:/api/procurement/ptos":
      return await listPTOsHandler(req, ctx);
    case "POST:/api/procurement/sloc-transfer":
      return await storageLocationTransferHandler(req, ctx);
    // PO12 Tab 2 — Returnable Material Transfer. Design: PROCUREMENT-DESIGN-DOC.md
    // "PO12 (PTO) — Tab 1 Design" -> "Tab 2 ... FINAL DESIGN LOCKED" (2026-10-05).
    case "GET:/api/procurement/transfer-groups":
      return await listTransferGroupsHandler(req, ctx);
    case "POST:/api/procurement/transfer-groups":
      return await upsertTransferGroupHandler(req, ctx);
    case "GET:/api/procurement/transfer-groups/partners":
      return await listTransferGroupPartnersHandler(req, ctx);
    case "POST:/api/procurement/returnable-transfers":
      return await createReturnableTransferHandler(req, ctx);
    case "GET:/api/procurement/returnable-transfers/outgoing":
      return await listOutgoingReturnableTransfersHandler(req, ctx);
    case "GET:/api/procurement/returnable-transfers/pending":
      return await listPendingReturnableTransfersHandler(req, ctx);
    case "GET:/api/procurement/returnable-transfers/ledger":
      return await listReturnableTransferLedgerHandler(req, ctx);
    case "GET:/api/procurement/returnable-transfers/balance":
      return await getOutstandingReturnableBalanceHandler(req, ctx);
    case "POST:/api/procurement/returnable-transfers/settlements":
      return await createReturnableSettlementHandler(req, ctx);
    case "GET:/api/procurement/returnable-transfers/settlements":
      return await listReturnableSettlementsHandler(req, ctx);
    // PO12 (PTO) Phase C — Tab 1 Discrepancy List + CRCP Cost Component
    // Entry + Settlement (Leg 2 Invoice). Design: PROCUREMENT-DESIGN-DOC.md
    // "PO12 (PTO) — Tab 1 Design" / "Settlement (Leg 2 Invoice)" sections.
    case "GET:/api/procurement/crcp-discrepancy":
      return await listCrcpDiscrepancyHandler(req, ctx);
    case "POST:/api/procurement/crcp-cost-components":
      return await createCrcpCostComponentHandler(req, ctx);
    // "Bulk Component Map" — shared page, reached from both AC01's and
    // PO12 Tab 1's own button. Design: PROCUREMENT-DESIGN-DOC.md Point
    // 3.5.8's 2026-10-06 Page/UI Design addendum.
    case "POST:/api/procurement/bulk-component-map/preview":
      return await previewBulkComponentMapHandler(req, ctx);
    case "POST:/api/procurement/bulk-component-map/apply":
      return await applyBulkComponentMapHandler(req, ctx);
    case "GET:/api/procurement/bulk-component-map/cha-options":
      return await listBulkComponentMapChaOptionsHandler(req, ctx);
    case "GET:/api/procurement/settlements":
      return await listSettlementInvoicesHandler(req, ctx);
    case "GET:/api/procurement/settlements/pending":
      return await listSettlementPendingHandler(req, ctx);
    case "GET:/api/procurement/settlements/lookup":
      return await getSettlementByTallyInvoiceHandler(req, ctx);
    case "POST:/api/procurement/settlements":
      return await createSettlementInvoiceHandler(req, ctx);
    case "POST:/api/procurement/settlements/reverse":
      return await reverseSettlementInvoiceHandler(req, ctx);
    case "POST:/api/procurement/landed-costs":
      return await createLandedCostHandler(req, ctx);
    case "GET:/api/procurement/landed-costs":
      return await listLandedCostsHandler(req, ctx);
    case "POST:/api/procurement/rtvs":
      return await createRTVHandler(req, ctx);
    case "GET:/api/procurement/rtvs":
      return await listRTVsHandler(req, ctx);
    case "POST:/api/procurement/debit-notes":
      return await createDebitNoteHandler(req, ctx);
    case "GET:/api/procurement/debit-notes":
      return await listDebitNotesHandler(req, ctx);
    case "POST:/api/procurement/exchange-refs":
      return await createExchangeRefHandler(req, ctx);
    case "GET:/api/procurement/exchange-refs":
      return await listExchangeRefsHandler(req, ctx);
    case "POST:/api/procurement/sales-orders":
      return await createSOHandler(req, ctx);
    case "GET:/api/procurement/sales-orders":
      return await listSOsHandler(req, ctx);
    case "GET:/api/procurement/sales-returns":
      return await listSalesReturnReceiptsHandler(req, ctx);
    case "POST:/api/procurement/sales-returns":
      return await createSalesReturnReceiptHandler(req, ctx);
    case "GET:/api/procurement/sales-returns/pending-invoices":
      return await listPendingReturnInvoicesHandler(req, ctx);
    case "POST:/api/procurement/sales-returns/invoice-detail":
      return await saveReturnInvoiceDetailHandler(req, ctx);
    case "GET:/api/procurement/sales-returns/batch-options":
      return await resolveBatchNumberOptionsHandler(req, ctx);
    case "GET:/api/procurement/sales-returns/packing-order-options":
      return await resolveSalesReturnPackingOrderOptionsHandler(req, ctx);
    case "GET:/api/procurement/sales-returns/repack-sku-options":
      return await listRepackTargetSkuOptionsHandler(req, ctx);
    case "GET:/api/procurement/sales-returns/stroke-check-options":
      return await listSalesReturnStrokeCheckOptionsHandler(req, ctx);
    case "GET:/api/procurement/sales-returns/prodshade":
      return await resolveSalesReturnProdshadeHandler(req, ctx);
    case "GET:/api/procurement/sales-returns/pending-strokes":
      return await listPendingStrokesHandler(req, ctx);
    case "GET:/api/procurement/sales-returns/pending-genealogy":
    case "GET:/api/procurement/sales-returns/pending-process-entries":
    case "GET:/api/procurement/sales-returns/pending-packing-entries":
      return await listPendingGenealogyEntriesHandler(req, ctx);
    case "POST:/api/procurement/sales-orders-v2":
      return await createSalesOrderUnifiedHandler(req, ctx);
    case "GET:/api/procurement/sales-orders/fg-sku-options":
      return await listSalesOrderFgSkuOptionsHandler(req, ctx);
    case "GET:/api/procurement/sales-orders/sfg-material-options":
      return await listSalesOrderSfgMaterialOptionsHandler(req, ctx);
    case "GET:/api/procurement/sales-orders/stroke-check-options":
      return await listSalesOrderStrokeCheckOptionsHandler(req, ctx);
    case "GET:/api/procurement/sales-orders/address-options":
      return await listSalesOrderAddressOptionsHandler(req, ctx);
    // §4 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — SO01 MTS Excel Upload.
    case "GET:/api/procurement/sales-orders/draft-excel-upload":
      return await listDraftExcelUploadSalesOrdersHandler(req, ctx);
    case "POST:/api/procurement/sales-orders/excel-upload/review":
      return await reviewExcelUploadBatchHandler(req, ctx);
    case "POST:/api/procurement/sales-orders/excel-upload/submit":
      return await submitExcelUploadBatchHandler(req, ctx);

    // ── SO Map (SO01 Tab 2) — feasibility §133.9 ────────────────────────────
    case "GET:/api/procurement/so-map/so-list":
      return await listSoForMapHandler(req, ctx);
    case "GET:/api/procurement/so-map/fo-options":
      return await listFoOptionsForSoHandler(req, ctx);
    case "GET:/api/procurement/so-map/address-options":
      return await listCustomerAddressesForSoHandler(req, ctx);
    case "POST:/api/procurement/so-map/map-fo":
      return await mapSoLineToFoHandler(req, ctx);
    case "POST:/api/procurement/so-map/map-address":
      return await mapSoLineToCustomerAddressHandler(req, ctx);
    case "POST:/api/procurement/so-map/map-depot":
      return await mapSoLineToDepotHandler(req, ctx);
    case "POST:/api/procurement/so-map/save-group":
      return await saveSoMapGroupHandler(req, ctx);

    // §6 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — "Bulk DD SO Map", additive to
    // the SO Map block above, VDC-only. Shares PROC_SO_LIST/EDIT (same
    // resource as map-fo/map-address/save-group) -- no ACL change needed.
    case "POST:/api/procurement/so-map/bulk/preview":
      return await previewSoMapBulkUploadHandler(req, ctx);
    case "POST:/api/procurement/so-map/bulk/create-missing-gst-customers":
      return await createMissingGstCustomersForSoMapHandler(req, ctx);
    case "POST:/api/procurement/so-map/bulk/save-groups":
      return await saveSoMapBulkGroupsHandler(req, ctx);

    // §6 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — "Bulk DO Upload", additive to
    // SO03. Shares PROC_DO_CREATE (same resource as the v2 DO create/edit
    // routes below) -- no ACL change needed.
    case "POST:/api/procurement/delivery-orders-v2/bulk/preview":
      return await previewDoBulkUploadHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/bulk/save":
      return await saveDoBulkUploadHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders-v2/bulk/submission-status":
      return await getDoBulkSubmissionStatusHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders-v2/bulk/posting":
      return await listBulkPostingQueueHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/bulk/post":
      return await bulkPostDeliveryOrdersHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/bulk/posting/corrections":
      return await bulkPostingCorrectionsHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders-v2/bulk/scheduled-invoice-cancellation":
      return await listScheduledDdInvoiceCancellationHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/bulk/scheduled-invoice-cancellation/post":
      return await cancelScheduledDdInvoiceOnlyHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders-v2/bulk/vdc-truck-dispatch":
      return await listVdcTruckDispatchPendingHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/bulk/vdc-truck-dispatch/post":
      return await postVdcTruckDispatchUploadHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/bulk/vdc-truck-dispatch/check":
      return await checkVdcTruckDispatchUploadHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders-v2/bulk/find-by-fo":
      return await findDoByFoNumberHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/bulk/edit-transporter":
      return await editTransporterDetailsHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders-v2/apl-invoice-case":
      return await lookupAplInvoiceCaseHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/apl-invoice-case":
      return await saveAplInvoiceCaseHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/apl-invoice-case/cancel":
      return await cancelAplInvoiceCaseHandler(req, ctx);

    case "GET:/api/procurement/delivery-orders":
      return await listDeliveryOrdersHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders":
      return await createDeliveryOrderHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders/source-documents":
      return await listDOSourceDocumentsHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders/source-lines":
      return await listDOSourceLinesHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders/storage-locations":
      return await listDOStorageLocationOptionsHandler(req, ctx);

    // ── DO §133.12 unified multi-source redesign ────────────────────────────
    case "GET:/api/procurement/delivery-orders-v2/add-so-options":
      return await listDoAddSoOptionsHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders-v2/add-sto-options":
      return await listDoAddStoOptionsHandler(req, ctx);
    case "GET:/api/procurement/delivery-orders-v2/storage-options":
      return await listDoStorageOptionsHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2":
      return await createDeliveryOrderUnifiedHandler(req, ctx);
    case "POST:/api/procurement/delivery-orders-v2/direct-dispatch":
      return await createDeliveryOrderDirectDispatchHandler(req, ctx);

    // ── Additional Cost Category master — §133.13 ───────────────────────────
    case "GET:/api/procurement/additional-cost-categories":
      return await listAdditionalCostCategoriesHandler(req, ctx);
    case "POST:/api/procurement/additional-cost-categories":
      return await createAdditionalCostCategoryHandler(req, ctx);

    case "POST:/api/procurement/sales-invoices":
      return await createSalesInvoiceHandler(req, ctx);
    case "GET:/api/procurement/sales-invoices":
      return await listSalesInvoicesHandler(req, ctx);
    case "POST:/api/procurement/stos":
      return await createSTOHandler(req, ctx);
    case "GET:/api/procurement/stos":
      return await listSTOsHandler(req, ctx);
    case "GET:/api/procurement/stos/last-payment-term":
      return await getLastStoPaymentTermHandler(req, ctx);
    case "GET:/api/procurement/stos/lane-transit":
      return await getStoLaneTransitHandler(req, ctx);
    case "GET:/api/procurement/fg-stos/lane-transit":
      return await getStoLaneTransitHandler(req, ctx);
    case "GET:/api/procurement/fg-stos/materials":
      return await listFgStoMaterialsHandler(req, ctx);
    case "GET:/api/procurement/fg-stos/receiving-companies":
      return await listFgStoReceivingCompaniesHandler(req, ctx);
    case "GET:/api/procurement/fg-stos/last-payment-term":
      return await getLastStoPaymentTermHandler(req, ctx);
    case "POST:/api/procurement/fg-stos":
      return await createFgStoHandler(req, ctx);
    case "GET:/api/procurement/fg-stos":
      return await listFgStosHandler(req, ctx);
    case "POST:/api/procurement/purchase-orders":
      return await createPOHandler(req, ctx);
    case "GET:/api/procurement/purchase-orders":
      return await listPOsHandler(req, ctx);
    case "GET:/api/procurement/po-order-groups":
      return await listPOOrderGroupsHandler(req, ctx);
    case "GET:/api/procurement/po-lot-orders":
      return await listLotOrdersHandler(req, ctx);
    case "GET:/api/procurement/print-groups":
      return await lookupPrintGroupHandler(req, ctx);
    case "POST:/api/procurement/print-groups/log":
      return await createPrintLogHandler(req, ctx);
    case "GET:/api/procurement/po-filter-options":
      return await getPoFilterOptionsHandler(req, ctx);
    case "GET:/api/procurement/materials/uom-conversion":
      return await listMaterialUomConversionsForProcurementHandler(req, ctx);
    default:
      break;
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getPOHandler(req, ctx);
    }
    if (req.method === "PUT") {
      return await updatePOHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deletePOHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/po-order-groups\/[^/]+\/confirm$/.test(pathname) && req.method === "POST") {
    return await confirmPOOrderGroupHandler(req, ctx);
  }

  if (/^\/api\/procurement\/po-order-groups\/[^/]+\/approve$/.test(pathname) && req.method === "POST") {
    return await approvePOOrderGroupHandler(req, ctx);
  }

  if (/^\/api\/procurement\/po-order-groups\/[^/]+\/reject$/.test(pathname) && req.method === "POST") {
    return await rejectPOOrderGroupHandler(req, ctx);
  }

  if (/^\/api\/procurement\/po-order-groups\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getPOOrderGroupHandler(req, ctx);
  }

  if (/^\/api\/procurement\/csns\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getCSNHandler(req, ctx);
    }
    if (req.method === "PUT") {
      return await updateCSNHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/csns\/[^/]+\/(hold|release)$/.test(pathname) && req.method === "POST") {
    return await transitionCSNHoldHandler(req, ctx);
  }

  if (/^\/api\/procurement\/csns\/[^/]+\/sub-csns$/.test(pathname) && req.method === "POST") {
    return await createSubCSNHandler(req, ctx);
  }

  if (/^\/api\/procurement\/csns\/[^/]+\/sub-csns\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await deleteSubCSNHandler(req, ctx);
  }

  if (/^\/api\/procurement\/csns\/[^/]+\/history$/.test(pathname) && req.method === "GET") {
    return await listCsnFieldHistoryHandler(req, ctx);
  }

  if (/^\/api\/procurement\/csns\/[^/]+\/transform-to-sto$/.test(pathname) && req.method === "POST") {
    return await transformSubCSNToSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/csns\/[^/]+\/dispatch-qty\/preview$/.test(pathname) && req.method === "POST") {
    return await previewDispatchQtyAdjustmentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/csns\/[^/]+\/dispatch-qty\/confirm$/.test(pathname) && req.method === "POST") {
    return await confirmDispatchQtyAdjustmentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/tracker\/[^/]+\/inline$/.test(pathname) && req.method === "PUT") {
    return await inlineUpdateCSNHandler(req, ctx);
  }

  if (/^\/api\/procurement\/tracker\/layouts\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await deleteTrackerLayoutHandler(req, ctx);
  }

  if (/^\/api\/procurement\/mts-requirement\/layouts\/[^/]+\/set-default$/.test(pathname) && req.method === "POST") {
    return await setDefaultMtsReportLayoutHandler(req, ctx);
  }
  if (/^\/api\/procurement\/mts-requirement\/layouts\/[^/]+$/.test(pathname)) {
    if (req.method === "PATCH") return await updateMtsReportLayoutHandler(req, ctx);
    if (req.method === "DELETE") return await deleteMtsReportLayoutHandler(req, ctx);
  }

  if (/^\/api\/procurement\/report-layouts\/[^/]+\/set-default$/.test(pathname) && req.method === "POST") {
    return await setDefaultReportLayoutHandler(req, ctx);
  }

  if (/^\/api\/procurement\/planning\/sloc-groups\/[^/]+$/.test(pathname)) {
    if (req.method === "PUT") {
      return await updatePlanningSlocGroupHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deletePlanningSlocGroupHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/planning\/item-groups\/[^/]+$/.test(pathname)) {
    if (req.method === "PUT") {
      return await updatePlanningItemGroupHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deletePlanningItemGroupHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/report-layouts\/[^/]+$/.test(pathname)) {
    if (req.method === "PATCH") {
      return await updateReportLayoutHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deleteReportLayoutHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/payment-terms\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getPaymentTermsHandler(req, ctx);
    }
    if (req.method === "PUT") {
      return await updatePaymentTermsHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deletePaymentTermsHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/ports\/[^/]+$/.test(pathname)) {
    if (req.method === "PUT") {
      return await updatePortHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deletePortHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/transporters\/[^/]+$/.test(pathname)) {
    if (req.method === "PUT") return await updateTransporterHandler(req, ctx);
    if (req.method === "DELETE") return await deleteTransporterHandler(req, ctx);
  }

  if (/^\/api\/procurement\/number-series\/global\/[^/]+$/.test(pathname) && req.method === "PATCH") {
    return await updateGlobalStartingHandler(req, ctx);
  }

  if (/^\/api\/procurement\/number-series\/company\/[^/]+$/.test(pathname) && req.method === "PATCH") {
    return await updateCompanySeriesHandler(req, ctx);
  }

  if (/^\/api\/procurement\/number-series\/company\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await deleteCompanySeriesHandler(req, ctx);
  }

  if (/^\/api\/procurement\/number-series\/counters\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await deleteCompanyCounterHandler(req, ctx);
  }

  if (/^\/api\/procurement\/number-series\/company\/[^/]+\/[^/]+\/counters$/.test(pathname)) {
    if (req.method === "GET") {
      return await listCompanyCountersHandler(req, ctx);
    }
    if (req.method === "POST") {
      return await createCompanyCounterHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/opening-stock\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getOpeningStockDocumentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/opening-stock\/[^/]+\/lines$/.test(pathname) && req.method === "POST") {
    return await addOpeningStockLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/opening-stock\/[^/]+\/lines\/batch$/.test(pathname) && req.method === "PUT") {
    return await batchUpdateOpeningStockLinesHandler(req, ctx);
  }

  if (/^\/api\/procurement\/opening-stock\/[^/]+\/lines\/[^/]+$/.test(pathname)) {
    if (req.method === "PUT") {
      return await updateOpeningStockLineHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await removeOpeningStockLineHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/opening-stock\/[^/]+\/submit$/.test(pathname) && req.method === "POST") {
    return await submitOpeningStockDocumentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/opening-stock\/[^/]+\/approve$/.test(pathname) && req.method === "POST") {
    return await approveOpeningStockDocumentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/opening-stock\/[^/]+\/post$/.test(pathname) && req.method === "POST") {
    return await postOpeningStockDocumentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getPIDHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/count-workspace$/.test(pathname) && req.method === "GET") {
    return await getPIDCountWorkspaceHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/recount-workspace$/.test(pathname) && req.method === "GET") {
    return await getPIDRecountWorkspaceHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/items$/.test(pathname) && req.method === "POST") {
    return await addPIItemHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/items\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await removePIItemHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/items\/[^/]+\/count$/.test(pathname) && req.method === "PUT") {
    return await enterCountHandler(req, ctx);
  }

  // MI05 (IN09) — Change Count, §MI04-MI05-split-2026-08-14. Distinct route from MI04's /count.
  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/items\/[^/]+\/change-count$/.test(pathname) && req.method === "PUT") {
    return await changeCountHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/items\/[^/]+\/recount$/.test(pathname) && req.method === "POST") {
    return await requestRecountHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/submit$/.test(pathname) && req.method === "POST") {
    return await submitPIDForApprovalHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/reopen$/.test(pathname) && req.method === "POST") {
    return await reopenPIDHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelPIDHandler(req, ctx);
  }

  if (/^\/api\/procurement\/physical-inventory\/[^/]+\/post$/.test(pathname) && req.method === "POST") {
    return await postDifferencesHandler(req, ctx);
  }

  if (/^\/api\/procurement\/location-transfer-requests\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getLocationTransferRequestHandler(req, ctx);
    }
    if (req.method === "PUT" || req.method === "PATCH") {
      return await updateLocationTransferRequestHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/location-transfer-requests\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelLocationTransferRequestHandler(req, ctx);
  }

  if (/^\/api\/procurement\/location-transfer-postings\/[^/]+\/reverse$/.test(pathname) && req.method === "POST") {
    return await reverseLocationTransferPostingHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stock-status-change\/postings\/[^/]+\/approve$/.test(pathname) && req.method === "POST") {
    return await approveStockStatusChangePostingHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stock-status-change\/postings\/[^/]+\/reverse$/.test(pathname) && req.method === "POST") {
    return await reverseStockStatusChangePostingHandler(req, ctx);
  }

  if (/^\/api\/procurement\/port-transit\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await deleteTransitTimeHandler(req, ctx);
  }

  if (/^\/api\/procurement\/lead-times\/import\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await deleteImportLeadTimeHandler(req, ctx);
  }

  if (/^\/api\/procurement\/lead-times\/import\/[^/]+$/.test(pathname) && req.method === "PATCH") {
    return await updateImportLeadTimeHandler(req, ctx);
  }

  if (/^\/api\/procurement\/lead-times\/company\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await deleteCompanyLeadTimeHandler(req, ctx);
  }

  if (/^\/api\/procurement\/lead-times\/company\/[^/]+$/.test(pathname) && req.method === "PATCH") {
    return await updateCompanyLeadTimeHandler(req, ctx);
  }

  if (/^\/api\/procurement\/lead-times\/domestic\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await deleteDomesticLeadTimeHandler(req, ctx);
  }

  if (/^\/api\/procurement\/lead-times\/domestic\/[^/]+$/.test(pathname) && req.method === "PATCH") {
    return await updateDomesticLeadTimeHandler(req, ctx);
  }

  if (/^\/api\/procurement\/chas\/[^/]+\/ports\/[^/]+$/.test(pathname)) {
    if (req.method === "DELETE") {
      return await unmapCHAPortHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/chas\/[^/]+\/ports$/.test(pathname)) {
    if (req.method === "GET") {
      return await listCHAPortsHandler(req, ctx);
    }
    if (req.method === "POST") {
      return await mapCHAToPortHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/chas\/[^/]+$/.test(pathname)) {
    if (req.method === "PATCH") {
      return await updateCHAHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deleteCHAHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/gate-entries\/[^/]+\/prune$/.test(pathname) && req.method === "POST") {
    return await pruneGateEntryHandler(req, ctx);
  }

  if (/^\/api\/procurement\/gate-entries\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getGateEntryHandler(req, ctx);
    }
    if (req.method === "PUT") {
      return await updateGateEntryHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/gate-exits\/inbound\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getGateExitInboundHandler(req, ctx);
  }

  if (/^\/api\/procurement\/grns\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getGRNHandler(req, ctx);
    }
    if (req.method === "PUT") {
      return await updateGRNDraftHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/grns\/[^/]+\/post$/.test(pathname) && req.method === "POST") {
    return await postGRNHandler(req, ctx);
  }

  if (/^\/api\/procurement\/grns\/[^/]+\/reverse$/.test(pathname) && req.method === "POST") {
    return await reverseGRNHandler(req, ctx);
  }

  if (/^\/api\/procurement\/invoice-verifications\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getIVHandler(req, ctx);
  }

  if (/^\/api\/procurement\/invoice-verifications\/[^/]+\/lines$/.test(pathname) && req.method === "POST") {
    return await addIVLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/invoice-verifications\/[^/]+\/lines\/[^/]+$/.test(pathname) && req.method === "DELETE") {
    return await removeIVLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/invoice-verifications\/[^/]+\/run-match$/.test(pathname) && req.method === "POST") {
    return await runMatchHandler(req, ctx);
  }

  if (/^\/api\/procurement\/invoice-verifications\/[^/]+\/post$/.test(pathname) && req.method === "POST") {
    return await postIVHandler(req, ctx);
  }

  if (/^\/api\/procurement\/ac01\/grns\/[^/]+\/save$/.test(pathname) && req.method === "POST") {
    return await saveAC01GRNCostHandler(req, ctx);
  }

  if (/^\/api\/procurement\/ac01\/grns\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getAC01GRNHandler(req, ctx);
  }

  if (/^\/api\/procurement\/landed-costs\/by-grn\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getLandedCostForGRNHandler(req, ctx);
  }

  if (/^\/api\/procurement\/ptos\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getPTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/transfer-groups\/[^/]+\/toggle$/.test(pathname) && req.method === "POST") {
    return await toggleTransferGroupHandler(req, ctx);
  }

  if (/^\/api\/procurement\/returnable-transfers\/[^/]+\/receive$/.test(pathname) && req.method === "POST") {
    return await receiveReturnableTransferHandler(req, ctx);
  }

  if (/^\/api\/procurement\/returnable-transfers\/[^/]+\/reverse$/.test(pathname) && req.method === "POST") {
    return await reverseReturnableTransferHandler(req, ctx);
  }

  if (/^\/api\/procurement\/returnable-transfers\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getReturnableTransferHandler(req, ctx);
  }

  if (/^\/api\/procurement\/settlements\/[^/]+\/print$/.test(pathname) && req.method === "GET") {
    return await getSettlementPrintDataHandler(req, ctx);
  }

  if (/^\/api\/procurement\/ptos\/[^/]+\/approve$/.test(pathname) && req.method === "POST") {
    return await approvePTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/ptos\/[^/]+\/one-step$/.test(pathname) && req.method === "POST") {
    return await oneStepTransferHandler(req, ctx);
  }

  if (/^\/api\/procurement\/ptos\/[^/]+\/issue$/.test(pathname) && req.method === "POST") {
    return await issueTransferHandler(req, ctx);
  }

  if (/^\/api\/procurement\/ptos\/[^/]+\/receive$/.test(pathname) && req.method === "POST") {
    return await receiveTransferHandler(req, ctx);
  }

  if (/^\/api\/procurement\/ptos\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelPTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/landed-costs\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getLandedCostHandler(req, ctx);
  }

  if (/^\/api\/procurement\/landed-costs\/[^/]+\/lines$/.test(pathname) && req.method === "POST") {
    return await addLCLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/landed-costs\/[^/]+\/lines\/[^/]+$/.test(pathname)) {
    if (req.method === "PUT") {
      return await updateLCLineHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deleteLCLineHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/landed-costs\/[^/]+\/post$/.test(pathname) && req.method === "POST") {
    return await postLandedCostHandler(req, ctx);
  }

  if (/^\/api\/procurement\/rtvs\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getRTVHandler(req, ctx);
  }

  if (/^\/api\/procurement\/rtvs\/[^/]+\/lines$/.test(pathname) && req.method === "POST") {
    return await addRTVLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/rtvs\/[^/]+\/post$/.test(pathname) && req.method === "POST") {
    return await postRTVHandler(req, ctx);
  }

  if (/^\/api\/procurement\/debit-notes\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getDebitNoteHandler(req, ctx);
  }

  if (/^\/api\/procurement\/debit-notes\/[^/]+\/mark-sent$/.test(pathname) && req.method === "POST") {
    return await markDebitNoteSentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/debit-notes\/[^/]+\/acknowledge$/.test(pathname) && req.method === "POST") {
    return await acknowledgeDebitNoteHandler(req, ctx);
  }

  if (/^\/api\/procurement\/debit-notes\/[^/]+\/settle$/.test(pathname) && req.method === "POST") {
    return await settleDebitNoteHandler(req, ctx);
  }

  if (/^\/api\/procurement\/exchange-refs\/[^/]+\/link-grn$/.test(pathname) && req.method === "PUT") {
    return await linkReplacementGRNHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-orders\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getSOHandler(req, ctx);
    }
    if (req.method === "PUT") {
      return await updateSOHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/delivery-orders-v2\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getDeliveryOrderUnifiedHandler(req, ctx);
  }
  if (/^\/api\/procurement\/delivery-orders-v2\/[^/]+$/.test(pathname) && req.method === "PUT") {
    return await updateDeliveryOrderUnifiedHandler(req, ctx);
  }

  // §133.13 -- IBN-driven multi-invoice preview + post, per DO.
  if (/^\/api\/procurement\/delivery-orders-v2\/[^/]+\/invoice-groups$/.test(pathname) && req.method === "GET") {
    return await previewInvoiceGroupsHandler(req, ctx);
  }
  if (/^\/api\/procurement\/delivery-orders-v2\/[^/]+\/pgi-invoice-groups$/.test(pathname) && req.method === "POST") {
    return await postPgiInvoiceGroupsDispatchAwareHandler(req, ctx);
  }
  if (/^\/api\/procurement\/delivery-orders-v2\/[^/]+\/vdc-invoice-only$/.test(pathname) && req.method === "POST") {
    return await createVdcInvoiceOnlyHandler(req, ctx);
  }
  if (/^\/api\/procurement\/delivery-orders-v2\/[^/]+\/vdc-cancel$/.test(pathname) && req.method === "POST") {
    return await cancelVdcDeliveryOrderHandler(req, ctx);
  }
  if (/^\/api\/procurement\/sales-invoices\/[^/]+\/vdc-pgi-only$/.test(pathname) && req.method === "POST") {
    return await completeVdcPgiOnlyHandler(req, ctx);
  }
  if (/^\/api\/procurement\/delivery-orders-v2\/[^/]+\/cancel-invoice-groups$/.test(pathname) && req.method === "POST") {
    return await cancelPgiInvoiceGroupsHandler(req, ctx);
  }
  if (/^\/api\/procurement\/delivery-orders-v2\/[^/]+\/amend-dispatch-details$/.test(pathname) && req.method === "POST") {
    return await amendDispatchDetailsHandler(req, ctx);
  }

  if (/^\/api\/procurement\/delivery-orders\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getDeliveryOrderHandler(req, ctx);
  }

  // AC08 -- Manual Costing Rate Entry detail + save, per SO line.
  if (/^\/api\/procurement\/manual-costing-rows\/[^/]+\/rates$/.test(pathname) && req.method === "POST") {
    return await saveManualCostingRatesHandler(req, ctx);
  }
  if (/^\/api\/procurement\/manual-costing-rows\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getManualCostingRowHandler(req, ctx);
  }

  if (/^\/api\/procurement\/delivery-orders\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelDeliveryOrderHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-orders\/[^/]+\/lines$/.test(pathname) && req.method === "PATCH") {
    return await updateSOLinesHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-orders\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelSOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-orders\/[^/]+\/issue$/.test(pathname) && req.method === "POST") {
    return await issueSOStockHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-orders\/[^/]+\/lines\/[^/]+\/knock-off$/.test(pathname) && req.method === "POST") {
    return await knockOffSOLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-invoices\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getSalesInvoiceHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-orders-v2\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelSalesOrderUnifiedHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-orders-v2\/[^/]+\/close$/.test(pathname) && req.method === "POST") {
    return await closeSalesOrderUnifiedHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-orders-v2\/[^/]+$/.test(pathname) && req.method === "PUT") {
    return await updateSalesOrderUnifiedHandler(req, ctx);
  }

  if (/^\/api\/procurement\/so-map\/[^/]+\/status$/.test(pathname) && req.method === "GET") {
    return await getSoMapStatusHandler(req, ctx);
  }
  if (/^\/api\/procurement\/so-map\/mts-fo-list$/.test(pathname) && req.method === "GET") {
    return await listMtsFoForCompanyHandler(req, ctx);
  }
  if (/^\/api\/procurement\/so-map\/[^/]+\/mts-fo-list$/.test(pathname) && req.method === "GET") {
    return await listMtsFoForSoHandler(req, ctx);
  }

  if (/^\/api\/procurement\/so-map\/[^/]+\/unmap$/.test(pathname) && req.method === "POST") {
    return await unmapSoAllocationHandler(req, ctx);
  }
  if (/^\/api\/procurement\/so-map\/groups\/[^/]+\/release$/.test(pathname) && req.method === "POST") {
    return await releaseSoMapGroupHandler(req, ctx);
  }
  if (/^\/api\/procurement\/so-map\/groups\/[^/]+\/revise-fo$/.test(pathname) && req.method === "POST") {
    return await reviseMtsFoNumberHandler(req, ctx);
  }
  if (/^\/api\/procurement\/so-map\/[^/]+\/release$/.test(pathname) && req.method === "POST") {
    return await releaseLegacySoMapMappingHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-invoices\/[^/]+\/post$/.test(pathname) && req.method === "POST") {
    return await postSalesInvoiceHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-invoices\/pgi$/.test(pathname) && req.method === "POST") {
    return await createPgiInvoiceHandler(req, ctx);
  }

  if (/^\/api\/procurement\/sales-invoices\/[^/]+\/reverse$/.test(pathname) && req.method === "POST") {
    return await reverseSalesInvoiceHandler(req, ctx);
  }

  if (/^\/api\/procurement\/fg-stos\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelFgStoHandler(req, ctx);
  }

  if (/^\/api\/procurement\/fg-stos\/[^/]+$/.test(pathname) && req.method === "GET") {
    return await getFgStoHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getSTOHandler(req, ctx);
    }
    if (req.method === "PUT") {
      return await updateSTOHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/reinstate$/.test(pathname) && req.method === "POST") {
    return await reinstateSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/crcp$/.test(pathname) && req.method === "PATCH") {
    return await setStoCrcpHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/effective-date$/.test(pathname) && req.method === "PATCH") {
    return await setStoEffectiveDateHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/lines\/[^/]+\/knock-off$/.test(pathname) && req.method === "POST") {
    return await knockOffSTOLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/confirm$/.test(pathname) && req.method === "POST") {
    return await confirmSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/approve$/.test(pathname) && req.method === "POST") {
    return await approveSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/reject$/.test(pathname) && req.method === "POST") {
    return await rejectSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/amend$/.test(pathname) && req.method === "PUT") {
    return await amendSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/approve-amendment$/.test(pathname) && req.method === "POST") {
    return await approveSTOAmendmentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/dispatch$/.test(pathname) && req.method === "POST") {
    return await dispatchSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/gate-exits\/outbound\/[^/]+\/weight$/.test(pathname) && req.method === "PUT") {
    return await updateGateExitOutboundWeightHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/confirm-receipt$/.test(pathname) && req.method === "POST") {
    return await confirmSTOReceiptHandler(req, ctx);
  }

  if (/^\/api\/procurement\/stos\/[^/]+\/close$/.test(pathname) && req.method === "POST") {
    return await closeSTOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/qa-documents\/[^/]+$/.test(pathname)) {
    if (req.method === "GET") {
      return await getQADocumentHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/qa-documents\/[^/]+\/test-lines$/.test(pathname) && req.method === "POST") {
    return await addTestLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/qa-documents\/[^/]+\/test-lines\/[^/]+$/.test(pathname)) {
    if (req.method === "PUT") {
      return await updateTestLineHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deleteTestLineHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/qa-documents\/[^/]+\/decision$/.test(pathname) && req.method === "POST") {
    return await submitUsageDecisionHandler(req, ctx);
  }

  if (/^\/api\/procurement\/qa-category-test-config\/[^/]+$/.test(pathname)) {
    if (req.method === "PATCH") {
      return await updateCategoryTestConfigHandler(req, ctx);
    }
    if (req.method === "DELETE") {
      return await deleteCategoryTestConfigHandler(req, ctx);
    }
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/confirm$/.test(pathname) && req.method === "POST") {
    return await confirmPOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/approve$/.test(pathname) && req.method === "POST") {
    return await approvePOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/reject$/.test(pathname) && req.method === "POST") {
    return await rejectPOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/amend$/.test(pathname) && req.method === "PUT") {
    return await amendPOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/approve-amendment$/.test(pathname) && req.method === "POST") {
    return await approveAmendmentHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/cancel$/.test(pathname) && req.method === "POST") {
    return await cancelPOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/reinstate$/.test(pathname) && req.method === "POST") {
    return await reinstatePOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/lines\/[^/]+\/knock-off$/.test(pathname) && req.method === "POST") {
    return await knockOffPOLineHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/knock-off$/.test(pathname) && req.method === "POST") {
    return await knockOffPOHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/crcp$/.test(pathname) && req.method === "PATCH") {
    return await setPoCrcpHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/effective-date$/.test(pathname) && req.method === "PATCH") {
    return await setPoEffectiveDateHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/continuity$/.test(pathname) && req.method === "GET") {
    return await getPoContinuityHandler(req, ctx);
  }

  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/continuity$/.test(pathname) && req.method === "PUT") {
    return await setPoContinuityHandler(req, ctx);
  }

  // Section 145 -- Bulk "Order in LOT": Lot Amend (add lots, goes to approval).
  if (/^\/api\/procurement\/purchase-orders\/[^/]+\/lots$/.test(pathname) && req.method === "POST") {
    return await addPoLotsHandler(req, ctx);
  }

  return null;
}
