/*
 * File-Path: frontend/src/pages/dashboard/procurement/accounts/AC01Page.jsx
 * Domain: PROCUREMENT / ACCOUNTS
 * Purpose: AC01 GRN Landed Cost Hub — redesigned Invoice Verifications page.
 *          Row = one GRN. ErpDenseGrid (cell-level keyboard nav) + a center
 *          DrawerBase detail/edit panel, per the locked mockup spec
 *          (Artifact "AC01 GRN Cost Hub"). Also serves AC03 (view-only) via
 *          the `readOnly` prop — same component, no field/column differences,
 *          only editing is disabled.
 * Authority: Frontend
 * Claude direct-implemented (business owner directive 2026-08-21).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import DrawerBase from "../../../../components/layer/DrawerBase.jsx";
import ModalBase from "../../../../components/layer/ModalBase.jsx";
import GstInclusiveBackfillModal from "./GstInclusiveBackfillModal.jsx";
import ErpMasterListTemplate from "../../../../components/templates/ErpMasterListTemplate.jsx";
import TransactionCompanySelector from "../../../../components/inputs/TransactionCompanySelector.jsx";
import { resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import { useMenu } from "../../../../context/useMenu.js";
import { openScreenWithContext } from "../../../../navigation/screenStackEngine.js";
import { OPERATION_SCREENS } from "../../../../navigation/screens/projects/operationModule/operationScreens.js";
import {
  getAC01GRN,
  listAC01GRNs,
  listDeductionTypes,
  createDeductionType,
  saveAC01GRNCost,
  listTransporters,
  createTransporter,
} from "../procurementApi.js";
import {
  CHARGE_COST_TYPES,
  DUTY_LINE_TYPES,
  FINANCE_LINE_TYPES,
  toDDMMYYYY,
  formatNumberOrBlank,
  excelNumberOrBlank,
  udDotClass,
  dotFontArgb,
  paymentDotStatus,
  ac01SplitSummary,
  ratePerBaseUom,
} from "./ac01GridColumns.jsx";

const DATE_FIELD_OPTIONS = [
  { value: "invoice_date", label: "Invoice date" },
  { value: "grn_date", label: "GRN date" },
  { value: "posting_date", label: "Posting date" },
];

// The AC01 endpoint already supports offset pagination. Keep each request at
// the established 200-row size because the handler resolves a sizeable set of
// related GRN data per page, but assemble every page for this virtualized grid
// and its Excel export. A single `limit: 200` request silently hid all later
// GRNs (and exported only those same first 200 rows).
const AC01_LIST_PAGE_SIZE = 200;

function mergeComponents(componentPages) {
  const byKey = new Map();
  for (const components of componentPages) {
    for (const component of components ?? []) {
      if (component?.key && !byKey.has(component.key)) {
        byKey.set(component.key, component);
      }
    }
  }
  return [...byKey.values()];
}

async function listAllAC01GRNs(params) {
  const firstPage = await listAC01GRNs({
    ...params,
    limit: AC01_LIST_PAGE_SIZE,
    offset: 1,
  });
  const items = Array.isArray(firstPage?.items) ? [...firstPage.items] : [];
  const componentPages = [Array.isArray(firstPage?.components) ? firstPage.components : []];
  const total = Number(firstPage?.total ?? items.length);

  // Stop on an empty later page too: it prevents a bad/stale count from ever
  // creating an endless loop, while returning every successfully read row.
  for (let offset = items.length + 1; items.length < total; offset = items.length + 1) {
    const page = await listAC01GRNs({
      ...params,
      limit: AC01_LIST_PAGE_SIZE,
      offset,
    });
    const pageItems = Array.isArray(page?.items) ? page.items : [];
    if (pageItems.length === 0) break;
    items.push(...pageItems);
    componentPages.push(Array.isArray(page?.components) ? page.components : []);
  }

  return { items, total, components: mergeComponents(componentPages) };
}

const DUTY_COST_TYPES = new Set([
  "IMPORT_DUTY", "EXCISE_DUTY", "CST", "CUSTOMS_EDN_CESS", "ADDITIONAL_DUTY_IGST", "DUTY_SETOFF",
  "ENTRY_TAX", "CUSTOMS_DUTY",
]);
// Cost types that go through the CHA -- auto-defaults party_type to CHA and
// pre-fills cha_id from this GRN's own CSN when the user picks one of these.
const CHA_COST_TYPES = new Set(["CLEARING_CHARGES_CHA", "CHA_CHARGES"]);
// Which of the four parties (or "no party at all") a cost/deduction line's
// amount is actually owed to. Suggested payable per party is computed
// strictly from THIS GRN's own lines (never aggregated across other GRNs —
// that's AC02's future Vendor Ledger, a different layer). See
// ac01.handlers.ts's computeSuggestedPayables. NONE is for costs PACE pays
// straight to a third party outside this GRN's four tracked parties (Duty,
// paid to the government — business owner: "Duty amra di, seta amader hoye
// CHA dayna") — still adds to Landed Cost, owed to nobody here.
const PARTY_TYPE_OPTIONS = [
  { value: "VENDOR", label: "Vendor" },
  { value: "TRANSPORTER", label: "Transporter" },
  { value: "LAST_MILE_TRANSPORTER", label: "Last mile transporter" },
  { value: "CHA", label: "CHA" },
  { value: "NONE", label: "NA (paid directly, no party)" },
];

function toISODate(ddmmyyyy) {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(ddmmyyyy ?? "").trim());
  if (!match) return "";
  return `${match[3]}-${match[2]}-${match[1]}`;
}

// discrepancy_qty = ge_qty (Invoice Qty) - received_qty (GRN Qty), the exact
// formula grn.handlers.ts's create-time calc already uses -- positive means
// the invoice claimed more than what was actually received (shortage),
// negative means more was received than invoiced (excess).
function formatQtyVarianceNote(grn, invoiceQtyOverride) {
  if (!grn) return "";
  // Invoice Qty is editable in the drawer, so derive the variance live from
  // the draft value (same formula: invoice - received) instead of the stale
  // stored discrepancy_qty.
  const overrideNum = invoiceQtyOverride !== "" && invoiceQtyOverride != null ? Number(invoiceQtyOverride) : null;
  const discrepancy = overrideNum != null && !Number.isNaN(overrideNum) && grn.received_qty != null
    ? Number((overrideNum - Number(grn.received_qty)).toFixed(6))
    : grn.discrepancy_qty != null ? Number(grn.discrepancy_qty) : null;
  if (discrepancy == null || Number.isNaN(discrepancy) || discrepancy === 0) return "None";
  const magnitude = formatNumberOrBlank(Math.abs(discrepancy));
  return discrepancy > 0 ? `Shortage ${magnitude}` : `Excess ${magnitude}`;
}

function nextEmptyDeductionLine() {
  return { key: `new-${Date.now()}-${Math.random()}`, deduction_type_id: "", amount: "", percentage: "", round_off: "", in_landed: false, party_type: "VENDOR" };
}

function nextEmptyCostLine() {
  return {
    key: `new-${Date.now()}-${Math.random()}`,
    cost_type: "FREIGHT", amount: "", entry_mode: "AD_HOC", has_gst: false, gst_treatment: "EXCLUSIVE", gst_rate: "",
    bill_reference: "", bill_date: "", description: "", party_type: "VENDOR", cha_id: "",
  };
}

// Auto-default party (and CHA pre-fill) when the user picks a cost type --
// Duty-family types are always paid straight to the government (NONE);
// CHA-family types default to CHA, pre-filled from this GRN's own CSN. Any
// other type keeps whatever party the user already had selected.
function deriveDefaultsForCostType(costType, currentPartyType, defaultChaId) {
  if (DUTY_COST_TYPES.has(costType)) {
    return { party_type: "NONE", cha_id: "" };
  }
  if (CHA_COST_TYPES.has(costType)) {
    return { party_type: "CHA", cha_id: defaultChaId || "" };
  }
  return { party_type: currentPartyType, cha_id: "" };
}

// Real gap found live 2026-08-22 (business owner): Landed Cost Total,
// Landed Price/Unit, and the 4 Payable cards only ever showed the LAST
// SAVED state (from grnDetailQuery.data) -- editing a cost line, changing a
// party, or typing a new Confirmed Rate never recalculated anything until
// the user actually clicked Save and the round-trip came back. That defeats
// the entire point of a preview-before-save drawer. This mirrors
// save_ac01_grn_cost()'s exact math (migrations 20260821150000 through
// 20260822130000: gross-of-GST payable, PER_UOM qty multiplication,
// ADDITIONAL_DUTY_IGST full exclusion, NONE-party exclusion, Base-UoM
// per_pack_qty conversion) so the live preview and the real save always
// agree -- computed fresh from the CURRENT in-memory costLines/
// deductionLines/draft on every relevant change, not from the server.
// Foreign-currency PO (USD): PO/invoice rates are stored in the PO currency.
// The user never sees them in USD -- they enter the BOE exchange rate
// (INR per 1 unit of PO currency) and every rate/cost here is INR.
function grnFxRate(grn, draft) {
  const currency = String(grn?.po_currency_code ?? "INR").toUpperCase();
  if (currency === "INR") return 1;
  const entered = draft?.exchange_rate !== "" && draft?.exchange_rate != null ? Number(draft.exchange_rate) : 0;
  return Number.isFinite(entered) && entered > 0 ? entered : 0;
}

function computeLivePreview(grn, draft, costLines, deductionLines) {
  if (!grn || !draft) return null;
  const fxRate = grnFxRate(grn, draft);
  // Considered Qty (business owner, 2026-08-26) drives Payable + Landed
  // Cost/unit throughout -- never received_qty. Falls back to the fetched
  // grn.considered_qty, then Invoice Qty, matching the "always prefilled"
  // rule, if the draft field is somehow blank.
  const consideredQty = draft.considered_qty !== "" && draft.considered_qty != null
    ? Number(draft.considered_qty)
    : Number(grn.considered_qty ?? draft.invoice_qty ?? grn.ge_qty ?? grn.received_qty ?? 0);
  const perPackQty = grn.per_pack_qty != null ? Number(grn.per_pack_qty) : null;
  const hasPackConversion = perPackQty != null && perPackQty > 0;
  // draft.confirmed_rate is already INR (what the user types); the stored
  // fallbacks are in the PO currency and get converted with the BOE rate.
  const effectiveRate = draft.confirmed_rate !== "" && draft.confirmed_rate != null
    ? Number(draft.confirmed_rate)
    : (grn.confirmed_rate != null
      ? Number(grn.confirmed_rate)
      : grn.rate_confirmed === true && grn.invoice_rate != null
        ? Number(grn.invoice_rate)
        : grn.grn_rate != null
        ? Number(grn.grn_rate)
        : 0) * fxRate;
  const materialGstPct = draft.gst_pct !== "" && draft.gst_pct != null ? Number(draft.gst_pct) : (grn.gst_pct != null ? Number(grn.gst_pct) : 0);
  const purchaseCost = effectiveRate * consideredQty;
  const materialGstAmount = purchaseCost * materialGstPct / 100;
  const purchaseCostGross = purchaseCost + materialGstAmount;
  const baseUomRate = hasPackConversion ? effectiveRate / perPackQty : effectiveRate;
  const consideredQtyBase = hasPackConversion ? consideredQty * perPackQty : consideredQty;

  let totalCharges = 0;
  const chargesGross = { VENDOR: 0, TRANSPORTER: 0, LAST_MILE_TRANSPORTER: 0, CHA: 0 };
  for (const line of costLines) {
    if (line.amount === "" || line.amount == null) continue;
    let net = Number(line.amount);
    let gross = Number(line.amount);
    if (Number.isNaN(net)) continue;
    if (line.entry_mode === "PER_UOM") { net *= consideredQtyBase; gross *= consideredQtyBase; }
    if (line.cost_type === "ADDITIONAL_DUTY_IGST") net = 0;
    const gstRate = line.gst_rate === "" || line.gst_rate == null ? 0 : Number(line.gst_rate);
    if (line.has_gst && gstRate > 0) {
      if (line.gst_treatment === "INCLUSIVE") net = net / (1 + gstRate / 100);
      else if (line.gst_treatment === "EXCLUSIVE") gross = gross * (1 + gstRate / 100);
    }
    totalCharges += net;
    const party = line.party_type || "VENDOR";
    if (party !== "NONE") chargesGross[party] = (chargesGross[party] ?? 0) + gross;
  }

  let totalDeductions = 0;
  const deductionsFlat = { VENDOR: 0, TRANSPORTER: 0, LAST_MILE_TRANSPORTER: 0, CHA: 0 };
  for (const line of deductionLines) {
    if (line.amount === "" || line.amount == null) continue;
    const amount = Number(line.amount) + (line.round_off === "" || line.round_off == null ? 0 : Number(line.round_off));
    if (Number.isNaN(amount)) continue;
    if (line.in_landed) totalDeductions += amount;
    const party = line.party_type || "VENDOR";
    if (party !== "NONE") deductionsFlat[party] = (deductionsFlat[party] ?? 0) + amount;
  }

  const landedCostTotal = totalCharges + totalDeductions;
  const landedCostPerUnit = consideredQtyBase > 0 ? baseUomRate + landedCostTotal / consideredQtyBase : baseUomRate;

  return {
    // Item Value -- business owner, 2026-08-22: "amader business e amra landed
    // cost e item er basic rate o add kori" -- shown as its own card so the
    // material cost feeding into Landed Price/Unit is visible directly,
    // instead of requiring the user to mentally back-calculate it. Always
    // the Confirmed Rate when set (else GRN rate), net of GST -- the same
    // effectiveRate/purchaseCost this function already used internally for
    // vendorSuggested's gross-up, just exposed here too.
    itemValue: purchaseCost,
    materialGstPct,
    materialGstAmount,
    invoiceTotal: purchaseCostGross,
    landedCostTotal,
    landedCostPerUnit,
    consideredQtyBase,
    vendorSuggested: purchaseCostGross + chargesGross.VENDOR - deductionsFlat.VENDOR,
    transporterSuggested: chargesGross.TRANSPORTER - deductionsFlat.TRANSPORTER,
    lastMileSuggested: chargesGross.LAST_MILE_TRANSPORTER - deductionsFlat.LAST_MILE_TRANSPORTER,
    chaSuggested: chargesGross.CHA - deductionsFlat.CHA,
  };
}

// Backend only returns a stable code (e.g. "FREIGHT") for cost-type
// components -- it has no reason to duplicate these display labels, which
// are frontend-only strings anyway (see ac01.handlers.ts's
// COST_TYPE_CANONICAL_ORDER comment). Deduction components carry their own
// label straight from the backend instead, since deduction type names are
// per-company free text (deduction_type_master), not a fixed enum.
const COST_TYPE_LABELS = new Map(
  [...DUTY_LINE_TYPES, ...CHARGE_COST_TYPES, ...FINANCE_LINE_TYPES].map((option) => [option.value, option.label]),
);

// Business owner, 2026-09-03: one column per landed-cost component actually
// used in the current (filtered) result set -- "smart" because the column
// SET itself comes from the backend's `components` metadata (recomputed per
// request from the current filters), not a fixed list. Sits right before
// Landed Cost Total so a row's total is visibly the sum of its own shown
// components.
function buildComponentColumns(components) {
  return (components ?? []).map((component) => {
    const label = component.kind === "deduction" ? component.label : (COST_TYPE_LABELS.get(component.key) || component.key);
    return {
      key: `component:${component.key}`,
      label,
      width: "110px",
      align: "right",
      render: (row) => formatNumberOrBlank(row.component_breakdown?.[component.key]),
      copyValue: (row) => formatNumberOrBlank(row.component_breakdown?.[component.key]),
      excelValue: (row) => excelNumberOrBlank(row.component_breakdown?.[component.key]),
      numFmt: "#,##0.00",
    };
  });
}

function buildColumns(components) {
  return [
    {
      key: "status", label: "Status", width: "88px",
      render: (row) => (
        row.is_split ? (
          <span
            className="inline-block rounded bg-sky-100 px-1.5 py-0.5 text-[9px] font-semibold text-sky-700"
            title={`SPLIT — ${ac01SplitSummary(row)}. Stock and QA stay on this GRN; cost and payment are on the invoice GRNs.`}
          >
            SPLIT
          </span>
        ) : row.is_reversed ? (
          <span
            className="inline-block rounded bg-rose-100 px-1.5 py-0.5 text-[9px] font-semibold text-rose-700"
            title={
              row.split_into_grn_numbers?.length
                ? `REVERSED — split into: ${row.split_into_grn_numbers.join(", ")}`
                : "REVERSED — this GRN has been reversed and is no longer payment-relevant."
            }
          >
            REVERSED{row.split_into_grn_numbers?.length ? " (split)" : ""}
          </span>
        ) : (
          <div className="flex items-center gap-1">
            <span className={`inline-block h-2 w-2 rounded-full ${udDotClass(row.ud_status)}`} title={row.ud_status ? `UD: ${row.ud_status}` : "No QA required"} />
            <span
              className={`inline-block h-2 w-2 rounded-full ${paymentDotStatus(row) === "GREEN" ? "bg-emerald-500" : paymentDotStatus(row) === "YELLOW" ? "bg-amber-500" : paymentDotStatus(row) === "RED" ? "bg-rose-500" : "bg-slate-300"}`}
              title="Payment status (pending AC02 Vendor Ledger)"
            />
            {row.invoice_verified_by ? (
              <span className="text-sm font-bold leading-none text-emerald-600" title={`Invoice verified by ${row.invoice_verified_by_display || row.invoice_verified_by}`}>✓</span>
            ) : null}
          </div>
        )
      ),
      // Two dots, not one raw value. Ctrl+C copy is plain clipboard text, so
      // it gets a text summary; the Excel export can carry real formatting,
      // so it gets the same two colored dots shown on screen instead (see
      // excelRichText below). A REVERSED row (§3.9.5 "GRN Split" included)
      // copies/exports as a plain text marker instead.
      copyValue: (row) => (
        row.is_split
          ? `SPLIT (${ac01SplitSummary(row)})`
          : row.is_reversed
          ? `REVERSED${row.split_into_grn_numbers?.length ? ` (split into: ${row.split_into_grn_numbers.join(", ")})` : ""}`
          : `UD:${row.ud_status || "—"} Payment:${paymentDotStatus(row) || "—"} Invoice verified:${row.invoice_verified_by ? "Yes" : "No"}`
      ),
      excelRichText: (row) => (
        row.is_split
          ? [{ text: `SPLIT (${ac01SplitSummary(row)})`, fontArgb: "FF0369A1", bold: true }]
          : row.is_reversed
          ? [{ text: `REVERSED${row.split_into_grn_numbers?.length ? ` (split: ${row.split_into_grn_numbers.join(", ")})` : ""}`, fontArgb: "FFBE123C", bold: true }]
          : [
            { text: "●", fontArgb: dotFontArgb(row.ud_status) },
            { text: " ● ", fontArgb: dotFontArgb(paymentDotStatus(row)) },
            ...(row.invoice_verified_by ? [{ text: " ✓", fontArgb: "FF16A34A", bold: true }] : []),
          ]
      ),
    },
    { key: "csn_number", label: "CSN Number", width: "120px" },
    { key: "grn_number", label: "GRN Number", width: "120px" },
    {
      // Shown to the Bill-To (ITC owner) viewer only -- the backend blanks settlement_invoice_id for others.
      key: "settled_mark", label: "Settlement", width: "90px",
      render: (row) => (row.settlement_invoice_id
        ? <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800">Settled</span>
        : "—"),
      copyValue: (row) => (row.settlement_invoice_id ? "Settled" : ""),
    },
    // Settlement date = the Tally Invoice Date (business owner, 2026-12-29).
    { key: "settlement_invoice_tally_date", label: "Settlement Date", width: "100px", render: (row) => toDDMMYYYY(row.settlement_invoice_tally_date) || "—", copyValue: (row) => toDDMMYYYY(row.settlement_invoice_tally_date) || "" },
    { key: "grn_date", label: "GRN Date", width: "100px", render: (row) => toDDMMYYYY(row.grn_date), copyValue: (row) => toDDMMYYYY(row.grn_date) },
    { key: "company_code", label: "Company", width: "90px" },
    {
      // AC01 "ITC To" column (locked 2026-10-04) — who actually claims this
      // GRN's ITC. Blank for the ordinary (non-CRCP) case. Shown to every
      // viewer (unlike Settlement Invoice below, which is viewer-gated).
      key: "itc_owner_company_code", label: "ITC To", width: "80px",
      render: (row) => row.itc_owner_company_code || "—",
    },
    { key: "supplier_name", label: "Supplier", width: "160px" },
    { key: "invoice_number", label: "Invoice No.", width: "120px" },
    { key: "invoice_date", label: "Invoice Date", width: "100px", render: (row) => toDDMMYYYY(row.invoice_date), copyValue: (row) => toDDMMYYYY(row.invoice_date) },
    // Physical-document chain (2026-10-15): the challan the truck came with and its Gate Entry,
    // kept on every invoice GRN of a split, plus the split source (physical receipt) GRN.
    { key: "challan_number", label: "Challan No.", width: "110px", render: (row) => row.challan_number || "—" },
    { key: "challan_date", label: "Challan Date", width: "100px", render: (row) => toDDMMYYYY(row.challan_date), copyValue: (row) => toDDMMYYYY(row.challan_date) },
    { key: "ge_number", label: "GE Number", width: "110px", render: (row) => row.ge_number || "—" },
    { key: "split_source_grn_number", label: "Split From GRN", width: "110px", render: (row) => row.split_source_grn_number || "—" },
    { key: "item_name", label: "Item Name", width: "160px" },
    { key: "external_code", label: "External Code", width: "110px" },
    { key: "grn_qty_base", label: "GRN Qty (Base UoM)", width: "110px", align: "right", render: (row) => formatNumberOrBlank(row.grn_qty_base) },
    { key: "invoice_qty_base", label: "Invoice Qty (Base UoM)", width: "120px", align: "right", render: (row) => formatNumberOrBlank(row.invoice_qty_base) },
    // Section 145 -- Bulk "Order in LOT": the lot this GRN was received against, plus the live balance
    // left on that lot and on the PO. Blank for any GRN that is not against an Order in LOT PO.
    { key: "lot_number", label: "Lot Number", width: "90px", render: (row) => row.lot_number || "—" },
    { key: "lot_balance_qty", label: "Lot Balance", width: "100px", align: "right", render: (row) => (row.lot_number ? formatNumberOrBlank(row.lot_balance_qty) : "—"), copyValue: (row) => (row.lot_number ? String(row.lot_balance_qty ?? "") : "") },
    { key: "po_balance_qty", label: "PO Balance", width: "100px", align: "right", render: (row) => (row.lot_number ? formatNumberOrBlank(row.po_balance_qty) : "—"), copyValue: (row) => (row.lot_number ? String(row.po_balance_qty ?? "") : "") },
    { key: "base_uom_code", label: "Base UoM", width: "80px" },
    { key: "pack_uom_code", label: "Pack UoM", width: "80px" },
    // Rates stay in the receipt's own (Pack/PO) UoM, e.g. per MT, while the quantities
    // above are in the Base UoM (e.g. KG) -- "Rate / Base UoM" below is the like-for-like rate.
    { key: "purchase_rate", label: "Purchase Rate (per Pack UoM)", width: "130px", align: "right", render: (row) => formatNumberOrBlank(row.purchase_rate) },
    {
      key: "invoice_rate", label: "Invoice Rate (per Pack UoM)", width: "130px", align: "right",
      render: (row) => (
        <span>
          {formatNumberOrBlank(row.invoice_rate)}
          {row.rate_mismatch ? <span className="ml-1 text-[9px] font-semibold text-rose-600">mismatch</span> : null}
        </span>
      ),
      copyValue: (row) => `${formatNumberOrBlank(row.invoice_rate)}${row.rate_mismatch ? " (mismatch)" : ""}`,
      excelColor: (row) => (row.rate_mismatch ? { fontArgb: "FFBE123C", bold: true } : null),
      excelValue: (row) => excelNumberOrBlank(row.invoice_rate),
      numFmt: "#,##0.0000",
    },
    { key: "confirmed_rate", label: "Confirmed Rate (per Pack UoM)", width: "140px", align: "right", render: (row) => formatNumberOrBlank(row.confirmed_rate) },
    {
      key: "rate_per_base_uom", label: "Rate / Base UoM", width: "110px", align: "right",
      render: (row) => formatNumberOrBlank(ratePerBaseUom(row)),
      copyValue: (row) => formatNumberOrBlank(ratePerBaseUom(row)),
      excelValue: (row) => excelNumberOrBlank(ratePerBaseUom(row)),
      numFmt: "#,##0.0000",
    },
    { key: "currency", label: "Currency", width: "70px" },
    { key: "gst_pct", label: "GST %", width: "70px", align: "right", render: (row) => formatNumberOrBlank(row.gst_pct) },
    { key: "taxable_value", label: "Taxable Value", width: "110px", align: "right", render: (row) => formatNumberOrBlank(row.taxable_value) },
    { key: "material_gst_type", label: "GST Type", width: "100px" },
    { key: "material_gst_amount", label: "Material GST", width: "110px", align: "right", render: (row) => formatNumberOrBlank(row.material_gst_amount) },
    { key: "material_cgst_amount", label: "CGST", width: "90px", align: "right", render: (row) => formatNumberOrBlank(row.material_cgst_amount) },
    { key: "material_sgst_amount", label: "SGST", width: "90px", align: "right", render: (row) => formatNumberOrBlank(row.material_sgst_amount) },
    { key: "material_igst_amount", label: "IGST", width: "90px", align: "right", render: (row) => formatNumberOrBlank(row.material_igst_amount) },
    { key: "invoice_total_value", label: "Invoice Total", width: "110px", align: "right", render: (row) => formatNumberOrBlank(row.invoice_total_value) },
    ...buildComponentColumns(components),
    { key: "landed_cost_total", label: "Landed Cost", width: "110px", align: "right", render: (row) => formatNumberOrBlank(row.landed_cost_total) },
    { key: "cost_per_unit", label: "Cost / Unit", width: "100px", align: "right", render: (row) => formatNumberOrBlank(row.cost_per_unit) },
    {
      // PO12 "AC01 Settlement Invoice" column (locked 2026-10-04) — shown
      // only for the CRCP ITC-To rows this company's own AC01 now mirrors
      // (§5 "AC01 ITC To"); the backend (buildListRow) only ever populates
      // these fields when the viewer company is this GRN's own
      // itc_owner_company_id, so the Actual Receiver's unrelated view of its
      // own GRN never shows a value here. Displays the Tally Invoice Number
      // (never the internal SETTLEMENT series number — see
      // settlement_document_number, used only by the print template's own
      // "Delivery Note" slot).
      key: "settlement_invoice_tally_number", label: "Settlement Invoice", width: "130px",
      render: (row) => row.settlement_invoice_tally_number || "—",
      copyValue: (row) => row.settlement_invoice_tally_number || "",
    },
    {
      // Separate "Preview" column (business owner, 2026-10-05) — View/Print
      // link kept apart from the plain-text invoice number above (the locked
      // design phrased "clicking the number OR a separate action" as an
      // explicit either/or; this is the "separate action" choice).
      key: "settlement_invoice_preview", label: "Preview", width: "70px",
      render: (row) => (
        row.settlement_invoice_id ? (
          <Link
            to={`/dashboard/procurement/settlements/${encodeURIComponent(row.settlement_invoice_id)}/print`}
            target="_blank"
            rel="noreferrer"
            className="text-sky-700 underline underline-offset-2"
          >
            View/Print
          </Link>
        ) : "—"
      ),
      copyValue: () => "",
    },
    { key: "vendor_payable", label: "Vendor Payable (material)", width: "150px", align: "right", render: (row) => formatNumberOrBlank(row.vendor_payable) },
    {
      key: "vendor_suggested_payable", label: "Vendor Payable (total)", width: "140px", align: "right",
      render: (row) => formatNumberOrBlank(row.vendor_payable_override ?? row.vendor_suggested_payable),
      // The raw row[key] fallback would always copy the un-overridden
      // suggested value, silently ignoring a manager's override — same
      // override-aware value the cell itself renders.
      copyValue: (row) => formatNumberOrBlank(row.vendor_payable_override ?? row.vendor_suggested_payable),
      excelValue: (row) => excelNumberOrBlank(row.vendor_payable_override ?? row.vendor_suggested_payable),
      numFmt: "#,##0.00",
    },
    {
      key: "transporter_suggested_payable", label: "Transporter Payable", width: "140px", align: "right",
      render: (row) => formatNumberOrBlank(row.transporter_payable_override ?? row.transporter_suggested_payable),
      copyValue: (row) => formatNumberOrBlank(row.transporter_payable_override ?? row.transporter_suggested_payable),
      excelValue: (row) => excelNumberOrBlank(row.transporter_payable_override ?? row.transporter_suggested_payable),
      numFmt: "#,##0.00",
    },
    {
      key: "last_mile_suggested_payable", label: "Last Mile Payable", width: "140px", align: "right",
      render: (row) => formatNumberOrBlank(row.last_mile_payable_override ?? row.last_mile_suggested_payable),
      copyValue: (row) => formatNumberOrBlank(row.last_mile_payable_override ?? row.last_mile_suggested_payable),
      excelValue: (row) => excelNumberOrBlank(row.last_mile_payable_override ?? row.last_mile_suggested_payable),
      numFmt: "#,##0.00",
    },
    {
      key: "cha_suggested_payable", label: "CHA Payable", width: "120px", align: "right",
      render: (row) => formatNumberOrBlank(row.cha_payable_override ?? row.cha_suggested_payable),
      copyValue: (row) => formatNumberOrBlank(row.cha_payable_override ?? row.cha_suggested_payable),
      excelValue: (row) => excelNumberOrBlank(row.cha_payable_override ?? row.cha_suggested_payable),
      numFmt: "#,##0.00",
    },
    { key: "payment_days", label: "Payment Days", width: "90px", align: "right" },
    { key: "payment_type", label: "Payment Type", width: "140px" },
    { key: "actual_payment_date", label: "Actual Payment Date", width: "120px", render: (row) => toDDMMYYYY(row.actual_payment_date), copyValue: (row) => toDDMMYYYY(row.actual_payment_date) },
    { key: "revised_payment_date", label: "Revised Payment Date", width: "130px", render: (row) => toDDMMYYYY(row.revised_payment_date), copyValue: (row) => toDDMMYYYY(row.revised_payment_date) },
    { key: "freight_type", label: "Freight Type", width: "100px" },
    {
      key: "transporter_id", label: "Transporter", width: "160px", render: (row) => row.transporter_name || "—",
      // §8A — key is the raw FK id; without copyValue the default fallback
      // would copy that UUID instead of the resolved name shown on screen.
      copyValue: (row) => row.transporter_name || "",
    },
    {
      key: "last_mile_transporter_id", label: "Last Mile Transporter", width: "170px", render: (row) => row.last_mile_transporter_name || "—",
      copyValue: (row) => row.last_mile_transporter_name || "",
    },
    { key: "lr_number", label: "LR Number", width: "100px" },
    { key: "lr_date", label: "LR Date", width: "90px", render: (row) => toDDMMYYYY(row.lr_date), copyValue: (row) => toDDMMYYYY(row.lr_date) },
    { key: "bl_number", label: "BL Number", width: "100px" },
    { key: "bl_date", label: "BL Date", width: "90px", render: (row) => toDDMMYYYY(row.bl_date), copyValue: (row) => toDDMMYYYY(row.bl_date) },
    { key: "lc_number", label: "LC Number", width: "100px" },
    { key: "lc_date", label: "LC Date", width: "90px", render: (row) => toDDMMYYYY(row.lc_date), copyValue: (row) => toDDMMYYYY(row.lc_date) },
    { key: "boe_number", label: "BOE Number", width: "100px" },
    { key: "boe_date", label: "BOE Date", width: "90px", render: (row) => toDDMMYYYY(row.boe_date), copyValue: (row) => toDDMMYYYY(row.boe_date) },
    { key: "invoice_verified_by_display", label: "Invoice Verified By", width: "160px", copyValue: (row) => row.invoice_verified_by_display || "" },
  ];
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

export default function AC01Page({ readOnly = false, initialGrnId = null }) {
  const queryClient = useQueryClient();
  const { runtimeContext } = useMenu();
  const defaultCompanyId = resolveDefaultTransactionCompanyId(runtimeContext);

  const [companyId, setCompanyId] = useState(defaultCompanyId || "");
  const [search, setSearch] = useState("");
  const [dateField, setDateField] = useState("invoice_date");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [rateStatus, setRateStatus] = useState("");
  // A SPLIT source GRN repeats the same qty and landed cost as its invoice GRNs, so it is hidden by default (totals and Excel stay single).
  const [showSplitSources, setShowSplitSources] = useState(false);
  const [showGstBackfill, setShowGstBackfill] = useState(false);
  const [selectedGrnId, setSelectedGrnId] = useState(initialGrnId);
  const [drawerOpen, setDrawerOpen] = useState(Boolean(initialGrnId));
  const [draft, setDraft] = useState(null);
  const [costLines, setCostLines] = useState([]);
  const [deductionLines, setDeductionLines] = useState([]);
  const [invoiceVerified, setInvoiceVerified] = useState(false);
  const [invoiceVerificationSnapshot, setInvoiceVerificationSnapshot] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [gstCorrectionReasonOpen, setGstCorrectionReasonOpen] = useState(false);
  const gstCorrectionReasonRef = useRef(null);

  // Last mile transporter -- search-and-select against Transporter Master,
  // same mechanism GRN's own Transporter tab uses (GRNPostFlow.jsx), plus an
  // inline "+ New transporter" quick-create so the flow never has to leave
  // this drawer. Found live 2026-08-21: this used to be a bare text input
  // bound directly to a raw transporter_id.
  const [lastMileTransporterName, setLastMileTransporterName] = useState("");
  const [lastMileTransporterSearch, setLastMileTransporterSearch] = useState("");
  const [debouncedLmtSearch, setDebouncedLmtSearch] = useState("");
  const [lmtCreateOpen, setLmtCreateOpen] = useState(false);
  const [lmtCreateName, setLmtCreateName] = useState("");
  const [lmtCreateGst, setLmtCreateGst] = useState("");
  const [lmtCreating, setLmtCreating] = useState(false);
  const lmtDebounceRef = useRef(null);

  const [deductionTypeCreateOpen, setDeductionTypeCreateOpen] = useState(false);
  const [deductionTypeCreateName, setDeductionTypeCreateName] = useState("");
  const [deductionTypeCreating, setDeductionTypeCreating] = useState(false);

  useEffect(() => {
    if (lmtDebounceRef.current) clearTimeout(lmtDebounceRef.current);
    lmtDebounceRef.current = setTimeout(() => setDebouncedLmtSearch(lastMileTransporterSearch.trim()), 300);
    return () => clearTimeout(lmtDebounceRef.current);
  }, [lastMileTransporterSearch]);

  const lastMileTransporterQuery = useQuery({
    queryKey: ["ac01", "transporters-search", debouncedLmtSearch, companyId],
    queryFn: () => listTransporters({ search: debouncedLmtSearch, company_id: companyId, limit: 20 }),
    enabled: debouncedLmtSearch.length >= 2,
  });
  const lastMileTransporterResults = Array.isArray(lastMileTransporterQuery.data)
    ? lastMileTransporterQuery.data
    : (lastMileTransporterQuery.data?.data ?? []);

  async function handleCreateTransporter() {
    if (!lmtCreateName.trim()) {
      setError("Transporter name is required.");
      return;
    }
    setLmtCreating(true);
    setError("");
    try {
      const result = await createTransporter({
        transporter_name: lmtCreateName.trim(),
        usage_direction: "BOTH",
        gst_number: lmtCreateGst.trim() || undefined,
      });
      const created = result?.data ?? result;
      if (created?.id) {
        setDraft((current) => ({ ...current, last_mile_transporter_id: created.id }));
        setLastMileTransporterName(`${created.transporter_code} — ${created.transporter_name}`);
      }
      setLmtCreateOpen(false);
      setLmtCreateName("");
      setLmtCreateGst("");
      setLastMileTransporterSearch("");
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "Transporter create failed.");
    } finally {
      setLmtCreating(false);
    }
  }

  useEffect(() => {
    if (!companyId && defaultCompanyId) setCompanyId(defaultCompanyId);
  }, [companyId, defaultCompanyId]);

  const listQuery = useQuery({
    queryKey: ["ac01", "grns", { companyId, search, dateField, dateFrom, dateTo, rateStatus, showSplitSources }],
    queryFn: () =>
      listAllAC01GRNs({
        company_id: companyId || undefined,
        search: search || undefined,
        date_field: dateField,
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
        rate_status: rateStatus || undefined,
        include_split_sources: showSplitSources ? "1" : undefined,
      }),
    enabled: Boolean(companyId),
  });

  const rows = useMemo(() => (Array.isArray(listQuery.data?.items) ? listQuery.data.items : []), [listQuery.data]);
  const components = useMemo(() => (Array.isArray(listQuery.data?.components) ? listQuery.data.components : []), [listQuery.data]);
  const columns = useMemo(() => buildColumns(components), [components]);

  const [exporting, setExporting] = useState(false);
  // Rows the grid shows after its own header (Excel-style) filters -- Export Excel uses exactly these.
  const [shownRows, setShownRows] = useState(null);
  async function handleExportExcel() {
    setExporting(true);
    try {
      // Dynamic import — exceljs only ever loads once Export is actually
      // clicked, never as part of this page's own bundle (same pattern as
      // Stock History's IN14 export).
      const { downloadColoredExcelFile } = await import("../../../../shared/downloadColoredExcelFile.js");
      await downloadColoredExcelFile({
        fileName: `${readOnly ? "ac03_landed_costs" : "ac01_grn_landed_cost"}_${dateFrom || "from"}_${dateTo || "to"}.xlsx`,
        sheetName: readOnly ? "AC03 Landed Costs" : "AC01 GRN Landed Cost",
        columns,
        rows: shownRows ?? rows,
        getCellValue: (row, column) =>
          typeof column.excelValue === "function" ? column.excelValue(row)
            : typeof column.copyValue === "function" ? column.copyValue(row) : (row?.[column.key] ?? ""),
        getCellColor: (row, column) =>
          typeof column.excelColor === "function" ? column.excelColor(row) : null,
        getCellRichText: (row, column) =>
          typeof column.excelRichText === "function" ? column.excelRichText(row) : null,
      });
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "AC01_EXPORT_FAILED");
    } finally {
      setExporting(false);
    }
  }

  const grnDetailQuery = useQuery({
    queryKey: ["ac01", "grn", selectedGrnId],
    queryFn: () => getAC01GRN(selectedGrnId),
    enabled: Boolean(selectedGrnId) && drawerOpen,
  });

  // CRCP mirrored-view lock (locked 2026-10-04) -- false only when this GRN
  // is open via the itc_owner_company_id fallback (getAC01GRNHandler), never
  // via direct GRN-company ownership. Defaults true while loading/absent so
  // the drawer doesn't flash locked before the detail query resolves.
  const rowEditable = grnDetailQuery.data?.is_editable_for_viewer ?? true;
  // A SPLIT GRN's cost and payable are entered on its invoice GRNs (the server refuses a save here).
  const isSplitGrn = grnDetailQuery.data?.is_split === true;
  const effectiveReadOnly = readOnly || !rowEditable || isSplitGrn;

  const deductionTypesQuery = useQuery({
    queryKey: ["ac01", "deduction-types", companyId],
    queryFn: () => listDeductionTypes({ company_id: companyId }),
    enabled: Boolean(companyId) && drawerOpen,
  });

  useEffect(() => {
    if (!grnDetailQuery.data) return;
    const grn = grnDetailQuery.data;
    setDraft({
      invoice_number: grn.invoice_number ?? "",
      invoice_date: toDDMMYYYY(grn.invoice_date),
      // Shown/entered in INR; converted back to the PO currency on save.
      confirmed_rate: grn.confirmed_rate != null
        ? Number((Number(grn.confirmed_rate) * (String(grn.po_currency_code ?? "INR").toUpperCase() === "INR" ? 1 : Number(grn.exchange_rate ?? 0))).toFixed(6)) || ""
        : "",
      exchange_rate: grn.exchange_rate ?? grn.boe_exchange_rate ?? "",
      // Always prefilled from Invoice Qty if considered_qty was somehow never
      // set (pre-backfill edge case) -- matches the "always prefilled" rule.
      considered_qty: grn.considered_qty ?? grn.ge_qty ?? grn.received_qty ?? "",
      invoice_qty: grn.ge_qty ?? grn.received_qty ?? "",
      revised_payment_date: toDDMMYYYY(grn.revised_payment_date),
      gst_pct: grn.gst_pct ?? "",
      gst_correction_reason: "",
      last_mile_transporter_id: grn.last_mile_transporter_id ?? "",
      vendor_payable_override: grn.vendor_payable_override ?? "",
      transporter_payable_override: grn.transporter_payable_override ?? "",
      last_mile_payable_override: grn.last_mile_payable_override ?? "",
      cha_payable_override: grn.cha_payable_override ?? "",
    });
    setLastMileTransporterName(grn.last_mile_transporter_name ?? "");
    setLastMileTransporterSearch("");
    setLmtCreateOpen(false);
    setCostLines(
      (grn.cost_lines ?? []).map((line) => ({
        key: line.id,
        cost_type: line.cost_type,
        amount: line.amount ?? "",
        entry_mode: line.entry_mode ?? "AD_HOC",
        has_gst: Boolean(line.has_gst),
        gst_treatment: line.gst_treatment ?? "EXCLUSIVE",
        gst_rate: line.gst_rate ?? "",
        bill_reference: line.bill_reference ?? "",
        bill_date: toDDMMYYYY(line.bill_date),
        description: line.description ?? "",
        party_type: line.party_type ?? "VENDOR",
        cha_id: line.cha_id ?? "",
      })),
    );
    setDeductionLines(
      (grn.deduction_lines ?? []).map((line) => ({
        key: line.id,
        deduction_type_id: line.deduction_type_id,
        amount: line.amount ?? "",
        percentage: line.percentage ?? "",
        round_off: line.round_off ?? "",
        in_landed: Boolean(line.in_landed),
        party_type: line.party_type ?? "VENDOR",
      })),
    );
    // A green tick is evidence of an earlier save. Every new save needs a
    // fresh acknowledgement from the currently signed-in user.
    setInvoiceVerified(false);
    setInvoiceVerificationSnapshot("");
  }, [grnDetailQuery.data]);

  function openDrawer(row) {
    setSelectedGrnId(row.grn_id);
    setDrawerOpen(true);
  }

  // Locked rule: closing the drawer is a pure client-side state toggle —
  // never a screen-stack pop or route navigation, so it can never land the
  // user on Dashboard Home instead of back on this list.
  function closeDrawer() {
    setDrawerOpen(false);
    setSelectedGrnId(null);
    setDraft(null);
    setCostLines([]);
    setDeductionLines([]);
    setInvoiceVerified(false);
    setInvoiceVerificationSnapshot("");
    setError("");
    setGstCorrectionReasonOpen(false);
    setLastMileTransporterName("");
    setLastMileTransporterSearch("");
    setLmtCreateOpen(false);
    setDeductionTypeCreateOpen(false);
    setDeductionTypeCreateName("");
  }

  async function handleSave() {
    if (effectiveReadOnly || !selectedGrnId || !draft) return;
    const enteredGstPct = draft.gst_pct === "" ? null : Number(draft.gst_pct);
    if (enteredGstPct != null && (!Number.isFinite(enteredGstPct) || enteredGstPct < 0 || enteredGstPct > 100)) {
      setError("GST % must be between 0 and 100.");
      return;
    }
    if (draft.invoice_qty !== "" && (!Number.isFinite(Number(draft.invoice_qty)) || Number(draft.invoice_qty) <= 0)) {
      setError("Invoice Qty must be greater than 0.");
      return;
    }
    const fxRateForSave = grnFxRate(grnDetailQuery.data, draft);
    if (String(grnDetailQuery.data?.po_currency_code ?? "INR").toUpperCase() !== "INR" && !(fxRateForSave > 0)) {
      setError(`Enter the BOE exchange rate (INR per ${grnDetailQuery.data?.po_currency_code}) before saving.`);
      return;
    }
    const storedGstPct = grnDetailQuery.data?.gst_pct != null ? Number(grnDetailQuery.data.gst_pct) : null;
    const gstPctChanged = enteredGstPct != null
      && (storedGstPct == null || Math.abs(enteredGstPct - storedGstPct) > 0.000001);
    if (gstPctChanged && !draft.gst_correction_reason?.trim()) {
      setError("");
      setGstCorrectionReasonOpen(true);
      return;
    }
    if (!invoiceVerified) {
      setError('Check "I Verify" before saving.');
      return;
    }
    // Same component twice may be two real bills -- ask only when this save adds one more.
    const countByType = (lines) => lines.reduce((map, line) => map.set(line.cost_type, (map.get(line.cost_type) ?? 0) + 1), new Map());
    const before = countByType(grnDetailQuery.data?.cost_lines ?? []);
    const repeated = [...countByType(costLines.filter((line) => Number(line.amount) > 0))]
      .filter(([type, count]) => count > 1 && count > (before.get(type) ?? 0))
      .map(([type]) => type.replaceAll("_", " "));
    if (repeated.length && !window.confirm(`${repeated.join(", ")} is entered more than once. Save anyway?`)) return;
    setSaving(true);
    setError("");
    try {
      const saved = await saveAC01GRNCost(selectedGrnId, {
        confirmed_rate: draft.confirmed_rate === "" ? null : Number(draft.confirmed_rate) / (fxRateForSave || 1),
        exchange_rate: fxRateForSave > 0 && String(grnDetailQuery.data?.po_currency_code ?? "INR").toUpperCase() !== "INR" ? fxRateForSave : null,
        last_mile_transporter_id: draft.last_mile_transporter_id || null,
        invoice_number: draft.invoice_number || null,
        invoice_date: draft.invoice_date ? toISODate(draft.invoice_date) : null,
        gst_pct: enteredGstPct,
        gst_correction_reason: draft.gst_correction_reason?.trim() || null,
        considered_qty: draft.considered_qty === "" ? null : Number(draft.considered_qty),
        invoice_qty: draft.invoice_qty === "" ? null : Number(draft.invoice_qty),
        invoice_verified: invoiceVerified,
        revised_payment_date: draft.revised_payment_date ? toISODate(draft.revised_payment_date) : null,
        clear_revised_payment_date: !draft.revised_payment_date,
        vendor_payable_override: draft.vendor_payable_override === "" ? null : Number(draft.vendor_payable_override),
        clear_vendor_payable_override: draft.vendor_payable_override === "",
        transporter_payable_override: draft.transporter_payable_override === "" ? null : Number(draft.transporter_payable_override),
        clear_transporter_payable_override: draft.transporter_payable_override === "",
        last_mile_payable_override: draft.last_mile_payable_override === "" ? null : Number(draft.last_mile_payable_override),
        clear_last_mile_payable_override: draft.last_mile_payable_override === "",
        cha_payable_override: draft.cha_payable_override === "" ? null : Number(draft.cha_payable_override),
        clear_cha_payable_override: draft.cha_payable_override === "",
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
            bill_date: line.bill_date ? toISODate(line.bill_date) : null,
            description: line.description || null,
            party_type: line.party_type || "VENDOR",
            cha_id: line.party_type === "CHA" && line.cha_id ? line.cha_id : null,
          })),
        deduction_lines: deductionLines
          .filter((line) => line.deduction_type_id)
          .map((line) => ({
            deduction_type_id: line.deduction_type_id,
            amount: line.amount === "" ? null : Number(line.amount),
            percentage: line.percentage === "" ? null : Number(line.percentage),
            round_off: line.round_off === "" ? null : Number(line.round_off),
            in_landed: line.in_landed,
            party_type: line.party_type || "VENDOR",
          })),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["ac01", "grns"] }),
        queryClient.invalidateQueries({ queryKey: ["ac01", "grn", selectedGrnId] }),
      ]);
      closeDrawer();
      if (saved?.valuation_cascade_failures > 0) {
        setError(`Saved. ${saved.valuation_cascade_failures} later-stage stock rate(s) not updated.`);
      }
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "AC01_SAVE_FAILED");
    } finally {
      setSaving(false);
    }
  }

  async function handleCreateDeductionType(name) {
    if (!name.trim() || !companyId) return null;
    try {
      const created = await createDeductionType({ company_id: companyId, name: name.trim() });
      await queryClient.invalidateQueries({ queryKey: ["ac01", "deduction-types", companyId] });
      return created;
    } catch (createError) {
      // Found live 2026-08-21: this used to be a bare `catch {}` -- a real
      // failure (ACL, duplicate name, network) looked identical to success
      // from the user's side, since the native prompt() gave no feedback
      // either way and the row simply never appeared.
      setError(createError instanceof Error ? createError.message : "Deduction type create failed.");
      return null;
    }
  }

  async function handleSubmitNewDeductionType() {
    if (!deductionTypeCreateName.trim()) {
      setError("Deduction type name is required.");
      return;
    }
    setDeductionTypeCreating(true);
    try {
      const created = await handleCreateDeductionType(deductionTypeCreateName);
      if (created) {
        setDeductionTypeCreateOpen(false);
        setDeductionTypeCreateName("");
      }
    } finally {
      setDeductionTypeCreating(false);
    }
  }

  useEffect(() => {
    if (!drawerOpen) return undefined;
    function handleKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeDrawer();
      } else if (!effectiveReadOnly && event.ctrlKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSave();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawerOpen, draft, costLines, deductionLines, effectiveReadOnly]);

  const deductionTypeOptions = Array.isArray(deductionTypesQuery.data?.items) ? deductionTypesQuery.data.items : [];
  const chaOptions = Array.isArray(grnDetailQuery.data?.cha_options) ? grnDetailQuery.data.cha_options : [];
  const defaultChaId = grnDetailQuery.data?.default_cha_id ?? "";
  // Recomputed on every keystroke/selection change -- see computeLivePreview's
  // own comment for why this exists (was previously showing stale save-time
  // numbers, defeating the point of a preview-before-save drawer).
  const isForeignCurrencyGrn = String(grnDetailQuery.data?.po_currency_code ?? "INR").toUpperCase() !== "INR";
  const grnFxNow = grnFxRate(grnDetailQuery.data, draft);
  // PO / invoice rates are stored in the PO currency; the user only ever sees INR.
  const inrRate = (value) => (value == null || value === "" ? null : Number((Number(value) * grnFxNow).toFixed(6)));
  const livePreview = useMemo(
    () => computeLivePreview(grnDetailQuery.data, draft, costLines, deductionLines),
    [grnDetailQuery.data, draft, costLines, deductionLines],
  );
  // The acknowledgement applies to the exact AC01 values on screen. If
  // anything changes after ticking I Verify, require a fresh tick.
  const invoiceVerificationPayload = useMemo(
    () => JSON.stringify({ draft, costLines, deductionLines }),
    [draft, costLines, deductionLines],
  );
  useEffect(() => {
    if (invoiceVerified && invoiceVerificationSnapshot !== invoiceVerificationPayload) {
      setInvoiceVerified(false);
      setInvoiceVerificationSnapshot("");
    }
  }, [invoiceVerified, invoiceVerificationPayload, invoiceVerificationSnapshot]);
  return (
    <>
      <ErpMasterListTemplate
        eyebrow="Accounts"
        title={readOnly ? "AC03 · Landed Costs (View)" : "AC01 · Invoice Verifications"}
        notices={error ? [{ key: "ac01-error", tone: "error", message: error }] : []}
        actions={[
          ...(!readOnly ? [{ key: "gst-inclusive-backfill", label: "GRN Stock-value Correction", onClick: () => setShowGstBackfill(true) }] : []),
          ...(!readOnly ? [{
            key: "bulk-component-map",
            label: "Bulk Component Map",
            onClick: () => openScreenWithContext(OPERATION_SCREENS.PROC_BULK_COMPONENT_MAP.screen_code, {
              origin: "AC01", companyId, ac01Filters: { search, date_field: dateField, date_from: dateFrom, date_to: dateTo, rate_status: rateStatus, include_split_sources: showSplitSources ? "1" : undefined },
            }),
            disabled: !companyId,
          }] : []),
          {
            key: "export",
            label: exporting ? "Exporting..." : "Export Excel",
            onClick: () => void handleExportExcel(),
            disabled: exporting || (shownRows ?? rows).length === 0,
          },
        ]}
        filterSection={{
          eyebrow: "",
          title: "",
          children: (
            <div className="grid gap-2 xl:grid-cols-[200px_220px_170px_150px_150px_140px] items-end">
              <TransactionCompanySelector
                runtimeContext={runtimeContext}
                value={companyId}
                onChange={(value) => setCompanyId(value)}
                label="Company"
              />
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Search
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="GRN, invoice, item, supplier..."
                  className="h-[26px] border border-slate-300 bg-white px-2 text-[11px] outline-none focus:border-sky-500"
                />
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Date field
                <select value={dateField} onChange={(event) => setDateField(event.target.value)} className="h-[26px] border border-slate-300 bg-white px-2 text-[11px] outline-none focus:border-sky-500">
                  {DATE_FIELD_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                From date
                <input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} className="h-[26px] border border-slate-300 bg-white px-2 text-[11px] outline-none focus:border-sky-500" />
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                To date
                <input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} className="h-[26px] border border-slate-300 bg-white px-2 text-[11px] outline-none focus:border-sky-500" />
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Status
                <select value={rateStatus} onChange={(event) => setRateStatus(event.target.value)} className="h-[26px] border border-slate-300 bg-white px-2 text-[11px] outline-none focus:border-sky-500">
                  <option value="">All</option>
                  <option value="PENDING">Rate pending</option>
                  <option value="CONFIRMED">Confirmed</option>
                </select>
              </label>
              <label className="flex h-[26px] items-center gap-1 self-end text-[11px] font-medium text-slate-600" title="A split GRN repeats the qty and landed cost of its invoice GRNs. Shown only for reference; it is not payable.">
                <input type="checkbox" checked={showSplitSources} onChange={(event) => setShowSplitSources(event.target.checked)} />
                Show split source GRNs
              </label>
            </div>
          ),
        }}
        listSection={{
          eyebrow: "",
          title: "",
          children: (
            <ErpDenseGrid
              columns={columns}
              rows={rows}
              rowKey={(row) => row.grn_id}
              onRowActivate={openDrawer}
              rangeSelect
              virtualize
              columnFilter
              onFilteredRowsChange={setShownRows}
              emptyMessage={listQuery.isLoading ? "Loading GRNs..." : "No GRNs matched the current filter."}
              getRowProps={(row) => (
                row.is_editable_for_viewer === false
                  // CRCP mirrored row (locked 2026-10-04) -- visible only
                  // because this company is the GRN's itc_owner_company_id,
                  // not its actual owner; greyed out, read-only on open.
                  ? { className: "bg-slate-50 text-slate-400", onDoubleClick: undefined }
                  : { onDoubleClick: undefined }
              )}
            />
          ),
        }}
      />

      <DrawerBase
        visible={drawerOpen}
        title={grnDetailQuery.data ? `GRN ${grnDetailQuery.data.grn_number}` : "Loading..."}
        onClose={closeDrawer}
        side="center"
        width="min(1480px, calc(100vw - 24px))"
        actions={
          <>
            {!effectiveReadOnly ? (
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving || !invoiceVerified}
                title={!invoiceVerified ? 'Check "I Verify" before saving.' : undefined}
                className="h-8 border border-sky-600 bg-sky-600 px-4 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
              >
                {saving ? "Saving..." : "Save"}
              </button>
            ) : null}
            <button type="button" onClick={closeDrawer} className="h-8 border border-slate-300 bg-white px-4 text-sm text-slate-700 hover:bg-slate-50">
              Close
            </button>
          </>
        }
      >
        {!draft || grnDetailQuery.isLoading ? (
          <p className="p-6 text-center text-sm text-slate-400">Loading...</p>
        ) : (
          <div className="grid gap-2 p-3">
            {grnDetailQuery.data?.is_reversed ? (
              <div className="rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm font-semibold text-rose-700">
                This GRN has been REVERSED and is no longer payment-relevant.
                {grnDetailQuery.data?.split_into_grn_numbers?.length
                  ? ` §3.9.5 "GRN Split" — split into: ${grnDetailQuery.data.split_into_grn_numbers.join(", ")}.`
                  : null}
              </div>
            ) : null}
            {isSplitGrn ? (
              <div className="rounded border border-sky-300 bg-sky-50 px-3 py-2 text-sm text-sky-800">
                <p className="font-semibold">
                  Invoice split — stock and QA stay on this GRN; cost and payment are entered on its invoice GRNs.
                </p>
                <p className="mt-1">
                  Challan {grnDetailQuery.data?.challan_number || "—"}
                  {grnDetailQuery.data?.challan_date ? ` dated ${toDDMMYYYY(grnDetailQuery.data.challan_date)}` : ""}
                </p>
                {(grnDetailQuery.data?.split_into_invoices ?? []).map((entry) => (
                  <p key={entry.grn_number} className="mt-0.5">
                    GRN {entry.grn_number} — Invoice {entry.invoice_number || "—"}
                    {entry.invoice_date ? ` (${toDDMMYYYY(entry.invoice_date)})` : ""} — Qty {formatNumberOrBlank(entry.received_qty)}
                  </p>
                ))}
              </div>
            ) : null}
            {grnDetailQuery.data?.split_source_grn_number ? (
              <div className="rounded border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-700">
                Invoice GRN of an invoice split — physical receipt GRN {grnDetailQuery.data.split_source_grn_number}
                {grnDetailQuery.data?.challan_number ? `, challan ${grnDetailQuery.data.challan_number}` : ""}.
              </div>
            ) : null}
            {!readOnly && !rowEditable && grnDetailQuery.data ? (
              // CRCP mirrored view (locked 2026-10-04) -- this company is the
              // ITC owner, not the Actual Receiver who created this GRN.
              <div className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-700">
                You are viewing this GRN as the ITC-owning company and do not have
                AC01 edit access for it, so it is read-only here.
              </div>
            ) : null}
            <DrawerSection eyebrow="Identification" title="Company, supplier and invoice reference">
              <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))" }}>
                <DrawerField label="Material name">
                  <input disabled value={grnDetailQuery.data?.item_name || "—"} className={inputCls} />
                </DrawerField>
                <DrawerField label="External code">
                  <input disabled value={grnDetailQuery.data?.external_code || "—"} className={inputCls} />
                </DrawerField>
                <DrawerField label="Vendor name">
                  <input disabled value={grnDetailQuery.data?.supplier_name || "—"} className={inputCls} />
                </DrawerField>
                <DrawerField label="Invoice number">
                  <input disabled={effectiveReadOnly} value={draft.invoice_number} onChange={(event) => setDraft((current) => ({ ...current, invoice_number: event.target.value }))} className={inputCls} />
                </DrawerField>
                <DrawerField label="Invoice date">
                  <input disabled={effectiveReadOnly} value={draft.invoice_date} onChange={(event) => setDraft((current) => ({ ...current, invoice_date: event.target.value }))} placeholder="DD-MM-YYYY" className={inputCls} />
                </DrawerField>
              </div>
            </DrawerSection>

            <DrawerSection eyebrow="Quantity" title="Invoice qty, GRN qty and Considered Qty">
              <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))" }}>
                <DrawerField label="Invoice Qty (from GE, editable)">
                  <input
                    disabled={effectiveReadOnly}
                    value={draft.invoice_qty}
                    onChange={(event) => {
                      const next = event.target.value;
                      // Considered Qty is "always prefilled from Invoice Qty":
                      // if it was still tracking the old Invoice Qty (user never
                      // overrode it), keep it in sync so Payable + Landed Cost
                      // recalculate automatically. A deliberately different
                      // Considered Qty is left alone.
                      setDraft((current) => {
                        const tracking = String(current.considered_qty ?? "") === String(current.invoice_qty ?? "");
                        return { ...current, invoice_qty: next, considered_qty: tracking ? next : current.considered_qty };
                      });
                    }}
                    className={inputCls}
                  />
                </DrawerField>
                <DrawerField label="GRN Qty (received)">
                  <input disabled value={formatNumberOrBlank(grnDetailQuery.data?.received_qty)} className={inputCls} />
                </DrawerField>
                <DrawerField label="Shortage / Excess">
                  <input disabled value={formatQtyVarianceNote(grnDetailQuery.data, draft.invoice_qty)} className={inputCls} />
                </DrawerField>
                <DrawerField label="Considered Qty (drives Payable + Landed Cost)">
                  <input
                    disabled={effectiveReadOnly}
                    value={draft.considered_qty}
                    onChange={(event) => setDraft((current) => ({ ...current, considered_qty: event.target.value }))}
                    className={inputCls}
                  />
                </DrawerField>
              </div>
            </DrawerSection>

            <DrawerSection eyebrow="Rate and GST confirmation" title="PO rate, invoice rate, confirmed rate and GST correction">
              <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))" }}>
                {isForeignCurrencyGrn ? (
                  <DrawerField label={`BOE exchange rate (INR per ${grnDetailQuery.data?.po_currency_code}) — required`}>
                    <input
                      type="number" min="0" step="0.0001"
                      disabled={effectiveReadOnly}
                      value={draft.exchange_rate}
                      onChange={(event) => setDraft((current) => ({ ...current, exchange_rate: event.target.value }))}
                      placeholder="Exchange rate on BOE date"
                      className={inputCls}
                    />
                  </DrawerField>
                ) : null}
                <DrawerField label={isForeignCurrencyGrn ? "PO rate (reference, INR)" : "PO rate (reference)"}>
                  <input disabled value={formatNumberOrBlank(inrRate(grnDetailQuery.data?.po_rate))} className={inputCls} />
                </DrawerField>
                <DrawerField label={isForeignCurrencyGrn ? "Invoice rate (noted at GRN, INR)" : "Invoice rate (noted at GRN)"}>
                  <input disabled value={formatNumberOrBlank(inrRate(grnDetailQuery.data?.invoice_rate))} className={inputCls} />
                </DrawerField>
                <DrawerField label={isForeignCurrencyGrn ? "Confirmed rate (INR)" : "Confirmed rate"}>
                  <input disabled={effectiveReadOnly} value={draft.confirmed_rate} onChange={(event) => setDraft((current) => ({ ...current, confirmed_rate: event.target.value }))} placeholder="Enter confirmed rate" className={inputCls} />
                </DrawerField>
                <DrawerField label="Confirmed GST %">
                  <input type="number" min="0" max="100" step="0.01" disabled={effectiveReadOnly} value={draft.gst_pct} onChange={(event) => setDraft((current) => ({ ...current, gst_pct: event.target.value }))} className={inputCls} />
                </DrawerField>
              </div>
              {(() => {
                const enteredGstPct = draft.gst_pct === "" ? null : Number(draft.gst_pct);
                const storedGstPct = grnDetailQuery.data?.gst_pct != null ? Number(grnDetailQuery.data.gst_pct) : null;
                const gstPctChanged = enteredGstPct != null && Number.isFinite(enteredGstPct)
                  && (storedGstPct == null || Math.abs(enteredGstPct - storedGstPct) > 0.000001);
                const latestCorrection = grnDetailQuery.data?.latest_gst_correction;
                return (
                  <div className="mt-2 grid gap-2">
                    {gstPctChanged ? (
                      <DrawerField label="GST correction reason (required)">
                        <input
                          disabled={effectiveReadOnly}
                          value={draft.gst_correction_reason}
                          onChange={(event) => setDraft((current) => ({ ...current, gst_correction_reason: event.target.value }))}
                          placeholder="Example: GRN entry was 27%; supplier invoice confirms 18%"
                          className={inputCls}
                        />
                      </DrawerField>
                    ) : null}
                    <p className="text-[11px] text-slate-500">
                      GST correction updates taxable GST, CGST/SGST or IGST, invoice total and suggested vendor payable. Landed cost remains GST-exclusive.
                    </p>
                    {latestCorrection ? (
                      <p className="text-[11px] text-slate-500">
                        Last GST correction: {formatNumberOrBlank(latestCorrection.from_gst_pct)}% → {formatNumberOrBlank(latestCorrection.to_gst_pct)}%
                        {latestCorrection.corrected_at ? ` on ${toDDMMYYYY(latestCorrection.corrected_at)}` : ""}
                        {latestCorrection.corrected_by_display ? ` by ${latestCorrection.corrected_by_display}` : ""}
                        {latestCorrection.reason ? ` — ${latestCorrection.reason}` : ""}
                      </p>
                    ) : null}
                  </div>
                );
              })()}
            </DrawerSection>

            <DrawerSection eyebrow="Payment" title="Terms and payment dates">
              <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))" }}>
                <DrawerField label="Original payment date (calculated from PO payment terms)">
                  <input
                    disabled
                    value={grnDetailQuery.data?.actual_payment_date ? toDDMMYYYY(grnDetailQuery.data.actual_payment_date) : "-"}
                    className={inputCls}
                  />
                </DrawerField>
                <DrawerField label="Revised payment date">
                  <input disabled={effectiveReadOnly} value={draft.revised_payment_date} onChange={(event) => setDraft((current) => ({ ...current, revised_payment_date: event.target.value }))} placeholder="DD-MM-YYYY, optional" className={inputCls} />
                </DrawerField>
              </div>
            </DrawerSection>

            <DrawerSection eyebrow="Freight and logistics" title="Last mile transporter">
              {grnDetailQuery.data?.freight_type ? (
                <div className="border border-slate-200 bg-white px-2 py-1 text-[10px] text-slate-600">
                  <span className="font-semibold text-slate-800">Freight term (from PO): {grnDetailQuery.data.freight_type}</span>
                  {grnDetailQuery.data.freight_type === "FOR" && costLines.some((line) => line.cost_type === "FREIGHT") ? (
                    <div className="mt-0.5 text-amber-700">
                      ⚠ FOR means the vendor delivers to destination — a "Freight" line here is unusual; verify it, or use Last Mile Transport for PACE's own onward leg.
                    </div>
                  ) : null}
                </div>
              ) : null}
              <DrawerField label="Last mile transporter">
                {draft.last_mile_transporter_id && lastMileTransporterName ? (
                  <div className="flex items-center gap-2">
                    <span className="flex h-8 flex-1 items-center border border-emerald-300 bg-emerald-50 px-2 text-sm text-emerald-900">
                      {lastMileTransporterName}
                    </span>
                    {!effectiveReadOnly ? (
                      <button
                        type="button"
                        onClick={() => {
                          setDraft((current) => ({ ...current, last_mile_transporter_id: "" }));
                          setLastMileTransporterName("");
                        }}
                        className="h-8 border border-slate-300 bg-white px-3 text-xs text-slate-600"
                      >
                        Clear
                      </button>
                    ) : null}
                  </div>
                ) : effectiveReadOnly ? (
                  <span className="text-sm text-slate-400">—</span>
                ) : (
                  <div className="relative">
                    <input
                      type="text"
                      placeholder="Type 2+ characters to search transporter master…"
                      value={lastMileTransporterSearch}
                      onChange={(event) => setLastMileTransporterSearch(event.target.value)}
                      className={inputCls}
                    />
                    {debouncedLmtSearch.length >= 2 ? (
                      <div className="absolute left-0 right-0 top-full z-20 mt-0.5 max-h-52 overflow-y-auto border border-slate-200 bg-white shadow-md">
                        {lastMileTransporterQuery.isLoading ? (
                          <div className="px-3 py-2 text-sm text-slate-400">Searching…</div>
                        ) : null}
                        {!lastMileTransporterQuery.isLoading && lastMileTransporterResults.length === 0 ? (
                          <div className="px-3 py-2 text-sm text-slate-500">
                            No match found.{" "}
                            <button type="button" onClick={() => { setLmtCreateOpen(true); setLmtCreateName(lastMileTransporterSearch); }} className="text-sky-600 underline">
                              + New transporter
                            </button>
                          </div>
                        ) : null}
                        {lastMileTransporterResults.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => {
                              setDraft((current) => ({ ...current, last_mile_transporter_id: t.id }));
                              setLastMileTransporterName(`${t.transporter_code} — ${t.transporter_name}`);
                              setLastMileTransporterSearch("");
                            }}
                            className="block w-full border-b border-slate-100 px-3 py-2 text-left text-sm last:border-0 hover:bg-sky-50"
                          >
                            <span className="font-mono text-xs text-slate-500">{t.transporter_code}</span>
                            <span className="ml-2 font-medium">{t.transporter_name}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )}
              </DrawerField>
              {!effectiveReadOnly && !draft.last_mile_transporter_id ? (
                lmtCreateOpen ? (
                  <div className="mt-2 grid gap-2 border border-sky-200 bg-sky-50 p-3" style={{ gridTemplateColumns: "1fr 1fr auto auto" }}>
                    <input placeholder="Transporter name" value={lmtCreateName} onChange={(event) => setLmtCreateName(event.target.value)} className={inputCls} />
                    <input placeholder="GST number (optional)" value={lmtCreateGst} onChange={(event) => setLmtCreateGst(event.target.value)} className={inputCls} />
                    <button type="button" disabled={lmtCreating} onClick={() => void handleCreateTransporter()} className="h-8 bg-sky-600 px-3 text-xs font-semibold text-white disabled:opacity-50">
                      {lmtCreating ? "Saving…" : "Save"}
                    </button>
                    <button type="button" onClick={() => setLmtCreateOpen(false)} className="h-8 border border-slate-300 bg-white px-3 text-xs text-slate-600">
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button type="button" onClick={() => setLmtCreateOpen(true)} className="mt-1 text-[11px] font-semibold text-sky-600 underline">
                    + New transporter
                  </button>
                )
              ) : null}
            </DrawerSection>

            <DrawerSection eyebrow="Landed cost" title="Duty stack + ad-hoc/per-UoM charges, GST gated then treated, always Base UoM">
              <div className="grid gap-1">
                {costLines.map((line, index) => {
                  const isDuty = DUTY_COST_TYPES.has(line.cost_type);
                  return (
                    <div key={line.key} className="grid gap-1.5 items-end" style={{ gridTemplateColumns: "1.3fr 0.6fr 0.55fr 0.55fr 0.55fr 0.45fr 0.8fr 0.9fr 0.5fr" }}>
                      <select
                        disabled={effectiveReadOnly}
                        value={line.cost_type}
                        onChange={(event) => {
                          const nextCostType = event.target.value;
                          const defaults = deriveDefaultsForCostType(nextCostType, line.party_type, defaultChaId);
                          setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, cost_type: nextCostType, ...defaults } : entry)));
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
                      <div className="grid gap-0.5">
                        <input
                          disabled={effectiveReadOnly}
                          value={line.amount}
                          onChange={(event) => setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, amount: event.target.value } : entry)))}
                          placeholder={line.entry_mode === "PER_UOM" ? "Rate / unit" : "Amount"}
                          title={line.entry_mode === "PER_UOM" ? "Rate per Base UoM unit — multiplied by received qty automatically" : "Total amount"}
                          className={inputCls}
                        />
                        {line.entry_mode === "PER_UOM" && line.amount !== "" && !Number.isNaN(Number(line.amount)) && livePreview?.consideredQtyBase ? (
                          <span className="text-[9px] text-slate-400">
                            = {formatNumberOrBlank(Number(line.amount) * livePreview.consideredQtyBase)} total ({formatNumberOrBlank(livePreview.consideredQtyBase)} {grnDetailQuery.data?.base_uom_code || "units"})
                          </span>
                        ) : null}
                      </div>
                      {!isDuty ? (
                        <select
                          disabled={effectiveReadOnly}
                          value={line.entry_mode}
                          onChange={(event) => setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, entry_mode: event.target.value } : entry)))}
                          className={inputCls}
                        >
                          <option value="AD_HOC">Ad hoc</option>
                          <option value="PER_UOM">Per UoM</option>
                        </select>
                      ) : <div />}
                      {true ? (
                        <select
                          disabled={effectiveReadOnly}
                          value={line.has_gst ? "YES" : "NO"}
                          onChange={(event) => setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, has_gst: event.target.value === "YES" } : entry)))}
                          className={inputCls}
                        >
                          <option value="NO">Has GST? No</option>
                          <option value="YES">Has GST? Yes</option>
                        </select>
                      ) : <div />}
                      {line.has_gst ? (
                        <select
                          disabled={effectiveReadOnly}
                          value={line.gst_treatment}
                          onChange={(event) => setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, gst_treatment: event.target.value } : entry)))}
                          className={inputCls}
                        >
                          <option value="EXCLUSIVE">Exclusive</option>
                          <option value="INCLUSIVE">Inclusive</option>
                        </select>
                      ) : <div />}
                      {line.has_gst ? (
                        <input
                          disabled={effectiveReadOnly}
                          value={line.gst_rate}
                          onChange={(event) => setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, gst_rate: event.target.value } : entry)))}
                          placeholder="GST %"
                          className={inputCls}
                        />
                      ) : <div />}
                      <select
                        disabled={effectiveReadOnly}
                        value={line.party_type}
                        onChange={(event) => setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, party_type: event.target.value } : entry)))}
                        className={inputCls}
                        title="Which party this charge is owed to"
                      >
                        {PARTY_TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                      </select>
                      {line.party_type === "CHA" ? (
                        <select
                          disabled={effectiveReadOnly}
                          value={line.cha_id}
                          onChange={(event) => setCostLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, cha_id: event.target.value } : entry)))}
                          className={inputCls}
                          title="Which CHA this charge is owed to"
                        >
                          <option value="">Select CHA</option>
                          {chaOptions.map((cha) => <option key={cha.id} value={cha.id}>{cha.cha_code} — {cha.cha_name}</option>)}
                        </select>
                      ) : <div />}
                      {!effectiveReadOnly ? (
                        <button
                          type="button"
                          onClick={() => setCostLines((current) => current.filter((_, entryIndex) => entryIndex !== index))}
                          className="h-[26px] border border-rose-300 bg-rose-50 text-[10px] font-semibold text-rose-800"
                        >
                          Remove
                        </button>
                      ) : <div />}
                    </div>
                  );
                })}
                {!effectiveReadOnly ? (
                  <button type="button" onClick={() => setCostLines((current) => [...current, nextEmptyCostLine()])} className="mt-1 justify-self-start text-[11px] font-semibold text-sky-700">
                    + Add cost line
                  </button>
                ) : null}
                {chaOptions.length === 0 && !effectiveReadOnly ? (
                  <p className="text-[10px] text-slate-400">
                    No CHA mapped to this company yet — create one from the CHA Master page first to select it here.
                  </p>
                ) : null}
              </div>
            </DrawerSection>

            <DrawerSection eyebrow="Deductions" title='Reusable deduction types — tick "In landed?" to affect landed cost'>
              <div className="grid gap-1">
                {deductionLines.map((line, index) => (
                  <div key={line.key} className="grid gap-1.5 items-end" style={{ gridTemplateColumns: "1.2fr 0.6fr 0.5fr 0.6fr 0.9fr 0.5fr 0.5fr" }}>
                    <select
                      disabled={effectiveReadOnly}
                      value={line.deduction_type_id}
                      onChange={(event) => setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, deduction_type_id: event.target.value } : entry)))}
                      className={inputCls}
                    >
                      <option value="">Select type</option>
                      {deductionTypeOptions.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                    </select>
                    <input disabled={effectiveReadOnly} value={line.amount} onChange={(event) => setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, amount: event.target.value } : entry)))} placeholder="Amount" className={inputCls} />
                    <input disabled={effectiveReadOnly} value={line.percentage} onChange={(event) => setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, percentage: event.target.value } : entry)))} placeholder="%" className={inputCls} />
                    <input disabled={effectiveReadOnly} value={line.round_off} onChange={(event) => setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, round_off: event.target.value } : entry)))} placeholder="Round off" className={inputCls} />
                    <select
                      disabled={effectiveReadOnly}
                      value={line.party_type}
                      onChange={(event) => setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, party_type: event.target.value } : entry)))}
                      className={inputCls}
                      title="Which party this deduction is against"
                    >
                      {PARTY_TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                    <label className="flex h-[26px] items-center gap-1 text-[10px] text-slate-600">
                      <input
                        type="checkbox"
                        disabled={effectiveReadOnly}
                        checked={line.in_landed}
                        onChange={(event) => setDeductionLines((current) => current.map((entry, entryIndex) => (entryIndex === index ? { ...entry, in_landed: event.target.checked } : entry)))}
                      />
                      In landed
                    </label>
                    {!effectiveReadOnly ? (
                      <button type="button" onClick={() => setDeductionLines((current) => current.filter((_, entryIndex) => entryIndex !== index))} className="h-[26px] border border-rose-300 bg-rose-50 text-[10px] font-semibold text-rose-800">
                        Remove
                      </button>
                    ) : <div />}
                  </div>
                ))}
                {!effectiveReadOnly ? (
                  <div className="mt-1 grid gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" onClick={() => setDeductionLines((current) => [...current, nextEmptyDeductionLine()])} className="text-[11px] font-semibold text-sky-700">
                        + Add deduction
                      </button>
                      {!deductionTypeCreateOpen ? (
                        <button type="button" onClick={() => setDeductionTypeCreateOpen(true)} className="text-[11px] font-semibold text-slate-500">
                          + New deduction type
                        </button>
                      ) : null}
                    </div>
                    {deductionTypeCreateOpen ? (
                      <div className="grid gap-2 border border-sky-200 bg-sky-50 p-3" style={{ gridTemplateColumns: "1fr auto auto" }}>
                        <input
                          autoFocus
                          placeholder="Deduction type name (e.g. TDS 194Q)"
                          value={deductionTypeCreateName}
                          onChange={(event) => setDeductionTypeCreateName(event.target.value)}
                          className={inputCls}
                        />
                        <button type="button" disabled={deductionTypeCreating} onClick={() => void handleSubmitNewDeductionType()} className="h-8 bg-sky-600 px-3 text-xs font-semibold text-white disabled:opacity-50">
                          {deductionTypeCreating ? "Saving…" : "Save"}
                        </button>
                        <button type="button" onClick={() => { setDeductionTypeCreateOpen(false); setDeductionTypeCreateName(""); }} className="h-8 border border-slate-300 bg-white px-3 text-xs text-slate-600">
                          Cancel
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </DrawerSection>

            <DrawerSection
              eyebrow="Payable"
              title="Per-party payable — suggested from this GRN's own lines only, overwrite to confirm the real amount"
            >
              <div className="grid grid-cols-4 gap-2">
                {[
                  { label: "Vendor payable", liveKey: "vendorSuggested", draftKey: "vendor_payable_override" },
                  { label: "Transporter payable", liveKey: "transporterSuggested", draftKey: "transporter_payable_override" },
                  { label: "Last mile transporter payable", liveKey: "lastMileSuggested", draftKey: "last_mile_payable_override" },
                  { label: "CHA payable", liveKey: "chaSuggested", draftKey: "cha_payable_override" },
                ].map(({ label, liveKey, draftKey }) => (
                  <div key={draftKey} className="grid gap-1 border border-slate-200 bg-white px-2 py-1.5">
                    <div className="text-[9px] font-semibold uppercase tracking-[0.08em] text-slate-500">{label}</div>
                    <div className="text-[11px] text-slate-500">
                      Suggested (live): <span className="font-semibold text-slate-800">{formatNumberOrBlank(livePreview?.[liveKey]) || "0"}</span>
                    </div>
                    <div className="flex items-center gap-1">
                      <input
                        disabled={effectiveReadOnly}
                        value={draft[draftKey]}
                        onChange={(event) => setDraft((current) => ({ ...current, [draftKey]: event.target.value }))}
                        placeholder="Confirmed / overwrite"
                        className={inputCls}
                      />
                      {!effectiveReadOnly ? (
                        <button
                          type="button"
                          onClick={() => setDraft((current) => ({
                            ...current,
                            [draftKey]: String(livePreview?.[liveKey] ?? 0),
                          }))}
                          className="h-[26px] shrink-0 border border-slate-300 bg-white px-2 text-[10px] text-slate-600"
                        >
                          Use suggested
                        </button>
                      ) : null}
                      {!effectiveReadOnly && draft[draftKey] !== "" ? (
                        <button
                          type="button"
                          onClick={() => setDraft((current) => ({ ...current, [draftKey]: "" }))}
                          className="h-[26px] shrink-0 border border-slate-300 bg-white px-2 text-[10px] text-slate-600"
                        >
                          Clear
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </DrawerSection>

            {!readOnly ? (
              <DrawerSection eyebrow="Invoice Verification" title="Confirm this invoice before saving">
                <label className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                  <input
                    type="checkbox"
                    checked={invoiceVerified}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setInvoiceVerified(checked);
                      setInvoiceVerificationSnapshot(checked ? invoiceVerificationPayload : "");
                    }}
                    className="h-4 w-4"
                  />
                  I Verify
                </label>
                <p className="mt-1 text-[11px] text-slate-500">
                  Save with this checked to record your user ID. Saving an AC01 update without it clears any earlier invoice verification.
                </p>
              </DrawerSection>
            ) : null}

            <DrawerSection eyebrow="Summary" title="Live — recalculates as you edit, matches what Save will persist">
              <div className="grid grid-cols-4 gap-2">
                {[
                  ["Item value, excl. GST (live)", livePreview?.itemValue],
                  [`Material GST @ ${formatNumberOrBlank(livePreview?.materialGstPct) || "0"}% (live)`, livePreview?.materialGstAmount],
                  ["Invoice total, incl. GST (live)", livePreview?.invoiceTotal],
                  ["Landed cost total (live)", livePreview?.landedCostTotal],
                  ["Landed price / unit, Base UoM (live)", livePreview?.landedCostPerUnit],
                ].map(([label, value]) => (
                  <div key={label} className="border border-slate-200 bg-white px-2 py-1.5">
                    <div className="text-[9px] font-semibold uppercase tracking-[0.08em] text-slate-500">{label}</div>
                    <div className="text-[14px] font-semibold text-slate-900">{formatNumberOrBlank(value) || "—"}</div>
                  </div>
                ))}
              </div>
            </DrawerSection>
          </div>
        )}
      </DrawerBase>
      <GstInclusiveBackfillModal visible={showGstBackfill} onClose={() => setShowGstBackfill(false)} />
      <ModalBase
        visible={gstCorrectionReasonOpen}
        eyebrow="AC01 · GST Correction"
        title="Why is the GST % being changed?"
        message="This reason is retained in the Accounts audit trail with the old and corrected GST percentage."
        onEscape={() => setGstCorrectionReasonOpen(false)}
        initialFocusRef={gstCorrectionReasonRef}
        actions={
          <>
            <button
              type="button"
              onClick={() => setGstCorrectionReasonOpen(false)}
              disabled={saving}
              className="border border-slate-300 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!draft?.gst_correction_reason?.trim() || saving}
              onClick={() => {
                setGstCorrectionReasonOpen(false);
                void handleSave();
              }}
              className="border border-sky-700 bg-sky-700 px-4 py-1.5 text-[11px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              Continue to Save
            </button>
          </>
        }
      >
        <label className="grid gap-1 text-sm font-medium text-slate-700">
          GST correction reason <span className="text-rose-700">*</span>
          <textarea
            ref={gstCorrectionReasonRef}
            value={draft?.gst_correction_reason ?? ""}
            onChange={(event) => setDraft((current) => ({ ...current, gst_correction_reason: event.target.value }))}
            rows={3}
            placeholder="Example: GRN entry was 27%; supplier invoice confirms 18%"
            className="min-h-[78px] border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-sky-600"
          />
        </label>
      </ModalBase>
    </>
  );
}
