import { SCREEN_TYPE } from "../../../screenTypes.js";

export const OPERATION_SCREENS = Object.freeze({
  OM_MATERIAL_LIST: {
    screen_code: "OM_MATERIAL_LIST",
    route: "/dashboard/om/materials",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_MATERIAL_DETAIL: {
    screen_code: "OM_MATERIAL_DETAIL",
    route: "/dashboard/om/material/detail",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_VENDOR_LIST: {
    screen_code: "OM_VENDOR_LIST",
    route: "/dashboard/om/vendors",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_VENDOR_DETAIL: {
    screen_code: "OM_VENDOR_DETAIL",
    route: "/dashboard/om/vendor/detail",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_ASL_LIST: {
    screen_code: "OM_ASL_LIST",
    route: "/dashboard/om/vendor-material-infos",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_ASL_CREATE: {
    screen_code: "OM_ASL_CREATE",
    route: "/dashboard/om/vendor-material-info/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_ASL_DETAIL: {
    screen_code: "OM_ASL_DETAIL",
    route: "/dashboard/om/vendor-material-info/detail",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_CUSTOMER_LIST: {
    screen_code: "OM_CUSTOMER_LIST",
    route: "/dashboard/om/customers",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_CUSTOMER_CREATE: {
    screen_code: "OM_CUSTOMER_CREATE",
    route: "/dashboard/om/customer/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  OM_CUSTOMER_DETAIL: {
    screen_code: "OM_CUSTOMER_DETAIL",
    route: "/dashboard/om/customer/detail",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §129.6/129.8 — Parent Company (Bill-To) + VDC master. No new tx_code/menu
  // row — reused MM04's own ACL, reached via an in-app link, not the sidebar.
  OM_VDC_PARENT_COMPANY_MASTER: {
    screen_code: "OM_VDC_PARENT_COMPANY_MASTER",
    route: "/dashboard/om/customer/vdc-parent-company",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // 2026-08-22 — dedicated bulk Address<->VDC/DC mapping workspace (business
  // owner's explicit ask; the only mapping UI before this was the per-address
  // picker buried inside CustomerEditForm.jsx, no multi-select). Same reused
  // MM04 ACL, no new tx_code/menu row.
  OM_CUSTOMER_ADDRESS_VDC_MAPPING: {
    screen_code: "OM_CUSTOMER_ADDRESS_VDC_MAPPING",
    route: "/dashboard/om/customer/address-vdc-mapping",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_LIST: {
    screen_code: "PROC_PO_LIST",
    route: "/dashboard/procurement/purchase-orders",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_CREATE: {
    screen_code: "PROC_PO_CREATE",
    route: "/dashboard/procurement/purchase-orders/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_CREATE_OPENING: {
    screen_code: "PROC_PO_CREATE_OPENING",
    route: "/dashboard/procurement/purchase-orders/create-opening",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // Section 145 -- Bulk "Order in LOT": the Lot Amend list, reached by the "Lot Amend" button on
  // the PO page and the Legacy PO page. Authority is the same as amending a PO (PROC_PO_CREATE:EDIT
  // at the API); no menu row of its own.
  PROC_PO_LOT_AMEND: {
    screen_code: "PROC_PO_LOT_AMEND",
    route: "/dashboard/procurement/purchase-orders/lot-amend",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_DETAIL: {
    screen_code: "PROC_PO_DETAIL",
    route: "/dashboard/procurement/purchase-orders/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_ORDER_APPROVALS: {
    screen_code: "PROC_PO_ORDER_APPROVALS",
    route: "/dashboard/procurement/po-order-groups",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_ORDER_DETAIL: {
    screen_code: "PROC_PO_ORDER_DETAIL",
    route: "/dashboard/procurement/po-order-groups/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_CSN_DETAIL: {
    screen_code: "PROC_CSN_DETAIL",
    route: "/dashboard/procurement/csns/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_CSN_TRACKER: {
    screen_code: "PROC_CSN_TRACKER",
    route: "/dashboard/procurement/csn-tracker",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_CSN_ALERTS: {
    screen_code: "PROC_CSN_ALERTS",
    route: "/dashboard/procurement/csn-alerts",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GATE_ENTRY_LIST: {
    screen_code: "PROC_GATE_ENTRY_LIST",
    route: "/dashboard/procurement/gate-entries",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GATE_ENTRY_CREATE: {
    screen_code: "PROC_GATE_ENTRY_CREATE",
    route: "/dashboard/procurement/gate-entries/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GATE_ENTRY_DETAIL: {
    screen_code: "PROC_GATE_ENTRY_DETAIL",
    route: "/dashboard/procurement/gate-entries/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GATE_EXIT_INBOUND_DETAIL: {
    screen_code: "PROC_GATE_EXIT_INBOUND_DETAIL",
    route: "/dashboard/procurement/gate-exits/inbound/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GATE_EXIT: {
    screen_code: "PROC_GATE_EXIT",
    route: "/dashboard/procurement/gate-exit",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GATE_REPORT: {
    screen_code: "PROC_GATE_REPORT",
    route: "/dashboard/procurement/gate-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GRN_LIST: {
    screen_code: "PROC_GRN_LIST",
    route: "/dashboard/procurement/grns",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GRN_DETAIL: {
    screen_code: "PROC_GRN_DETAIL",
    route: "/dashboard/procurement/grns/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_GRN_POST_FLOW: {
    screen_code: "PROC_GRN_POST_FLOW",
    route: "/dashboard/procurement/grns/post",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §3.9.2 "GRN Invoice Mapping" (2026-10-02) — companion page, reuses PROC_GRN_LIST's ACL.
  PROC_GRN_INVOICE_MAPPING: {
    screen_code: "PROC_GRN_INVOICE_MAPPING",
    route: "/dashboard/procurement/grns/invoice-mapping",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_QA_QUEUE: {
    screen_code: "PROC_QA_QUEUE",
    route: "/dashboard/procurement/qa-queue",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_STO_LIST: {
    screen_code: "PROC_STO_LIST",
    route: "/dashboard/procurement/stos",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_STO_CREATE: {
    screen_code: "PROC_STO_CREATE",
    route: "/dashboard/procurement/stos/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_STO_CREATE_OPENING: {
    screen_code: "PROC_STO_CREATE_OPENING",
    route: "/dashboard/procurement/stos/create-opening",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_STO_DETAIL: {
    screen_code: "PROC_STO_DETAIL",
    route: "/dashboard/procurement/stos/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_STO_PRINT: {
    screen_code: "PROC_PO_STO_PRINT",
    route: "/dashboard/procurement/print",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_STO_PRINT_DETAIL: {
    screen_code: "PROC_PO_STO_PRINT_DETAIL",
    route: "/dashboard/procurement/print/group/:groupNumber",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PO_STO_PRINT_PREVIEW: {
    screen_code: "PROC_PO_STO_PRINT_PREVIEW",
    route: "/dashboard/procurement/print/preview",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_RTV_LIST: {
    screen_code: "PROC_RTV_LIST",
    route: "/dashboard/procurement/rtvs",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_RTV_CREATE: {
    screen_code: "PROC_RTV_CREATE",
    route: "/dashboard/procurement/rtvs/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_RTV_DETAIL: {
    screen_code: "PROC_RTV_DETAIL",
    route: "/dashboard/procurement/rtvs/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_DEBIT_NOTE_LIST: {
    screen_code: "PROC_DEBIT_NOTE_LIST",
    route: "/dashboard/procurement/debit-notes",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_DEBIT_NOTE_DETAIL: {
    screen_code: "PROC_DEBIT_NOTE_DETAIL",
    route: "/dashboard/procurement/debit-notes/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_EXCHANGE_REF_LIST: {
    screen_code: "PROC_EXCHANGE_REF_LIST",
    route: "/dashboard/procurement/exchange-refs",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_IV_LIST: {
    screen_code: "PROC_IV_LIST",
    route: "/dashboard/procurement/accounts/invoice-verifications",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_IV_CREATE: {
    screen_code: "PROC_IV_CREATE",
    route: "/dashboard/procurement/accounts/invoice-verifications/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_IV_DETAIL: {
    screen_code: "PROC_IV_DETAIL",
    route: "/dashboard/procurement/accounts/invoice-verifications/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_BLOCKED_IV_LIST: {
    screen_code: "PROC_BLOCKED_IV_LIST",
    route: "/dashboard/procurement/accounts/blocked-ivs",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PLANNING_VIEW: {
    screen_code: "PROC_PLANNING_VIEW",
    route: "/dashboard/procurement/planning",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // MTS Customer Plan (3 tabs: Plan Entry / Stroke & RM Primary / Plan Report).
  // Procurement menu group; tx code PO21 (owner approved 2026-10-14).
  PROC_MTS_CUSTOMER_PLAN: {
    screen_code: "PROC_MTS_CUSTOMER_PLAN",
    route: "/dashboard/procurement/mts-customer-plan",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // PO22 Requirement (2 tabs: Requirement Report / Material Settings).
  // Procurement menu group; tx code PO22 (owner brief 2026-10-16).
  PROC_MTS_REQUIREMENT: {
    screen_code: "PROC_MTS_REQUIREMENT",
    route: "/dashboard/procurement/mts-requirement",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // PO25 Material Requirement by Group (read-only report, everyone within their company scope).
  PROC_MTS_MATERIAL_REQ_BY_GROUP: {
    screen_code: "PROC_MTS_MATERIAL_REQ_BY_GROUP",
    route: "/dashboard/procurement/material-requirement-by-group",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // Historical Operations Import. Separate authority from PO21; tx code POTMP.
  PROC_HISTORICAL_OPERATIONS_IMPORT: {
    screen_code: "PROC_HISTORICAL_OPERATIONS_IMPORT",
    route: "/dashboard/procurement/historical-operations-import",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PLANT_TRANSFER_LIST: {
    screen_code: "PROC_PLANT_TRANSFER_LIST",
    route: "/dashboard/procurement/transfer",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PLANT_TRANSFER_DETAIL: {
    screen_code: "PROC_PLANT_TRANSFER_DETAIL",
    route: "/dashboard/procurement/transfer/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // Bulk Component Map -- reachable from both AC01 (PROC_IV_LIST) and PO12
  // Tab 1 (PROC_PLANT_TRANSFER_LIST), no own tx_code/menu row (shared tool,
  // same pattern as Settlement below). Same bug shape as
  // PROC_PLANT_TRANSFER_SETTLEMENT: the button only called plain navigate(),
  // never openScreen(), so the active screen stayed on AC01/PO12 while the
  // URL moved, and NavigationStackBridge kept snapping the URL straight back
  // (flicker, no console error). Found live 2026-10-07 (business owner).
  PROC_BULK_COMPONENT_MAP: {
    screen_code: "PROC_BULK_COMPONENT_MAP",
    route: "/dashboard/procurement/accounts/bulk-component-map",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // PO12 Settlement + print, and PO12 Tab 2's own Delivery Challan print --
  // same bug shape as PROC_DO_EDIT/PROC_SALES_RETURN_CREATE above. These
  // buttons only called plain navigate(), never openScreen(), so the active
  // screen stayed PROC_PLANT_TRANSFER_LIST while the URL moved -- and
  // NavigationStackBridge kept snapping the URL straight back (flicker,
  // no console error). Found live in Prod 2026-10-06 (business owner) --
  // the routeIndex.js companion-route fix (commit 76b96f3) only handled the
  // ACL-authorization layer, same miss as the SO05 incident.
  PROC_PLANT_TRANSFER_SETTLEMENT: {
    screen_code: "PROC_PLANT_TRANSFER_SETTLEMENT",
    route: "/dashboard/procurement/transfer/settlement",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },
  PROC_PLANT_TRANSFER_SETTLEMENT_PRINT: {
    screen_code: "PROC_PLANT_TRANSFER_SETTLEMENT_PRINT",
    route: "/dashboard/procurement/settlements/:id/print",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },
  PROC_RETURNABLE_TRANSFER_PRINT: {
    screen_code: "PROC_RETURNABLE_TRANSFER_PRINT",
    route: "/dashboard/procurement/returnable-transfers/:id/print",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_STOCK_LEDGER: {
    screen_code: "PROC_STOCK_LEDGER",
    route: "/dashboard/procurement/reports/stock-ledger",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_CURRENT_STOCK: {
    screen_code: "PROC_CURRENT_STOCK",
    route: "/dashboard/procurement/reports/current-stock",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_STOCK_HISTORY: {
    screen_code: "PROC_STOCK_HISTORY",
    route: "/dashboard/procurement/reports/stock-history",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_RESERVATION_LIST: {
    screen_code: "PROC_RESERVATION_LIST",
    route: "/dashboard/procurement/reports/reservation-list",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_STOCK_STATUS_CHANGE: {
    screen_code: "PROD_STOCK_STATUS_CHANGE",
    route: "/dashboard/procurement/stock-status-change",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_STOCK_VALUATION: {
    screen_code: "PROC_STOCK_VALUATION",
    route: "/dashboard/procurement/reports/stock-valuation",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_LC_LIST: {
    screen_code: "PROC_LC_LIST",
    route: "/dashboard/procurement/accounts/landed-costs",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_LC_DETAIL: {
    screen_code: "PROC_LC_DETAIL",
    route: "/dashboard/procurement/accounts/landed-costs/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_SO_LIST: {
    screen_code: "PROC_SO_LIST",
    route: "/dashboard/procurement/sales-orders",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_SO_CREATE: {
    screen_code: "PROC_SO_CREATE",
    route: "/dashboard/procurement/sales-orders/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_FG_STO_LIST: {
    screen_code: "PROC_FG_STO_LIST",
    route: "/dashboard/procurement/sales-orders/fg-sto",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_FG_STO_DETAIL: {
    screen_code: "PROC_FG_STO_DETAIL",
    route: "/dashboard/procurement/sales-orders/fg-sto/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_SO_DETAIL: {
    screen_code: "PROC_SO_DETAIL",
    route: "/dashboard/procurement/sales-orders/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_SALES_RETURN_LIST: {
    screen_code: "PROC_SALES_RETURN_LIST",
    route: "/dashboard/procurement/sales/sales-return",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // SO05's Create and Invoice Posting sub-pages -- same shape as PROC_DO_EDIT
  // above. SO05ListPage's buttons only called plain navigate() with no
  // matching screen code, so the active screen stayed PROC_SALES_RETURN_LIST
  // while the URL moved to /create or /invoices, and NavigationStackBridge
  // snapped the URL straight back -- a flicker back to this same list page,
  // no console error. Found live 2026-09-25, business owner.
  PROC_SALES_RETURN_CREATE: {
    screen_code: "PROC_SALES_RETURN_CREATE",
    route: "/dashboard/procurement/sales/sales-return/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_SALES_RETURN_INVOICE_POSTING: {
    screen_code: "PROC_SALES_RETURN_INVOICE_POSTING",
    route: "/dashboard/procurement/sales/sales-return/invoices",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // SO01 Tab 2 — feasibility §133.9. Same PROC_SO_LIST resource, EDIT action.
  PROC_SO_MAP: {
    screen_code: "PROC_SO_MAP",
    route: "/dashboard/procurement/sales-orders/map",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §4.2 (FG-STO-MTS-DISPATCH-DESIGN-DOC.md) — SO01's "Draft SO and Excel
  // Upload" button. Same PROC_SO_LIST resource as the rest of SO01's lists.
  PROC_SO_DRAFT_EXCEL_UPLOAD: {
    screen_code: "PROC_SO_DRAFT_EXCEL_UPLOAD",
    route: "/dashboard/procurement/sales-orders/draft-excel-upload",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_DO_LIST: {
    screen_code: "PROC_DO_LIST",
    route: "/dashboard/procurement/delivery-orders",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_DO_CREATE: {
    screen_code: "PROC_DO_CREATE",
    route: "/dashboard/procurement/delivery-orders/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_DO_DETAIL: {
    screen_code: "PROC_DO_DETAIL",
    route: "/dashboard/procurement/delivery-orders/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §133.12 Edit DO -- reopens DO01CreatePage at .../:id/edit. This screen
  // code was missing entirely: DODetailPage's openEdit() called plain
  // navigate() without ever pushing a matching stack entry, so the "active
  // screen" stayed PROC_DO_DETAIL (pointing at the non-/edit route) while
  // the URL moved to /edit -- every other full-page navigation in this app
  // pushes its own screen code first (see PROC_DO_CREATE/PROC_DO_DETAIL
  // above). Found live 2026-09-05, business owner (flicker, stays on
  // detail page, no console error).
  PROC_DO_EDIT: {
    screen_code: "PROC_DO_EDIT",
    route: "/dashboard/procurement/delivery-orders/:id/edit",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_INV_LIST: {
    screen_code: "PROC_INV_LIST",
    route: "/dashboard/procurement/sales-invoices",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_INV_DETAIL: {
    screen_code: "PROC_INV_DETAIL",
    route: "/dashboard/procurement/sales-invoices/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // SO04 -- item-wise Dispatch Report (Tally reconciliation view), same
  // GRP_ACL_SALES group as SO01/SO02/SO03.
  PROC_DISPATCH_REPORT: {
    screen_code: "PROC_DISPATCH_REPORT",
    route: "/dashboard/procurement/sales/dispatch-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // PO24 -- PO Status (Procurement menu): per vendor / PO / material line, with Knock-off and Cancel PO.
  PROC_PO_STATUS_REPORT: {
    screen_code: "PROC_PO_STATUS_REPORT",
    route: "/dashboard/procurement/po-status",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // PO23 -- GRN Receiving Report (Receiving menu): per gate entry PO line and GRN, visible to everyone (company scoped).
  PROC_GRN_RECEIVING_REPORT: {
    screen_code: "PROC_GRN_RECEIVING_REPORT",
    route: "/dashboard/procurement/grn-receiving-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // SO06 -- FG Movement Report (Opening / Production / PID / Dispatch / Closing / In QA / Blocked per FG SKU, by PO21 Mother and
  // Child group), Sales menu, visible to everyone; every company is checked against the caller's own on the backend.
  PROC_FG_MOVEMENT_REPORT: {
    screen_code: "PROC_FG_MOVEMENT_REPORT",
    route: "/dashboard/procurement/sales/fg-movement-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §113.15 -- Stage 3 PGI + Invoice creation flow, entered from SO02
  // (PROC_INV_LIST, now the DO/PGI queue) by picking a CREATED DO.
  PROC_INV_PGI_CREATE: {
    screen_code: "PROC_INV_PGI_CREATE",
    route: "/dashboard/procurement/sales-invoices/pgi/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_INV_PRINT: {
    screen_code: "PROC_INV_PRINT",
    route: "/dashboard/procurement/sales-invoices/:id/print",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §133.13 -- IBN-driven, multi-group SO02 PGI/Invoice flow. This must have
  // its own stack screen so its route and dcId context cannot be restored to
  // the legacy single-invoice PGI screen above.
  PROC_INV_PGI_GROUPS: {
    screen_code: "PROC_INV_PGI_GROUPS",
    route: "/dashboard/procurement/sales-invoices/pgi-groups",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // SO02 "Bulk Posting" (Invoice + PGI for Bulk-DO-Upload DOs). It was
  // routed in AppRouter but never registered here, so opening it bounced
  // the user back to the dashboard as an unknown screen.
  PROC_INV_BULK_POSTING: {
    screen_code: "PROC_INV_BULK_POSTING",
    route: "/dashboard/procurement/sales-invoices/bulk-posting",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },
  // SO02 quarter-close review/cancellation companion.  It retains SO02's
  // existing PROC_INV_LIST ACL resource and is not a sidebar menu item.
  PROC_INV_SCHEDULED_CANCELLATION: {
    screen_code: "PROC_INV_SCHEDULED_CANCELLATION",
    route: "/dashboard/procurement/sales-invoices/scheduled-cancellation",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_OPENING_STOCK_LIST: {
    screen_code: "PROC_OPENING_STOCK_LIST",
    route: "/dashboard/procurement/opening-stock",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_OPENING_STOCK_DETAIL: {
    screen_code: "PROC_OPENING_STOCK_DETAIL",
    route: "/dashboard/procurement/opening-stock/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_OPENING_STOCK_APPROVAL: {
    screen_code: "PROC_OPENING_STOCK_APPROVAL",
    route: "/dashboard/procurement/opening-stock/approval",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PI_LIST: {
    screen_code: "PROC_PI_LIST",
    route: "/dashboard/procurement/physical-inventory",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PI_DETAIL: {
    screen_code: "PROC_PI_DETAIL",
    route: "/dashboard/procurement/physical-inventory/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §119.4 — dedicated Create page (MI01), companion (no menu_master row, uses PROC_PI_LIST's
  // own ACL resource — Auditor-only EDIT tier).
  PROC_PI_CREATE: {
    screen_code: "PROC_PI_CREATE",
    route: "/dashboard/procurement/physical-inventory/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §MI04-MI05-split-2026-08-14 — MI04, tx_code IN08. Standalone ACL resource (own menu_master
  // row) with its own endpoint (changeCountHandler is the MI05 sibling) — same WRITE-tier
  // authority as before, business owner directive was "no ACL decision change", only the
  // resource identity became real (matches SAP's genuinely separate MI04 transaction).
  // Blind — never shows book_qty, that split happened 2026-08-14 too (see PIDocumentDetailPage).
  // §MI04-MI05-sidebar-restore (2026-08-15) — canonical route is now id-less (sidebar-linked,
  // SAP T-code style: user types the PID number on Page 1). The companion :id/count route still
  // exists in AppRouter.jsx for direct-jump buttons (PID Detail, MI05's own cross-link) — it is
  // NOT this screen_code's own route, so it doesn't need its own SCREEN_REGISTRY entry
  // (companionRoutePairs in routeIndex.js covers its reachability).
  PROC_PI_COUNT_ENTRY: {
    screen_code: "PROC_PI_COUNT_ENTRY",
    route: "/dashboard/procurement/physical-inventory/count",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §MI04-MI05-split-2026-08-14 — MI05, tx_code IN09. Standalone ACL resource, own endpoint
  // (PUT .../change-count). Only reachable once MI04 has locked (status COUNTED) — full re-edit
  // + Submit for Approval. §MI04-MI05-sidebar-restore — same id-less canonical route as MI04
  // above; companion :id/recount route still exists for direct-jump buttons.
  PROC_PI_RECOUNT: {
    screen_code: "PROC_PI_RECOUNT",
    route: "/dashboard/procurement/physical-inventory/recount",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §119.4/§119.15 — MI21 print/count-sheet, companion.
  PROC_PI_PRINT: {
    screen_code: "PROC_PI_PRINT",
    route: "/dashboard/procurement/physical-inventory/:id/print",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // §119.15 — MI20 (IN07), standalone, own tx_code/ACL resource (PROC_PI_DIFFERENCES).
  PROC_PI_DIFFERENCES: {
    screen_code: "PROC_PI_DIFFERENCES",
    route: "/dashboard/procurement/physical-inventory-differences",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_LOC_TRANSFER_REQ: {
    screen_code: "PROC_LOC_TRANSFER_REQ",
    route: "/dashboard/procurement/location-transfer",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_LOC_TRANSFER_REQ_CREATE: {
    screen_code: "PROC_LOC_TRANSFER_REQ_CREATE",
    route: "/dashboard/procurement/location-transfer/create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_LOC_TRANSFER_REQ_DETAIL: {
    screen_code: "PROC_LOC_TRANSFER_REQ_DETAIL",
    route: "/dashboard/procurement/location-transfer/:id",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_LOC_TRANSFER_POST: {
    screen_code: "PROC_LOC_TRANSFER_POST",
    route: "/dashboard/procurement/location-transfer/post",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PAYMENT_TERMS_MASTER: {
    screen_code: "PROC_PAYMENT_TERMS_MASTER",
    route: "/dashboard/procurement/masters/payment-terms",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PORT_MASTER: {
    screen_code: "PROC_PORT_MASTER",
    route: "/dashboard/procurement/masters/ports",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_PORT_TRANSIT_MASTER: {
    screen_code: "PROC_PORT_TRANSIT_MASTER",
    route: "/dashboard/procurement/masters/port-transit",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_MATERIAL_CATEGORY_MASTER: {
    screen_code: "PROC_MATERIAL_CATEGORY_MASTER",
    route: "/dashboard/procurement/masters/material-categories",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_IMPORT_LEAD_TIME_MASTER: {
    screen_code: "PROC_IMPORT_LEAD_TIME_MASTER",
    route: "/dashboard/procurement/masters/lead-times",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_TRANSPORTER_MASTER: {
    screen_code: "PROC_TRANSPORTER_MASTER",
    route: "/dashboard/procurement/masters/transporters",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROC_CHA_MASTER: {
    screen_code: "PROC_CHA_MASTER",
    route: "/dashboard/procurement/masters/cha",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // ── Gate-27: L3 Production ───────────────────────────────────────────────
  PROD_PLAN_FEED: {
    screen_code: "PROD_PLAN_FEED",
    route: "/dashboard/production/plan-feed",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_STROKE_MASTER: {
    screen_code: "PROD_STROKE_MASTER",
    route: "/dashboard/production/stroke-master",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_STROKE_APPROVAL: {
    screen_code: "PROD_STROKE_APPROVAL",
    route: "/dashboard/production/stroke-approval",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_CHANGE_BOM_ITEM: {
    screen_code: "PROD_CHANGE_BOM_ITEM",
    route: "/dashboard/production/change-bom-item",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_CHANGE_BOM_ITEM_APPROVAL: {
    screen_code: "PROD_CHANGE_BOM_ITEM_APPROVAL",
    route: "/dashboard/production/change-bom-approval",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_PACK_BOM_CREATE: {
    screen_code: "PROD_PACK_BOM_CREATE",
    route: "/dashboard/production/pack-bom-create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_PACK_BOM_APPROVAL: {
    screen_code: "PROD_PACK_BOM_APPROVAL",
    route: "/dashboard/production/pack-bom-approval",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_CHANGE_PACK_BOM: {
    screen_code: "PROD_CHANGE_PACK_BOM",
    route: "/dashboard/production/change-pack-bom",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_CHANGE_PACK_BOM_APPROVAL: {
    screen_code: "PROD_CHANGE_PACK_BOM_APPROVAL",
    route: "/dashboard/production/change-pack-bom-approval",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_PO_CREATE: {
    screen_code: "PROD_PO_CREATE",
    route: "/dashboard/production/po-create",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_PO_EDIT: {
    screen_code: "PROD_PO_EDIT",
    route: "/dashboard/production/po-edit",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_PO_FINAL: {
    screen_code: "PROD_PO_FINAL",
    route: "/dashboard/production/po-final",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_PO_VERIFY: {
    screen_code: "PROD_PO_VERIFY",
    route: "/dashboard/production/po-verify",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_MTS_PENDING_VERIFY: {
    screen_code: "PROD_MTS_PENDING_VERIFY",
    route: "/dashboard/production/mts-pending-verify",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_ORDER_LIST: {
    screen_code: "PROD_ORDER_LIST",
    route: "/dashboard/production/order-list",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_MTS_HOLD_TRAIL: {
    screen_code: "PROD_MTS_HOLD_TRAIL",
    route: "/dashboard/production/mts-hold-trail",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_MTS_FORMULATION_REPORT: {
    screen_code: "PROD_MTS_FORMULATION_REPORT",
    route: "/dashboard/production/mts-formulation-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_ORDER_INFO_SYSTEM: {
    screen_code: "PROD_ORDER_INFO_SYSTEM",
    route: "/dashboard/production/order-information-system",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_BATCH_VARIANCE: {
    screen_code: "PROD_BATCH_VARIANCE",
    route: "/dashboard/production/batch-variance",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_REVERSAL: {
    screen_code: "PROD_REVERSAL",
    route: "/dashboard/production/reversal",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_QA_QUEUE: {
    screen_code: "PROD_QA_QUEUE",
    route: "/dashboard/production/qa-queue",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_SFG_RESULT_RECORDING: {
    screen_code: "PROD_SFG_RESULT_RECORDING",
    route: "/dashboard/production/sfg-result-recording",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_BATCH_RELEASE: {
    screen_code: "PROD_BATCH_RELEASE",
    route: "/dashboard/production/batch-release",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_FG_STOCK_BREAKDOWN: {
    screen_code: "PROD_FG_STOCK_BREAKDOWN",
    route: "/dashboard/production/fg-stock-breakdown",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_PARTIAL_BATCH_REVERSAL: {
    screen_code: "PROD_PARTIAL_BATCH_REVERSAL",
    route: "/dashboard/production/partial-batch-reversal",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_PARTIAL_REVERSAL_REPORT: {
    screen_code: "PROD_PARTIAL_REVERSAL_REPORT",
    route: "/dashboard/production/partial-reversal-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_RM_PM_SALE_REPORT: {
    screen_code: "PROD_RM_PM_SALE_REPORT",
    route: "/dashboard/production/rm-pm-sale-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_EXCESS_CONSUMPTION_REPORT: {
    screen_code: "PROD_EXCESS_CONSUMPTION_REPORT",
    route: "/dashboard/production/excess-consumption-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  ACC_CONVERSION_COST: {
    screen_code: "ACC_CONVERSION_COST",
    route: "/dashboard/production/conversion-cost",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  ACC_COMPANY_VENDOR_CODE: {
    screen_code: "ACC_COMPANY_VENDOR_CODE",
    route: "/dashboard/production/company-vendor-code",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  ACC_AC07_ADMIX_COSTING: {
    screen_code: "ACC_AC07_ADMIX_COSTING",
    route: "/dashboard/production/admix-costing",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // AC08 -- Manual Costing Rate Entry, GRP_ACL_ACCOUNTS.
  ACC_MANUAL_COSTING_RATE: {
    screen_code: "ACC_MANUAL_COSTING_RATE",
    route: "/dashboard/procurement/accounts/manual-costing-rates",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // AC09 -- Batch Costing Report, GRP_ACL_ACCOUNTS.
  ACC_BATCH_COSTING_REPORT: {
    screen_code: "ACC_BATCH_COSTING_REPORT",
    route: "/dashboard/procurement/accounts/batch-costing-report",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  // AC10 -- Reco Data, GRP_ACL_ACCOUNTS.
  ACC_RECO_DATA: {
    screen_code: "ACC_RECO_DATA",
    route: "/dashboard/procurement/accounts/reco-data",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  ACC_AC05_MTS_SKU_COSTING: {
    screen_code: "ACC_AC05_MTS_SKU_COSTING",
    route: "/dashboard/production/ac05-mts-sku-costing",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  ACC_SLOC_COSTING_GROUP: {
    screen_code: "ACC_SLOC_COSTING_GROUP",
    route: "/dashboard/production/sloc-costing-group",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_OLD_PROCESS_PO: {
    screen_code: "PROD_OLD_PROCESS_PO",
    route: "/dashboard/production/old-process-po",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },

  PROD_OLD_PACKING_PO: {
    screen_code: "PROD_OLD_PACKING_PO",
    route: "/dashboard/production/old-packing-po",
    universe: "ACL",
    type: SCREEN_TYPE.FULL,
    keepAlive: false,
  },
});
