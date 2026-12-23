/*
 * File-Path: frontend/src/pages/dashboard/procurement/sales/PgiInvoiceGroupsCreatePage.jsx
 * Domain: PROCUREMENT / Sales
 * Purpose: §133.13 -- IBN-driven multi-invoice PGI/Invoice generation.
 *          Supersedes PgiInvoiceCreatePage.jsx (1-DO=1-Invoice, §113.15) for
 *          any DO created via the §133.12 multi-source engine -- that older
 *          page still exists untouched (additive pattern) for historical
 *          single-source DOs reachable via the legacy route.
 *          Reached from SalesInvoiceListPage.jsx's per-row "PGI & Invoice"
 *          action -- dcId arrives via screen-stack context. That queue page
 *          already fulfills the design's "SO02 -> Generate Invoice -> DO
 *          Number দিলে" entry step. SO03 owns DO review; SO02 opens straight
 *          into invoice preparation rather than duplicating a DO-detail page.
 *          Invoice-group table: one row per IBN/FO/SO/STO group,
 *          per feasibility §133.13's locked IBN grouping rule) + per-row
 *          drawer -- Invoice preview mapping, Freight, Additional Cost,
 *          Round Off, live total. "Post Goods & Create Invoice" posts every
 *          group in one DO-level action.
 * Authority: Frontend
 */

import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import TransactionCompanySelector from "../../../../components/inputs/TransactionCompanySelector.jsx";
import { resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import QuickFilterInput from "../../../../components/inputs/QuickFilterInput.jsx";
import ErpDenseFormRow from "../../../../components/forms/ErpDenseFormRow.jsx";
import ErpComboboxField from "../../../../components/forms/ErpComboboxField.jsx";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import DrawerBase from "../../../../components/layer/DrawerBase.jsx";
import ErpScreenScaffold, { ErpSectionCard } from "../../../../components/templates/ErpScreenScaffold.jsx";
import { useMenu } from "../../../../context/useMenu.js";
import { usePaymentTermOptionsQuery } from "../../../../hooks/queries/useProcurementMasterQueries.js";
import { getActiveScreenContext, popScreen } from "../../../../navigation/screenStackEngine.js";
import { openActionPrompt } from "../../../../store/actionPrompt.js";
import { getManualDocumentDateBounds, isManualDocumentDateWithinWindow, MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE } from "../../../../utils/manualDocumentDateWindow.js";
import { todayIsoInIndia } from "../../../../utils/indiaDate.js";
import {
  cancelPgiInvoiceGroups,
  createDdInvoiceOnly,
  createAdditionalCostCategory,
  getDeliveryOrderUnified,
  listAdditionalCostCategories,
  listDeliveryOrders,
  postPgiInvoiceGroups,
  postDdInvoicePgi,
  previewInvoiceGroups,
} from "../procurementApi.js";

const EXCLUSIVE_FREIGHT_TERMS = new Set(["FREIGHT_SEPARATE", "FREIGHT_AT_ACTUALS", "EX_TRANSPORTER_GODOWN"]);
const MANUAL_DATE_BOUNDS = getManualDocumentDateBounds();

function toNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}
function formatFixed(value, digits = 2) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric.toFixed(digits) : (0).toFixed(digits);
}
function formatDate(value) {
  if (!value) return "—";
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString("en-GB");
}
function itemTaxBreakup(line, gstType, resolvedTax = null) {
  const rate = resolvedTax?.gst_rate ?? toNumber(line.gst_rate);
  const amount = resolvedTax?.gst_amount ?? toNumber(line.gst_amount);
  if (gstType === "CGST_SGST") {
    return [
      { label: "CGST", rate: rate / 2, amount: amount / 2 },
      { label: "SGST", rate: rate / 2, amount: amount / 2 },
    ];
  }
  return [{ label: "IGST", rate, amount }];
}
function resolveStoTaxPreview(group, input) {
  const entries = new Map((input?.sto_tax_lines || []).map((entry) => [entry.dc_line_id, entry]));
  const lines = (group.lines || []).map((line) => {
    const entry = entries.get(line.dc_line_id);
    const rate = entry?.gst_rate === "" || entry?.gst_rate == null ? null : Number(entry.gst_rate);
    const treatment = entry?.gst_treatment === "INCLUSIVE" || entry?.gst_treatment === "EXCLUSIVE" ? entry.gst_treatment : null;
    const gross = toNumber(line.quantity) * toNumber(line.unit_value);
    if (!treatment || !Number.isFinite(rate) || rate < 0) {
      return { line, gst_rate: 0, gst_amount: 0, taxable_value: gross, line_total: gross, freight_taxable_allocation: 0 };
    }
    const taxable = treatment === "INCLUSIVE" ? gross / (1 + rate / 100) : gross;
    const gst = treatment === "INCLUSIVE" ? gross - taxable : taxable * (rate / 100);
    return { line, gst_rate: rate, gst_amount: gst, taxable_value: taxable, line_total: treatment === "INCLUSIVE" ? gross : taxable + gst, freight_taxable_allocation: 0 };
  });
  const freight = input?.freight || {};
  const amount = toNumber(freight.amount);
  const method = freight.tax_method;
  let extraFreight = 0;
  const freightDisplay = freight.included && !freight.to_pay && amount > 0 ? amount : 0;
  let separateFreightTaxable = 0;
  let separateFreightGst = 0;
  if (freight.included && !freight.to_pay && amount > 0) {
    if (method === "ADD_TO_TAXABLE_VALUE") {
      const materialTaxable = lines.reduce((sum, line) => sum + line.taxable_value, 0);
      let remaining = amount;
      lines.forEach((line, index) => {
        const allocation = index === lines.length - 1 ? remaining : Number((amount * line.taxable_value / materialTaxable).toFixed(4));
        remaining = Number((remaining - allocation).toFixed(4));
        const freightGst = allocation * (line.gst_rate / 100);
        line.taxable_value += allocation;
        line.freight_taxable_allocation = allocation;
        line.gst_amount += freightGst;
        line.line_total += allocation + freightGst;
      });
    } else if (method === "TAX_SEPARATELY") {
      const freightRate = toNumber(freight.gst_rate);
      if (freight.gst_treatment === "INCLUSIVE") {
        separateFreightTaxable = amount / (1 + freightRate / 100);
        separateFreightGst = amount - separateFreightTaxable;
      } else {
        separateFreightTaxable = amount;
        separateFreightGst = amount * (freightRate / 100);
      }
    } else if (method === "NO_GST") {
      extraFreight = amount;
    }
  }
  const taxable = lines.reduce((sum, line) => sum + line.taxable_value, 0) + separateFreightTaxable;
  const gst = lines.reduce((sum, line) => sum + line.gst_amount, 0) + separateFreightGst;
  return { lines, taxable, gst, extraFreight, freightDisplay };
}

function hsnTaxRows(group, input) {
  const rows = new Map();
  const previewLines = group.source_type === "STO"
    ? resolveStoTaxPreview(group, input).lines
    : (group.lines || []).map((line) => ({ line, gst_rate: toNumber(line.gst_rate), gst_amount: toNumber(line.gst_amount), taxable_value: toNumber(line.quantity) * toNumber(line.unit_value) }));
  for (const previewLine of previewLines) {
    const { line } = previewLine;
    const rate = toNumber(previewLine.gst_rate);
    const key = `${line.hsn_code || "—"}:${rate}`;
    const current = rows.get(key) || {
      hsn_code: line.hsn_code || "—",
      gst_rate: rate,
      taxable_value: 0,
      cgst_amount: 0,
      sgst_amount: 0,
      igst_amount: 0,
    };
    current.taxable_value += toNumber(previewLine.taxable_value);
    if (group.gst_type === "CGST_SGST") {
      current.cgst_amount += toNumber(previewLine.gst_amount) / 2;
      current.sgst_amount += toNumber(previewLine.gst_amount) / 2;
    } else {
      current.igst_amount += toNumber(previewLine.gst_amount);
    }
    rows.set(key, current);
  }
  return [...rows.values()];
}
function invoiceLineDescription(line) {
  const name = line.document_name || line.material_display || line.material_id || "—";
  const code = line.material_display || line.material_id;
  return code && code !== name ? `${name} (${code})` : name;
}
// §133.21 -- show Rate/Per exactly as chosen at SO creation (Fixed/Pack
// UoM/Base UoM) instead of always converting to the per-base-UOM value
// used underneath for Amount. Falls back to the base-UOM figures for DO
// lines saved before this existed (display_rate_basis null, e.g. STO).
function invoiceLineRateDisplay(line) {
  if (line.display_rate_basis === "FIXED") {
    return { rate: line.display_rate, per: "Fixed" };
  }
  if (line.display_rate_basis && line.display_uom_code) {
    return { rate: line.display_rate, per: line.display_uom_code };
  }
  return { rate: line.unit_value, per: line.uom_code || "—" };
}
function makeKey() {
  return Math.random().toString(36).slice(2);
}

function defaultGroupInput(group, dc) {
  const posted = group.posted_invoice || {};
  const postedTaxByDcLineId = new Map((posted.lines || []).map((line) => [line.dc_line_id, line]));
  // A Bulk-DO-Upload DO already carries the Tally Invoice / IBN the user
  // entered in the upload sheet; prefill them so posting one DO here does
  // not ask for (or silently overwrite) the same values again.
  return {
    tally_invoice_number: posted.tally_invoice_number || dc?.pre_invoice_tally_invoice_number || "",
    tally_invoice_date: posted.tally_invoice_date || dc?.pre_invoice_tally_invoice_date || "",
    inbound_number: posted.inbound_number || dc?.pre_invoice_inbound_number || "",
    e_way_bill_applicable: posted.e_way_bill_applicable === true,
    e_way_bill_number: posted.e_way_bill_number || "",
    freight: { to_pay: posted.freight_to_pay === true, included: posted.freight_included === true, mode: posted.freight_mode || "AD_HOC", amount: posted.freight_amount ?? "", rate: posted.freight_rate ?? "", gst_included: posted.freight_gst_included === true, gst_treatment: posted.freight_gst_treatment || "EXCLUSIVE", gst_rate: posted.freight_gst_rate ?? "", tax_method: posted.freight_tax_method || "" },
    // Blank is deliberate. A legacy DO line's 0% snapshot is not a GST
    // decision; Accounts must explicitly choose even a valid 0% outcome.
    sto_tax_lines: group.source_type === "STO" ? (group.lines || []).map((line) => {
      const postedTax = postedTaxByDcLineId.get(line.dc_line_id);
      return { dc_line_id: line.dc_line_id, gst_treatment: postedTax?.gst_treatment || "", gst_rate: postedTax?.gst_rate ?? "" };
    }) : [],
    selected_sto_tax_line_ids: [],
    additional_costs: [],
    // Found live 2026-09-03 (business owner) -- SO01's own per-line Round
    // Off never carried through here; this field always started blank
    // regardless of what was entered at SO creation. Defaults to the SO's
    // own round off for this group (0 if the SO never set one) before a
    // posted invoice exists; once posted, the posted value is authoritative.
    round_off_amount: posted.round_off_amount ?? group.so_round_off_amount ?? "",
    remarks: posted.remarks || "",
    __groupSnapshot: group,
  };
}

function AddressCell({ party }) {
  if (!party?.name && !party?.address && !party?.state) return "—";
  return (
    <div className="min-w-[180px] max-w-[260px] whitespace-normal leading-4">
      {party?.name ? <div className="font-semibold text-slate-900">{party.name}</div> : null}
      {party?.address ? <div className="text-slate-700">{party.address}</div> : null}
      {party?.state ? <div className="text-slate-500">{party.state}</div> : null}
    </div>
  );
}

// Live client-side preview only -- the server always recomputes this
// authoritatively at post time (§133.13's own locked note: "live-
// recalculated Total Value" is a UI convenience, never trusted for the
// actual posting).
function computeGroupPreviewTotal(group, input) {
  if (group.source_type === "STO") {
    const sto = resolveStoTaxPreview(group, input);
    const additionalTotal = (input.additional_costs || []).reduce((sum, ac) => {
      const amount = toNumber(ac.amount);
      if (!ac.gst_included) return sum + amount;
      const rate = toNumber(ac.gst_rate);
      const gstAmt = ac.gst_treatment === "INCLUSIVE" ? amount - amount / (1 + rate / 100) : amount * (rate / 100);
      return sum + (ac.gst_treatment === "EXCLUSIVE" ? amount + gstAmt : amount);
    }, 0);
    const preRound = sto.taxable + sto.gst + sto.extraFreight + additionalTotal;
    const roundOff = toNumber(input.round_off_amount);
    return { preRound, total: Number((preRound + roundOff).toFixed(2)), roundOff, freightContribution: sto.freightDisplay, additionalTotal, taxableValue: sto.taxable, gstAmount: sto.gst };
  }
  const freightEligible = Boolean(group.freight_term && EXCLUSIVE_FREIGHT_TERMS.has(group.freight_term));
  const freight = input.freight || {};
  let freightContribution = 0;
  if (freightEligible && !freight.to_pay && freight.included) {
    const amount = freight.mode === "RATE" ? toNumber(freight.rate) * group.net_weight : toNumber(freight.amount);
    let gstAmt = 0;
    if (freight.gst_included) {
      const rate = toNumber(freight.gst_rate);
      gstAmt = freight.gst_treatment === "INCLUSIVE" ? amount - amount / (1 + rate / 100) : amount * (rate / 100);
    }
    freightContribution = amount + (freight.gst_included && freight.gst_treatment === "EXCLUSIVE" ? gstAmt : 0);
  }
  const additionalTotal = (input.additional_costs || []).reduce((sum, ac) => {
    const amount = toNumber(ac.amount);
    if (!ac.gst_included) return sum + amount;
    const rate = toNumber(ac.gst_rate);
    const gstAmt = ac.gst_treatment === "INCLUSIVE" ? amount - amount / (1 + rate / 100) : amount * (rate / 100);
    return sum + (ac.gst_treatment === "EXCLUSIVE" ? amount + gstAmt : amount);
  }, 0);
  const preRound = group.total_taxable_value + group.total_gst_amount + freightContribution + additionalTotal;
  const roundOff = toNumber(input.round_off_amount);
  const total = Number((preRound + roundOff).toFixed(2));
  return { preRound, total, roundOff, freightContribution, additionalTotal };
}

// §133.13's per-row field mapping is validated the same way both here and
// at final submit (allGroupsReady) -- kept as one function so "Save & Next"
// can never advance a row that would later fail server-side validation.
function groupInputIsValid(group, input) {
  return !groupInputValidationMessage(group, input);
}

// The preview returns the backend-derived Depot backlog flag with each group.
// Keep the client guard, but never duplicate the temporary cutoff here: the
// POST handler remains authoritative and one server value drives both views.
const PHASE_3_START = "2026-09-08";
function groupHasUrgentYes(group) {
  return (group.lines || []).some((line) => line.urgent_dispatch_decision === "YES");
}
function isTodayIso(dateStr) {
  return dateStr === todayIsoInIndia();
}

function groupInputValidationMessage(group, input) {
  if (!input) return "Invoice group input is unavailable. Reload and try again.";
  if (!input.tally_invoice_number.trim() || !input.tally_invoice_date) return "Tally Invoice Number and Date are required.";
  if (!isManualDocumentDateWithinWindow(input.tally_invoice_date)) return MANUAL_DOCUMENT_DATE_WINDOW_MESSAGE;
  const pastBackfillWindow = todayIsoInIndia() >= PHASE_3_START;
  const withinGrace = Boolean(group.tally_date_floor) && input.tally_invoice_date >= group.tally_date_floor && input.tally_invoice_date <= todayIsoInIndia();
  // A DD DO only gets its invoice here (stock moves later on the Dispatch Date), so the backend has no same-day rule for it.
  if (pastBackfillWindow && !group.is_dd_invoice_only && !isTodayIso(input.tally_invoice_date) && !withinGrace && !groupHasUrgentYes(group) && !group.allows_backlog_tally_date) {
    return "Tally Invoice Date must equal today's date, unless this dispatch was marked Urgent (Yes), is within the Depot backlog window, or is Dependent Direct within the last 2 days.";
  }
  if (group.ibn_required && !input.inbound_number.trim()) return "Inbound Number (IBN) is required for this invoice group.";

  if (group.source_type === "STO") {
    const taxLines = input.sto_tax_lines || [];
    if (taxLines.length !== (group.lines || []).length || taxLines.some((line) => !line.dc_line_id || !["INCLUSIVE", "EXCLUSIVE"].includes(line.gst_treatment) || line.gst_rate === "" || !Number.isFinite(Number(line.gst_rate)) || Number(line.gst_rate) < 0)) {
      return "Select GST treatment and a valid GST rate for every STO item. Explicit 0% is allowed.";
    }
    const freight = input.freight || {};
    const term = String(group.freight_term || "").toUpperCase();
    if (term === "FOR") {
      if (freight.to_pay || freight.included) return "FOR freight is already in the material rate; no separate freight can be added.";
    } else if (freight.to_pay) {
      if (!["FREIGHT_SEPARATE", "FREIGHT_AT_ACTUALS"].includes(term)) return "To Pay freight is available only for Freight Separate and Freight at Actuals.";
    } else {
      if (!freight.included || !(toNumber(freight.amount) > 0)) return term === "EX_TRANSPORTER_GODOWN" ? "Enter the required first-mile freight amount." : "Enter the freight amount or mark freight To Pay.";
      if (!["ADD_TO_TAXABLE_VALUE", "TAX_SEPARATELY", "NO_GST"].includes(freight.tax_method)) return "Choose how the STO freight is taxed.";
      if (freight.tax_method === "TAX_SEPARATELY" && (!["INCLUSIVE", "EXCLUSIVE"].includes(freight.gst_treatment) || freight.gst_rate === "" || !Number.isFinite(Number(freight.gst_rate)) || Number(freight.gst_rate) < 0)) {
        return "Choose freight GST treatment and a valid freight GST rate.";
      }
    }
  }

  const freightEligible = Boolean(group.freight_term && EXCLUSIVE_FREIGHT_TERMS.has(group.freight_term));
  if (freightEligible && input.freight?.included && !input.freight?.to_pay) {
    const freightValue = input.freight.mode === "RATE" ? input.freight.rate : input.freight.amount;
    if (!(toNumber(freightValue) > 0)) return input.freight.mode === "RATE" ? "Enter a positive freight rate before validating." : "Enter a positive freight amount before validating.";
  }
  if ((input.additional_costs || []).some((line) => !line.category_id || !(toNumber(line.amount) > 0))) {
    return "Every additional-cost line needs a category and a positive amount.";
  }
  if (input.round_off_amount !== "" && !Number.isFinite(Number(input.round_off_amount))) return "Round Off must be a valid number.";
  return "";
}

function StoItemTaxResolution({ group, input, onChange }) {
  const [applyTreatment, setApplyTreatment] = useState("EXCLUSIVE");
  const [applyRate, setApplyRate] = useState("");
  const selectedIds = new Set(input.selected_sto_tax_line_ids || []);
  const taxLines = input.sto_tax_lines || [];
  const updateTaxLines = (next) => onChange({ sto_tax_lines: next });
  const updateOne = (dcLineId, patch) => updateTaxLines(taxLines.map((line) => line.dc_line_id === dcLineId ? { ...line, ...patch } : line));
  const applyTo = (lineIds) => {
    if (applyRate === "" || !Number.isFinite(Number(applyRate)) || Number(applyRate) < 0) return;
    updateTaxLines(taxLines.map((line) => lineIds.has(line.dc_line_id) ? { ...line, gst_treatment: applyTreatment, gst_rate: applyRate } : line));
  };
  const toggleSelected = (dcLineId) => {
    const next = new Set(selectedIds);
    if (next.has(dcLineId)) next.delete(dcLineId); else next.add(dcLineId);
    onChange({ selected_sto_tax_line_ids: [...next] });
  };

  return (
    <div className="grid gap-3 border border-sky-300 bg-sky-50 p-3">
      <div>
        <div className="text-xs font-bold uppercase tracking-[0.06em] text-sky-950">STO Item GST Resolution</div>
        <div className="mt-1 text-xs text-sky-900">Rate is fixed from the STO. Select GST treatment and total GST rate here; the system derives CGST/SGST or IGST from sender and receiver states.</div>
      </div>
      <div className="grid gap-2 md:grid-cols-[160px_140px_auto_auto] md:items-end">
        <label className="grid gap-1 text-xs font-semibold text-slate-700"><span>Treatment</span><select value={applyTreatment} onChange={(event) => setApplyTreatment(event.target.value)} className="h-8 border border-slate-300 bg-white px-2 text-sm"><option value="EXCLUSIVE">Exclusive</option><option value="INCLUSIVE">Inclusive</option></select></label>
        <label className="grid gap-1 text-xs font-semibold text-slate-700"><span>Total GST Rate %</span><input type="number" min="0" step="0.01" value={applyRate} onChange={(event) => setApplyRate(event.target.value)} className="h-8 border border-slate-300 bg-white px-2 text-sm" /></label>
        <button type="button" onClick={() => applyTo(new Set((group.lines || []).map((line) => line.dc_line_id)))} className="h-8 border border-sky-700 bg-sky-100 px-3 text-xs font-semibold text-sky-950">Apply to all</button>
        <button type="button" disabled={selectedIds.size === 0} onClick={() => applyTo(selectedIds)} className="h-8 border border-sky-700 bg-white px-3 text-xs font-semibold text-sky-950 disabled:opacity-50">Apply selected ({selectedIds.size})</button>
      </div>
      <div className="overflow-x-auto border border-sky-200 bg-white">
        <table className="min-w-full border-collapse text-xs"><thead className="bg-slate-100"><tr><th className="border border-slate-300 p-2"><input type="checkbox" aria-label="Select all STO tax lines" checked={(group.lines || []).length > 0 && selectedIds.size === (group.lines || []).length} onChange={(event) => onChange({ selected_sto_tax_line_ids: event.target.checked ? (group.lines || []).map((line) => line.dc_line_id) : [] })} /></th><th className="border border-slate-300 p-2 text-left">Material</th><th className="border border-slate-300 p-2 text-right">Qty</th><th className="border border-slate-300 p-2 text-right">Pack Qty</th><th className="border border-slate-300 p-2 text-right">Rate</th><th className="border border-slate-300 p-2">Treatment</th><th className="border border-slate-300 p-2">GST Rate %</th></tr></thead><tbody>{(group.lines || []).map((line) => {
          const entry = taxLines.find((candidate) => candidate.dc_line_id === line.dc_line_id) || { gst_treatment: "", gst_rate: "" };
          return <tr key={line.dc_line_id}><td className="border border-slate-300 p-2 text-center"><input type="checkbox" aria-label={`Select tax line ${line.dc_line_id}`} checked={selectedIds.has(line.dc_line_id)} onChange={() => toggleSelected(line.dc_line_id)} /></td><td className="border border-slate-300 p-2">{invoiceLineDescription(line)}</td><td className="border border-slate-300 p-2 text-right">{formatFixed(line.quantity, 3)} {line.uom_code}</td><td className="border border-slate-300 p-2 text-right">{line.pack_qty != null ? `${formatFixed(line.pack_qty, 3)} ${line.pack_uom_code || ""}`.trim() : "—"}</td><td className="border border-slate-300 p-2 text-right">{formatFixed(line.unit_value, 4)} / {line.uom_code}{line.pack_qty != null && toNumber(line.pack_qty) > 0 && line.pack_uom_code ? <div className="text-[10px] text-slate-500">= {formatFixed(toNumber(line.unit_value) * toNumber(line.quantity) / toNumber(line.pack_qty), 4)} / {line.pack_uom_code}</div> : null}</td><td className="border border-slate-300 p-1"><select value={entry.gst_treatment} onChange={(event) => updateOne(line.dc_line_id, { gst_treatment: event.target.value })} className="h-8 w-full border border-slate-300 bg-white px-2"><option value="">Select</option><option value="EXCLUSIVE">Exclusive</option><option value="INCLUSIVE">Inclusive</option></select></td><td className="border border-slate-300 p-1"><input type="number" min="0" step="0.01" value={entry.gst_rate} onChange={(event) => updateOne(line.dc_line_id, { gst_rate: event.target.value })} className="h-8 w-full border border-slate-300 bg-white px-2 text-right" /></td></tr>;
        })}</tbody></table>
      </div>
    </div>
  );
}

function StoFreightResolution({ group, input, onFreightChange }) {
  const freight = input.freight || {};
  const term = String(group.freight_term || "").toUpperCase();
  const toPayAllowed = term === "FREIGHT_SEPARATE" || term === "FREIGHT_AT_ACTUALS";
  if (term === "FOR") {
    return <div className="border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700"><strong>Freight Term: FOR.</strong> Freight is already included in the STO material rate, so SO02 has no separate freight or freight-tax input.</div>;
  }
  const amountLabel = term === "FREIGHT_SEPARATE" ? "Agreed separate freight amount" : term === "FREIGHT_AT_ACTUALS" ? "Actual transporter freight amount" : "First-mile freight amount (to transporter godown)";
  return (
    <div className="grid gap-3 border border-sky-300 bg-sky-50 p-3">
      <div><div className="text-xs font-bold uppercase tracking-[0.06em] text-sky-950">STO Freight — {term}</div><div className="mt-1 text-xs text-sky-900">{term === "EX_TRANSPORTER_GODOWN" ? "Only the sending location to transporter-godown leg belongs on this invoice." : "This freight decision belongs to this STO invoice group only."}</div></div>
      {toPayAllowed ? <div className="grid gap-1 text-xs font-semibold text-slate-700"><span>Freight settlement</span><div className="flex gap-2"><button type="button" onClick={() => onFreightChange({ to_pay: true, included: false, amount: "", tax_method: "" })} className={`px-3 py-2 text-xs font-semibold ${freight.to_pay ? "border border-emerald-700 bg-emerald-100 text-emerald-900" : "border border-slate-300 bg-white text-slate-700"}`}>To Pay</button><button type="button" onClick={() => onFreightChange({ to_pay: false, included: true })} className={`px-3 py-2 text-xs font-semibold ${!freight.to_pay ? "border border-sky-700 bg-sky-100 text-sky-950" : "border border-slate-300 bg-white text-slate-700"}`}>Add to invoice</button></div></div> : null}
      {!freight.to_pay ? <div className="grid gap-3 md:grid-cols-2"><ErpDenseFormRow label={amountLabel} required><input type="number" min="0" step="0.01" value={freight.amount} onChange={(event) => onFreightChange({ included: true, amount: event.target.value })} className="h-9 w-full border border-slate-300 bg-white px-3 text-sm text-slate-900" /></ErpDenseFormRow><ErpDenseFormRow label="Freight tax method" required><select value={freight.tax_method} onChange={(event) => onFreightChange({ included: true, tax_method: event.target.value })} className="h-9 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900"><option value="">Select method</option><option value="ADD_TO_TAXABLE_VALUE">Add to taxable value</option><option value="TAX_SEPARATELY">Freight taxed separately</option><option value="NO_GST">No GST on freight</option></select></ErpDenseFormRow>{freight.tax_method === "TAX_SEPARATELY" ? <><ErpDenseFormRow label="Freight GST treatment" required><select value={freight.gst_treatment} onChange={(event) => onFreightChange({ gst_treatment: event.target.value })} className="h-9 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900"><option value="EXCLUSIVE">Exclusive</option><option value="INCLUSIVE">Inclusive</option></select></ErpDenseFormRow><ErpDenseFormRow label="Freight GST rate %" required><input type="number" min="0" step="0.01" value={freight.gst_rate} onChange={(event) => onFreightChange({ gst_rate: event.target.value })} className="h-9 w-full border border-slate-300 bg-white px-3 text-sm text-slate-900" /></ErpDenseFormRow></> : null}</div> : <div className="text-xs font-semibold text-slate-700">Freight is To Pay. No freight amount or freight GST will be added to this seller invoice.</div>}
    </div>
  );
}

function InvoiceGroupDrawer({ group, input, dc, paymentTermLabel, onChange, onFreightChange, onAddAdditionalCost, onUpdateAdditionalCost, onRemoveAdditionalCost, categories, onCategoryCreated, onClose, onSaveNext, hasNext, readOnly }) {
  const [newCategoryName, setNewCategoryName] = useState("");
  const [creatingCategory, setCreatingCategory] = useState(false);
  const [validationError, setValidationError] = useState("");
  const freightEligible = Boolean(group.freight_term && EXCLUSIVE_FREIGHT_TERMS.has(group.freight_term));
  const totals = computeGroupPreviewTotal(group, input);
  const displayedTotal = readOnly && group.posted_invoice?.total_invoice_value != null
    ? toNumber(group.posted_invoice.total_invoice_value)
    : totals.total;
  const categoryOptions = categories.map((c) => ({ value: c.id, label: c.category_name }));
  const stoTaxPreview = group.source_type === "STO" ? resolveStoTaxPreview(group, input) : null;
  const taxRows = hsnTaxRows(group, input);
  const previewTaxableValue = group.source_type === "STO" ? totals.taxableValue : group.total_taxable_value;
  const hsnCgstAmount = taxRows.reduce((sum, row) => sum + toNumber(row.cgst_amount), 0);
  const hsnSgstAmount = taxRows.reduce((sum, row) => sum + toNumber(row.sgst_amount), 0);
  const hsnIgstAmount = taxRows.reduce((sum, row) => sum + toNumber(row.igst_amount), 0);
  const freightOnlyGst = group.source_type === "STO" ? Math.max(0, toNumber(totals.gstAmount) - hsnCgstAmount - hsnSgstAmount - hsnIgstAmount) : 0;
  const previewCgstAmount = group.source_type === "STO" ? hsnCgstAmount + (group.gst_type === "CGST_SGST" ? freightOnlyGst / 2 : 0) : group.total_cgst_amount;
  const previewSgstAmount = group.source_type === "STO" ? hsnSgstAmount + (group.gst_type === "CGST_SGST" ? freightOnlyGst / 2 : 0) : group.total_sgst_amount;
  const previewIgstAmount = group.source_type === "STO" ? hsnIgstAmount + (group.gst_type === "IGST" ? freightOnlyGst : 0) : group.total_igst_amount;

  function handleSaveNext() {
    if (readOnly) {
      onClose();
      return;
    }
    const message = groupInputValidationMessage(group, input);
    if (message) {
      setValidationError(message);
      return;
    }
    setValidationError("");
    onSaveNext();
  }

  useEffect(() => {
    if (readOnly) return undefined;
    function handleValidateShortcut(event) {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.key.toLowerCase() !== "v") return;
      event.preventDefault();
      handleSaveNext();
    }
    window.addEventListener("keydown", handleValidateShortcut);
    return () => window.removeEventListener("keydown", handleValidateShortcut);
  }, [group, input, onSaveNext, readOnly]);

  async function handleCreateCategory() {
    const name = newCategoryName.trim();
    if (!name) return;
    setCreatingCategory(true);
    try {
      const created = await createAdditionalCostCategory({ category_name: name });
      onCategoryCreated(created);
      setNewCategoryName("");
    } catch {
      // silently ignored -- category list refetch on next open will show any
      // real server-side duplicate anyway, no need for a second error surface here
    } finally {
      setCreatingCategory(false);
    }
  }

  return (
    <DrawerBase visible side="center" title={`${group.source_display_number || group.document_number || "Invoice group"} — ${readOnly ? "Posted Invoice View" : "Invoice Preparation"}`} onEscape={onClose} onClose={onClose} width="min(1120px, calc(100vw - 24px))">
      <div className="grid gap-4">
        <div className="grid gap-3 border border-slate-300 bg-white p-4 text-sm text-slate-900">
          <div className="border-b border-slate-400 pb-2 text-center text-lg font-bold uppercase">Invoice Preparation</div>
          <div className="grid border border-slate-300 text-xs md:grid-cols-2">
            <div className="grid gap-2 border-b border-slate-300 p-3 md:border-b-0 md:border-r">
              <div className="font-bold uppercase">Supplier</div>
              <div className="font-semibold">{group.seller?.name || "—"}</div>
              <div>{group.seller?.address || "—"}</div>
              <div>{group.seller?.state || "—"}{group.seller?.gst_number ? ` | GSTIN: ${group.seller.gst_number}` : ""}</div>
              <div className="my-1 border-t border-slate-200" />
              <div className="font-bold uppercase">Consignee (Ship To)</div>
              <div className="font-semibold">{group.ship_to?.name || "—"}</div>
              <div>{group.ship_to?.address || "—"}</div>
              <div>{group.ship_to?.state || "—"}{group.ship_to?.gst_number ? ` | GSTIN: ${group.ship_to.gst_number}` : ""}</div>
              <div className="mt-2 font-bold uppercase">Buyer (Bill To)</div>
              <div className="font-semibold">{group.bill_to?.name || "—"}</div>
              <div>{group.bill_to?.address || "—"}</div>
              <div>{group.bill_to?.state || "—"}{group.bill_to?.gst_number ? ` | GSTIN: ${group.bill_to.gst_number}` : ""}</div>
            </div>
            <div className="grid grid-cols-2 content-start text-xs [&>div]:border-b [&>div]:border-slate-200 [&>div]:p-2">
              <div>Invoice No.<strong className="block">{input.tally_invoice_number || "—"}</strong></div>
              <div>Dated<strong className="block">{formatDate(input.tally_invoice_date)}</strong></div>
              <div>Delivery Note<strong className="block">{dc?.lr_number || "—"}</strong></div>
              <div>Delivery Note Date<strong className="block">{formatDate(dc?.lr_date)}</strong></div>
              <div>Buyer&apos;s Order No.<strong className="block">{group.customer_po_number || "—"}</strong></div>
              <div>{group.source_type === "SALES_ORDER" ? "SO Date" : "STO Date"}<strong className="block">{formatDate(group.document_date)}</strong></div>
              {group.ibn_required ? <div>Inbound No. (IBN)<strong className="block">{input.inbound_number || "—"}</strong></div> : null}
              <div>Dispatched Through<strong className="block">{dc?.transporter_display || "—"}</strong></div>
              <div>Motor Vehicle No.<strong className="block">{dc?.vehicle_number || "—"}</strong></div>
              <div>Mode/Terms of Payment<strong className="block">{paymentTermLabel || "—"}</strong></div>
              <div>e-Way Bill No.<strong className="block">{input.e_way_bill_applicable ? (input.e_way_bill_number || "Pending") : "Not applicable"}</strong></div>
              <div>GST Type<strong className="block">{group.gst_type === "CGST_SGST" ? "CGST + SGST" : "IGST"}</strong></div>
            </div>
          </div>

          <div className="overflow-x-auto border border-slate-300">
            <table className="min-w-full border-collapse text-xs">
              <thead className="bg-slate-800 text-white"><tr><th className="border border-slate-500 p-2 text-left">Sl. No.</th><th className="border border-slate-500 p-2 text-left">Description of Goods</th><th className="border border-slate-500 p-2 text-left">HSN/SAC</th><th className="border border-slate-500 p-2 text-right">Quantity</th><th className="border border-slate-500 p-2 text-right">Pack Qty</th><th className="border border-slate-500 p-2 text-right">Rate</th><th className="border border-slate-500 p-2 text-left">Per</th><th className="border border-slate-500 p-2 text-right">Amount</th></tr></thead>
              {group.lines.map((line, index) => {
                const rateDisplay = invoiceLineRateDisplay(line);
                const resolvedTax = stoTaxPreview?.lines.find((entry) => entry.line.dc_line_id === line.dc_line_id) || null;
                return (
                <tbody key={line.dc_line_id}>
                  <tr><td className="border border-slate-300 p-2 align-top">{index + 1}</td><td className="border border-slate-300 p-2 align-top"><strong>{invoiceLineDescription(line)}</strong>{line.batch_number ? <div className="mt-1 text-slate-500">Batch: {line.batch_number}</div> : null}</td><td className="border border-slate-300 p-2 align-top">{line.hsn_code || "—"}</td><td className="border border-slate-300 p-2 text-right align-top">{formatFixed(line.quantity, 3)}</td><td className="border border-slate-300 p-2 text-right align-top">{line.pack_qty != null ? formatFixed(line.pack_qty, 3) : "—"}</td><td className="border border-slate-300 p-2 text-right align-top">{formatFixed(rateDisplay.rate, 4)}</td><td className="border border-slate-300 p-2 align-top">{rateDisplay.per}</td><td className="border border-slate-300 p-2 text-right align-top font-semibold">{formatFixed(toNumber(line.quantity) * toNumber(line.unit_value))}</td></tr>
                  {itemTaxBreakup(line, group.gst_type, resolvedTax).map((tax) => <tr key={`${line.dc_line_id}-${tax.label}`}><td className="border-x border-slate-300" /><td colSpan="5" className="border-x border-slate-300 px-2 py-1 text-right italic">Output {tax.label} @ {formatFixed(tax.rate, 2)}%</td><td className="border-x border-slate-300 p-1">{tax.label}</td><td className="border-x border-slate-300 p-1 text-right font-semibold">{formatFixed(tax.amount)}</td></tr>)}
                </tbody>
                );
              })}
              <tfoot><tr className="font-bold"><td colSpan="3" className="border border-slate-300 p-2 text-right">Total</td><td className="border border-slate-300 p-2 text-right">{formatFixed(group.net_weight, 3)}</td><td className="border border-slate-300 p-2" /><td colSpan="2" className="border border-slate-300 p-2" /><td className="border border-slate-300 p-2 text-right">{formatFixed(displayedTotal)}</td></tr></tfoot>
            </table>
          </div>

          <div className="overflow-x-auto border border-slate-300">
            <table className="min-w-full border-collapse text-xs"><thead className="bg-slate-100"><tr><th rowSpan="2" className="border border-slate-300 p-2">HSN/SAC</th><th rowSpan="2" className="border border-slate-300 p-2 text-right">Taxable Value</th>{group.gst_type === "CGST_SGST" ? <><th colSpan="2" className="border border-slate-300 p-2">CGST</th><th colSpan="2" className="border border-slate-300 p-2">SGST</th></> : <th colSpan="2" className="border border-slate-300 p-2">IGST</th>}<th rowSpan="2" className="border border-slate-300 p-2 text-right">Total Tax</th></tr><tr>{group.gst_type === "CGST_SGST" ? <><th className="border border-slate-300 p-1">Rate</th><th className="border border-slate-300 p-1 text-right">Amount</th><th className="border border-slate-300 p-1">Rate</th><th className="border border-slate-300 p-1 text-right">Amount</th></> : <><th className="border border-slate-300 p-1">Rate</th><th className="border border-slate-300 p-1 text-right">Amount</th></>}</tr></thead><tbody>{taxRows.map((tax) => <tr key={`${tax.hsn_code}-${tax.gst_rate}`}><td className="border border-slate-300 p-2">{tax.hsn_code}</td><td className="border border-slate-300 p-2 text-right">{formatFixed(tax.taxable_value)}</td>{group.gst_type === "CGST_SGST" ? <><td className="border border-slate-300 p-2">{formatFixed(tax.gst_rate / 2, 2)}%</td><td className="border border-slate-300 p-2 text-right">{formatFixed(tax.cgst_amount)}</td><td className="border border-slate-300 p-2">{formatFixed(tax.gst_rate / 2, 2)}%</td><td className="border border-slate-300 p-2 text-right">{formatFixed(tax.sgst_amount)}</td></> : <><td className="border border-slate-300 p-2">{formatFixed(tax.gst_rate, 2)}%</td><td className="border border-slate-300 p-2 text-right">{formatFixed(tax.igst_amount)}</td></>}<td className="border border-slate-300 p-2 text-right">{formatFixed(tax.cgst_amount + tax.sgst_amount + tax.igst_amount)}</td></tr>)}</tbody></table>
          </div>
        </div>

        <fieldset disabled={readOnly} className="contents">
        <div className="grid gap-2 border border-slate-200 p-3">
          <div className="text-xs font-semibold uppercase tracking-[0.06em] text-slate-500">Tally / e-Way Bill</div>
          <div className="grid gap-3 md:grid-cols-2">
            <ErpDenseFormRow label="Tally Invoice Number" required>
              {/* 2026-09-09 fix -- same field shape reopens for every group with no
                  name/autocomplete of its own; a per-group name stops Chrome from
                  offering (and effectively carrying over) another group's just-typed
                  value here, same fix as the Page 2 grid's own copies of this field. */}
              <input name={`pgi-drawer-tally-number-${group.group_key}`} autoComplete="off" value={input.tally_invoice_number} onChange={(e) => onChange({ tally_invoice_number: e.target.value })} className="h-9 w-full border border-slate-300 bg-[#fffef7] px-3 text-sm text-slate-900 outline-none focus:border-sky-500" />
            </ErpDenseFormRow>
            <ErpDenseFormRow label="Tally Invoice Date" required>
              <input name={`pgi-drawer-tally-date-${group.group_key}`} autoComplete="off" type="date" min={MANUAL_DATE_BOUNDS.min} max={MANUAL_DATE_BOUNDS.max} value={input.tally_invoice_date} onChange={(e) => onChange({ tally_invoice_date: e.target.value })} className="h-9 w-full border border-slate-300 bg-[#fffef7] px-3 text-sm text-slate-900 outline-none focus:border-sky-500" />
            </ErpDenseFormRow>
            {group.ibn_required ? (
              <ErpDenseFormRow label="Inbound Number (IBN)" required>
                <input name={`pgi-drawer-ibn-${group.group_key}`} autoComplete="off" value={input.inbound_number} onChange={(e) => onChange({ inbound_number: e.target.value })} className="h-9 w-full border border-slate-300 bg-[#fffef7] px-3 text-sm text-slate-900 outline-none focus:border-sky-500" />
              </ErpDenseFormRow>
            ) : null}
            <div className="grid gap-1 text-xs font-semibold text-slate-700">
              <span>e-Way Bill?</span>
              <div className="flex gap-2">
                <button type="button" onClick={() => onChange({ e_way_bill_applicable: true })} className={`flex-1 px-3 py-2 text-xs font-semibold ${input.e_way_bill_applicable ? "border border-emerald-700 bg-emerald-100 text-emerald-900" : "border border-slate-300 bg-white text-slate-700"}`}>Yes</button>
                <button type="button" onClick={() => onChange({ e_way_bill_applicable: false, e_way_bill_number: "" })} className={`flex-1 px-3 py-2 text-xs font-semibold ${!input.e_way_bill_applicable ? "border border-slate-700 bg-slate-200 text-slate-950" : "border border-slate-300 bg-white text-slate-700"}`}>No</button>
              </div>
            </div>
            {input.e_way_bill_applicable ? (
              <ErpDenseFormRow label="e-Way Bill Number">
                <input value={input.e_way_bill_number} onChange={(e) => onChange({ e_way_bill_number: e.target.value })} className="h-9 w-full border border-slate-300 bg-[#fffef7] px-3 text-sm text-slate-900 outline-none focus:border-sky-500" />
              </ErpDenseFormRow>
            ) : null}
          </div>
        </div>

        {group.source_type === "STO" ? <StoItemTaxResolution group={group} input={input} onChange={onChange} /> : null}
        {group.source_type === "STO" ? <StoFreightResolution group={group} input={input} onFreightChange={onFreightChange} /> : null}

        {group.source_type !== "STO" && freightEligible ? (
          <div className="grid gap-2 border border-slate-200 p-3">
            <div className="text-xs font-semibold uppercase tracking-[0.06em] text-slate-500">Freight</div>
            <div className="grid gap-1 text-xs font-semibold text-slate-700">
              <span>To Pay? (Customer pays the freight)</span>
              <div className="flex gap-2">
                <button type="button" onClick={() => onFreightChange({ to_pay: true, included: false, amount: "", rate: "", gst_included: false, gst_rate: "" })} className={`flex-1 px-3 py-2 text-xs font-semibold ${input.freight.to_pay ? "border border-emerald-700 bg-emerald-100 text-emerald-900" : "border border-slate-300 bg-white text-slate-700"}`}>Yes</button>
                <button type="button" onClick={() => onFreightChange({ to_pay: false })} className={`flex-1 px-3 py-2 text-xs font-semibold ${!input.freight.to_pay ? "border border-slate-700 bg-slate-200 text-slate-950" : "border border-slate-300 bg-white text-slate-700"}`}>No</button>
              </div>
            </div>
            {!input.freight.to_pay ? (
              <>
                <div className="text-xs font-semibold uppercase tracking-[0.06em] text-slate-500">Add Freight to Invoice?</div>
            <div className="flex gap-2">
              <button type="button" onClick={() => onFreightChange({ included: true })} className={`flex-1 px-3 py-2 text-xs font-semibold ${input.freight.included ? "border border-emerald-700 bg-emerald-100 text-emerald-900" : "border border-slate-300 bg-white text-slate-700"}`}>Yes</button>
              <button type="button" onClick={() => onFreightChange({ included: false })} className={`flex-1 px-3 py-2 text-xs font-semibold ${!input.freight.included ? "border border-slate-700 bg-slate-200 text-slate-950" : "border border-slate-300 bg-white text-slate-700"}`}>No</button>
            </div>
            {input.freight.included ? (
              <div className="grid gap-3 md:grid-cols-2">
                <div className="grid gap-1 text-xs font-semibold text-slate-700">
                  <span>Mode</span>
                  <div className="flex gap-2">
                    <button type="button" onClick={() => onFreightChange({ mode: "AD_HOC" })} className={`flex-1 px-3 py-2 text-xs font-semibold ${input.freight.mode === "AD_HOC" ? "border border-sky-700 bg-sky-100 text-sky-950" : "border border-slate-300 bg-white text-slate-700"}`}>Ad Hoc</button>
                    <button type="button" onClick={() => onFreightChange({ mode: "RATE" })} className={`flex-1 px-3 py-2 text-xs font-semibold ${input.freight.mode === "RATE" ? "border border-sky-700 bg-sky-100 text-sky-950" : "border border-slate-300 bg-white text-slate-700"}`}>Rate</button>
                  </div>
                </div>
                {input.freight.mode === "RATE" ? (
                  <ErpDenseFormRow label={`Rate (x Net Weight ${formatFixed(group.net_weight, 3)})`}>
                    <input type="number" step="0.0001" value={input.freight.rate} onChange={(e) => onFreightChange({ rate: e.target.value })} className="h-9 w-full border border-slate-300 bg-[#fffef7] px-3 text-sm text-slate-900 outline-none focus:border-sky-500" />
                  </ErpDenseFormRow>
                ) : (
                  <ErpDenseFormRow label="Amount">
                    <input type="number" step="0.01" value={input.freight.amount} onChange={(e) => onFreightChange({ amount: e.target.value })} className="h-9 w-full border border-slate-300 bg-[#fffef7] px-3 text-sm text-slate-900 outline-none focus:border-sky-500" />
                  </ErpDenseFormRow>
                )}
                <div className="grid gap-1 text-xs font-semibold text-slate-700">
                  <span>GST on Freight?</span>
                  <div className="flex gap-2">
                    <button type="button" onClick={() => onFreightChange({ gst_included: true })} className={`flex-1 px-3 py-2 text-xs font-semibold ${input.freight.gst_included ? "border border-emerald-700 bg-emerald-100 text-emerald-900" : "border border-slate-300 bg-white text-slate-700"}`}>Yes</button>
                    <button type="button" onClick={() => onFreightChange({ gst_included: false })} className={`flex-1 px-3 py-2 text-xs font-semibold ${!input.freight.gst_included ? "border border-slate-700 bg-slate-200 text-slate-950" : "border border-slate-300 bg-white text-slate-700"}`}>No</button>
                  </div>
                </div>
                {input.freight.gst_included ? (
                  <>
                    <ErpDenseFormRow label="GST Treatment">
                      <select value={input.freight.gst_treatment} onChange={(e) => onFreightChange({ gst_treatment: e.target.value })} className="h-9 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900 outline-none focus:border-sky-500">
                        <option value="EXCLUSIVE">Exclusive</option>
                        <option value="INCLUSIVE">Inclusive</option>
                      </select>
                    </ErpDenseFormRow>
                    <ErpDenseFormRow label="GST Rate %">
                      <input type="number" step="0.01" value={input.freight.gst_rate} onChange={(e) => onFreightChange({ gst_rate: e.target.value })} className="h-9 w-full border border-slate-300 bg-[#fffef7] px-3 text-sm text-slate-900 outline-none focus:border-sky-500" />
                    </ErpDenseFormRow>
                  </>
                ) : null}
              </div>
            ) : null}
              </>
            ) : null}
          </div>
        ) : null}

        <div className="grid gap-2 border border-slate-200 p-3">
          <div className="flex items-center justify-between">
            <div className="text-xs font-semibold uppercase tracking-[0.06em] text-slate-500">Additional Cost</div>
            <button type="button" onClick={onAddAdditionalCost} className="border border-sky-700 bg-sky-100 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-sky-950">+ Add Line</button>
          </div>
          {(input.additional_costs || []).map((line) => (
            <div key={line.__key} className="grid grid-cols-[1fr_100px_70px_90px_70px_36px] items-center gap-2 border border-slate-200 bg-white px-2 py-1.5">
              <ErpComboboxField value={line.category_id} onChange={(v) => onUpdateAdditionalCost(line.__key, { category_id: v })} options={categoryOptions} blankLabel="Select category" />
              <input type="number" step="0.01" placeholder="Amount" value={line.amount} onChange={(e) => onUpdateAdditionalCost(line.__key, { amount: e.target.value })} className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-xs text-slate-900 outline-none focus:border-sky-500" />
              <button type="button" onClick={() => onUpdateAdditionalCost(line.__key, { gst_included: !line.gst_included })} className={`h-8 text-[11px] font-semibold ${line.gst_included ? "border border-emerald-700 bg-emerald-100 text-emerald-900" : "border border-slate-300 bg-white text-slate-700"}`}>GST {line.gst_included ? "Y" : "N"}</button>
              {line.gst_included ? (
                <>
                  <select value={line.gst_treatment} onChange={(e) => onUpdateAdditionalCost(line.__key, { gst_treatment: e.target.value })} className="h-8 w-full border border-slate-300 bg-white px-1 text-[11px] text-slate-900 outline-none">
                    <option value="EXCLUSIVE">Exclusive</option>
                    <option value="INCLUSIVE">Inclusive</option>
                  </select>
                  <input type="number" step="0.01" placeholder="%" value={line.gst_rate} onChange={(e) => onUpdateAdditionalCost(line.__key, { gst_rate: e.target.value })} className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-xs text-slate-900 outline-none" />
                </>
              ) : <div className="col-span-2" />}
              <button type="button" onClick={() => onRemoveAdditionalCost(line.__key)} className="h-8 border border-rose-300 bg-white text-[11px] font-semibold text-rose-700">✕</button>
            </div>
          ))}
          <div className="flex items-center gap-2 pt-1">
            <input value={newCategoryName} onChange={(e) => setNewCategoryName(e.target.value)} placeholder="+ New category name" className="h-8 flex-1 border border-slate-300 bg-[#fffef7] px-2 text-xs text-slate-900 outline-none focus:border-sky-500" />
            <button type="button" disabled={!newCategoryName.trim() || creatingCategory} onClick={() => void handleCreateCategory()} className="h-8 border border-sky-700 bg-sky-100 px-3 text-[11px] font-semibold text-sky-950 disabled:opacity-50">Add</button>
          </div>
        </div>

        <div className="grid gap-1 text-sm text-slate-800 md:w-[28rem] md:justify-self-end">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-8"><span className="min-w-0 text-slate-500">Taxable Value</span><span className="font-mono">{formatFixed(previewTaxableValue)}</span></div>
          {group.gst_type === "CGST_SGST" ? (
            <>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-8"><span className="min-w-0 text-slate-500">CGST (item-wise rate)</span><span className="font-mono">{formatFixed(previewCgstAmount)}</span></div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-8"><span className="min-w-0 text-slate-500">SGST (item-wise rate)</span><span className="font-mono">{formatFixed(previewSgstAmount)}</span></div>
            </>
          ) : <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-8"><span className="min-w-0 text-slate-500">IGST (item-wise rate)</span><span className="font-mono">{formatFixed(previewIgstAmount)}</span></div>}
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-8"><span className="min-w-0 text-slate-500">Freight</span><span className="font-mono">{input.freight.to_pay ? "TO PAY (Customer)" : formatFixed(totals.freightContribution)}</span></div>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-8"><span className="min-w-0 text-slate-500">Other Invoice Adjustment</span><span className="font-mono">{formatFixed(totals.additionalTotal)}</span></div>
          <label className="grid grid-cols-[minmax(0,1fr)_9rem] items-center gap-x-8"><span className="min-w-0 text-slate-500">Round Off</span><input type="number" step="0.01" value={input.round_off_amount} onChange={(event) => onChange({ round_off_amount: event.target.value })} placeholder="0.00" className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-right font-mono text-xs text-slate-900 outline-none focus:border-sky-500" /></label>
          <div className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-8 border-t border-slate-300 pt-1 text-base font-bold"><span>Invoice Total</span><span className="font-mono">{formatFixed(displayedTotal)}</span></div>
        </div>
        </fieldset>

        {!readOnly && validationError ? <div className="text-xs font-semibold text-rose-700">{validationError}</div> : null}
        <div className="text-center text-xs text-slate-500">{readOnly ? "Posted invoice. Values are locked; PGI and invoice creation cannot run again." : "Validation only. PGI and invoice are created only by “Post Goods &amp; Create Invoice” after every group is ready."}</div>
        <div className="flex gap-2">
          <button type="button" onClick={onClose} className="flex-1 border border-slate-300 bg-white px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] text-slate-700">Close</button>
          {!readOnly ? <button type="button" onClick={handleSaveNext} className="flex-1 border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] text-white">
            {group.cancelled_invoice ? "Recreate & Post" : hasNext ? "Validate & Next Group →" : "Validate & Close"} <span className="ml-1 text-[10px] text-slate-300">ALT+V</span>
          </button> : null}
        </div>
      </div>
    </DrawerBase>
  );
}

export default function PgiInvoiceGroupsCreatePage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { runtimeContext } = useMenu();
  const contextDcId = getActiveScreenContext()?.dcId || "";
  // The queue resolves the DO. A direct/bookmarked open retains the picker,
  // but both paths enter the invoice-group working screen immediately.
  const [dcId, setDcId] = useState(contextDcId);
  const [page, setPage] = useState(contextDcId ? 2 : 0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [groupInputs, setGroupInputs] = useState({});
  const [activeGroupKey, setActiveGroupKey] = useState(null);
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState([]);
  const [doPickerCompanyId, setDoPickerCompanyId] = useState("");
  const [doPickerSearch, setDoPickerSearch] = useState("");

  const doQuery = useQuery({
    queryKey: ["procurement", "pgi-groups-do", dcId],
    queryFn: () => getDeliveryOrderUnified(dcId),
    enabled: Boolean(dcId),
  });
  const groupsQuery = useQuery({
    queryKey: ["procurement", "pgi-groups-preview", dcId],
    queryFn: () => previewInvoiceGroups(dcId),
    enabled: Boolean(dcId),
  });
  const categoriesQuery = useQuery({
    queryKey: ["procurement", "additional-cost-categories"],
    queryFn: () => listAdditionalCostCategories(),
  });
  const categories = Array.isArray(categoriesQuery.data) ? categoriesQuery.data : [];
  const paymentTermQuery = usePaymentTermOptionsQuery({ is_active: true });
  const paymentTermMap = useMemo(
    () => new Map((paymentTermQuery.paymentTerms ?? []).map((entry) => [entry.id, entry.name || entry.code || ""])),
    [paymentTermQuery.paymentTerms]
  );

  const effectiveDoPickerCompanyId = doPickerCompanyId || resolveDefaultTransactionCompanyId(runtimeContext);
  const doPickerQuery = useQuery({
    queryKey: ["procurement", "pgi-groups-do-picker", effectiveDoPickerCompanyId],
    queryFn: () => listDeliveryOrders({ company_id: effectiveDoPickerCompanyId, status: "CREATED", limit: 200, offset: 0 }),
    enabled: page === 0 && Boolean(effectiveDoPickerCompanyId),
  });
  const doPickerRows = Array.isArray(doPickerQuery.data?.items) ? doPickerQuery.data.items : [];
  const filteredDoPickerRows = doPickerSearch.trim()
    ? doPickerRows.filter((row) => String(row.dc_number || "").toLowerCase().includes(doPickerSearch.trim().toLowerCase()))
    : doPickerRows;

  const dc = doQuery.data ?? null;
  const isDdDo = dc?.pgi_deferred === true;
  const groups = useMemo(
    () => (Array.isArray(groupsQuery.data?.groups) ? groupsQuery.data.groups : [])
      .map((group) => ({ ...group, is_dd_invoice_only: isDdDo })),
    [groupsQuery.data?.groups, isDdDo]
  );
  const isViewMode = groupsQuery.data?.view_only === true;

  useEffect(() => {
    // Wait for the DO too, so its pre-invoice Tally/IBN can seed the inputs.
    if (groups.length === 0 || !dc) return;
    setGroupInputs((current) => {
      const next = { ...current };
      for (const group of groups) {
        if (!next[group.group_key]) next[group.group_key] = defaultGroupInput(group, dc);
      }
      return next;
    });
  }, [groups, dc]);

  function updateGroupInput(groupKey, patch) {
    setGroupInputs((current) => ({ ...current, [groupKey]: { ...current[groupKey], ...patch } }));
  }
  function updateGroupFreight(groupKey, patch) {
    setGroupInputs((current) => ({ ...current, [groupKey]: { ...current[groupKey], freight: { ...current[groupKey].freight, ...patch } } }));
  }
  function addAdditionalCostLine(groupKey) {
    setGroupInputs((current) => ({
      ...current,
      [groupKey]: { ...current[groupKey], additional_costs: [...current[groupKey].additional_costs, { __key: makeKey(), category_id: "", amount: "", gst_included: false, gst_treatment: "EXCLUSIVE", gst_rate: "" }] },
    }));
  }
  function updateAdditionalCostLine(groupKey, lineKey, patch) {
    setGroupInputs((current) => ({
      ...current,
      [groupKey]: { ...current[groupKey], additional_costs: current[groupKey].additional_costs.map((line) => (line.__key === lineKey ? { ...line, ...patch } : line)) },
    }));
  }
  function removeAdditionalCostLine(groupKey, lineKey) {
    setGroupInputs((current) => ({
      ...current,
      [groupKey]: { ...current[groupKey], additional_costs: current[groupKey].additional_costs.filter((line) => line.__key !== lineKey) },
    }));
  }
  function handleCategoryCreated(created) {
    queryClient.setQueryData(["procurement", "additional-cost-categories"], (current) => (Array.isArray(current) ? [...current, created] : [created]));
  }

  async function handlePostAll(groupKeys = null) {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const payloadGroups = groups.filter((group) => !groupKeys || groupKeys.includes(group.group_key)).map((group) => {
        const input = groupInputs[group.group_key] || defaultGroupInput(group, dc);
        const freightEligible = Boolean(group.freight_term && EXCLUSIVE_FREIGHT_TERMS.has(group.freight_term));
        const isStoGroup = group.source_type === "STO";
        return {
          group_key: group.group_key,
          tally_invoice_number: input.tally_invoice_number,
          tally_invoice_date: input.tally_invoice_date,
          inbound_number: input.inbound_number || undefined,
          e_way_bill_applicable: input.e_way_bill_applicable,
          e_way_bill_number: input.e_way_bill_number || undefined,
          freight: isStoGroup ? {
            to_pay: input.freight.to_pay === true,
            included: input.freight.included === true,
            amount: input.freight.included ? Number(input.freight.amount) : undefined,
            gst_treatment: input.freight.tax_method === "TAX_SEPARATELY" ? input.freight.gst_treatment : undefined,
            gst_rate: input.freight.tax_method === "TAX_SEPARATELY" ? Number(input.freight.gst_rate) : undefined,
            tax_method: input.freight.tax_method || undefined,
          } : (freightEligible && input.freight.included) ? {
              to_pay: input.freight.to_pay === true,
              included: true,
              mode: input.freight.mode,
              amount: input.freight.mode === "AD_HOC" ? Number(input.freight.amount) : undefined,
              rate: input.freight.mode === "RATE" ? Number(input.freight.rate) : undefined,
              gst_included: input.freight.gst_included,
              gst_treatment: input.freight.gst_treatment,
              gst_rate: input.freight.gst_included ? Number(input.freight.gst_rate) : undefined,
            } : { to_pay: input.freight.to_pay === true, included: false },
          sto_tax_lines: isStoGroup ? (input.sto_tax_lines || []).map((line) => ({
            dc_line_id: line.dc_line_id,
            gst_treatment: line.gst_treatment,
            gst_rate: Number(line.gst_rate),
          })) : undefined,
          additional_costs: (input.additional_costs || []).map((ac) => ({
            category_id: ac.category_id,
            amount: Number(ac.amount),
            gst_included: ac.gst_included,
            gst_treatment: ac.gst_treatment,
            gst_rate: ac.gst_included ? Number(ac.gst_rate) : undefined,
          })),
          round_off_amount: input.round_off_amount === "" ? undefined : Number(input.round_off_amount),
          remarks: input.remarks || undefined,
        };
      });
      const isDdDeferred = dc?.pgi_deferred === true;
      const result = isDdDeferred
        ? await createDdInvoiceOnly(dcId, { groups: payloadGroups })
        : await postPgiInvoiceGroups(dcId, { groups: payloadGroups });
      const invoices = Array.isArray(result?.invoices) ? result.invoices : [];
      const ddCanPostPgiNow = isDdDeferred && Boolean(dc?.vehicle_number) && Boolean(dc?.dispatch_date);
      if (ddCanPostPgiNow) {
        await Promise.all(invoices.map((invoice) => postDdInvoicePgi(invoice.invoice_id)));
      }
      setNotice(isDdDeferred
        ? ddCanPostPgiNow
          ? `Posted ${invoices.length} DD invoice(s) and PGI.`
          : `Created ${invoices.length} DD invoice(s). PGI will post from Pending Truck & Dispatch Date once both fields are supplied.`
        : `Posted ${invoices.length} invoice(s).`);
      if (isViewMode) {
        setActiveGroupKey(null);
        await Promise.all([groupsQuery.refetch(), doQuery.refetch()]);
        return;
      }
      // A posted DO is intentionally no longer eligible for invoice-group
      // preview. Return to the queue instead of opening the legacy detail
      // screen under a possibly different company context.
      if (contextDcId) popScreen();
      navigate("/dashboard/procurement/sales-invoices", { replace: true });
    } catch (postError) {
      setError(postError instanceof Error ? postError.message : "PGI_INVOICE_GROUPS_POST_FAILED");
    } finally {
      setSaving(false);
    }
  }

  const activeGroup = groups.find((g) => g.group_key === activeGroupKey) || null;
  const allGroupsReady = groups.length > 0 && groups.every((g) => groupInputIsValid(g, groupInputs[g.group_key]));
  const activeGroupIndex = activeGroup ? groups.findIndex((g) => g.group_key === activeGroup.group_key) : -1;
  const nextGroup = activeGroupIndex >= 0 ? groups[activeGroupIndex + 1] : null;

  function handleSaveNextFromDrawer() {
    if (activeGroup?.cancelled_invoice) {
      void handlePostAll([activeGroup.group_key]);
      return;
    }
    setActiveGroupKey(nextGroup ? nextGroup.group_key : null);
  }

  async function handleCancelSelected() {
    const reason = await openActionPrompt({ eyebrow: "Invoice Groups", title: `Cancel ${selectedInvoiceIds.length} posted invoice group(s)?`, label: "Cancellation reason", required: true });
    if (!reason) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await cancelPgiInvoiceGroups(dcId, { invoice_ids: selectedInvoiceIds, reason });
      setSelectedInvoiceIds([]);
      setNotice("Selected invoice group(s) cancelled. Stock was reversed with P602; audit history is retained.");
      await Promise.all([groupsQuery.refetch(), doQuery.refetch()]);
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : "PGI_INVOICE_GROUPS_CANCEL_FAILED");
    } finally {
      setSaving(false);
    }
  }

  function toggleInvoiceSelection(invoiceId) {
    setSelectedInvoiceIds((current) => current.includes(invoiceId) ? current.filter((id) => id !== invoiceId) : [...current, invoiceId]);
  }

  function toggleSelectAllPosted() {
    const postedIds = groups.map((group) => group.posted_invoice?.id).filter(Boolean);
    setSelectedInvoiceIds((current) => current.length === postedIds.length ? [] : postedIds);
  }

  function openDo(id) {
    setDcId(id);
    setPage(2);
  }

  // §133.13 Page 1 — literal "DO Number দিলে" manual entry, for a direct/
  // bookmarked open with no screen-stack context (the normal path is via
  // SalesInvoiceListPage's row action, which skips straight past this).
  if (!dcId) {
    return (
      <ErpScreenScaffold
        eyebrow="Sales (SO02)"
        title="PGI &amp; Invoice — Select Delivery Order"
        actions={[{ key: "back", label: "Back to Queue", tone: "neutral", onClick: () => navigate("/dashboard/procurement/sales-invoices") }]}
      >
        <ErpSectionCard eyebrow="Page 1" title="Generate Invoice — pick a DO not yet PGI'd">
          <div className="grid gap-3">
            <div className="grid gap-3 md:grid-cols-[220px_minmax(0,1fr)]">
              <TransactionCompanySelector runtimeContext={runtimeContext} value={doPickerCompanyId} onChange={setDoPickerCompanyId} label="Company" />
              <QuickFilterInput label="DO Number" value={doPickerSearch} onChange={setDoPickerSearch} primaryFocus placeholder="Type DO number to filter" />
            </div>
            <ErpDenseGrid
              cellNavigate
              columnFilter
              columns={[
                { key: "dc_number", label: "DO Number", width: "140px" },
                { key: "source_display", label: "Source", width: "100px", render: (row) => (row.source_display === "SALES_ORDER" ? "Sales Order" : row.source_display === "STO" ? "STO" : "—") },
                { key: "source_document_number", label: "SO / STO Number", width: "140px", render: (row) => row.source_document_number || "—" },
                { key: "customer_display", label: "Customer / Counterparty", render: (row) => row.customer_display || "—" },
                { key: "dc_date", label: "DO Date", width: "110px" },
                { key: "actions", label: "", width: "90px", render: (row) => <button type="button" onClick={() => openDo(row.id)} className="border border-sky-700 bg-sky-100 px-2 py-1 text-[11px] font-semibold text-sky-950">Open</button> },
              ]}
              rows={filteredDoPickerRows}
              rowKey={(row) => row.id}
              onRowActivate={(row) => openDo(row.id)}
              emptyMessage={doPickerQuery.isLoading ? "Loading..." : "No DO pending PGI for this company."}
            />
          </div>
        </ErpSectionCard>
      </ErpScreenScaffold>
    );
  }

  return (
    <>
      <ErpScreenScaffold
        eyebrow="Sales (SO02)"
        title={`${isViewMode ? "Posted Invoice Groups" : "PGI & Invoice — Invoice Groups"} (${dc?.dc_number || "…"})`}
        actions={[
          {
            key: "back",
            label: "Back to Queue",
            tone: "neutral",
            onClick: () => {
              if (contextDcId) { popScreen(); return; }
              setDcId(""); setPage(0);
            },
          },
          ...(!isViewMode ? [{ key: "post", label: saving ? "Posting..." : dc?.pgi_deferred === true ? "Post DD Invoice Only" : "Post Goods & Create Invoice", tone: "primary", onClick: () => void handlePostAll(), disabled: saving || !allGroupsReady }] : []),
          ...(isViewMode ? [{ key: "cancel-selected", label: saving ? "Cancelling..." : `Cancel Selected (${selectedInvoiceIds.length})`, tone: "danger", onClick: () => void handleCancelSelected(), disabled: saving || selectedInvoiceIds.length === 0 }] : []),
        ]}
        notices={[
          ...(doQuery.error ? [{ key: "do-error", tone: "error", message: doQuery.error instanceof Error ? doQuery.error.message : "DO_FETCH_FAILED" }] : []),
          ...(groupsQuery.error ? [{ key: "groups-error", tone: "error", message: groupsQuery.error instanceof Error ? groupsQuery.error.message : "PGI_INVOICE_GROUPS_PREVIEW_FAILED" }] : []),
          ...(error ? [{ key: "post-error", tone: "error", message: error }] : []),
          ...(notice ? [{ key: "post-notice", tone: "success", message: notice }] : []),
        ]}
      >
        <div className="grid gap-4">
            <ErpSectionCard eyebrow="Page 2" title="Invoice groups — one row per resulting Invoice (§133.13 IBN grouping)">
              {groupsQuery.isLoading ? (
                <div className="px-2 py-6 text-sm text-slate-500">Computing invoice groups...</div>
              ) : (
                <ErpDenseGrid
                  cellNavigate
                  columnFilter
                  columns={[
                    ...(isViewMode ? [{ key: "select", label: <input type="checkbox" aria-label="Select all posted invoices" checked={groups.filter((group) => group.posted_invoice?.id).length > 0 && selectedInvoiceIds.length === groups.filter((group) => group.posted_invoice?.id).length} onChange={toggleSelectAllPosted} />, width: "52px", render: (row) => row.posted_invoice?.id ? <input type="checkbox" aria-label={`Select invoice ${row.posted_invoice.invoice_number || ""}`} checked={selectedInvoiceIds.includes(row.posted_invoice.id)} onChange={() => toggleInvoiceSelection(row.posted_invoice.id)} /> : null }] : []),
                    { key: "source_type", label: "Type", width: "80px", render: (row) => (row.source_type === "SALES_ORDER" ? "SO" : "STO") },
                    { key: "source_display_number", label: "SO/STO Number", width: "120px", render: (row) => row.source_display_number || "—" },
                    { key: "document_date", label: "Date", width: "95px" },
                    { key: "parent_company_display", label: "Parent Company", render: (row) => row.parent_company_display || "—" },
                    { key: "vdc_dc_display", label: "VDC / DC", render: (row) => row.vdc_dc_display || "—" },
                    { key: "dc_number", label: "DO Number", width: "110px", render: () => dc?.dc_number || "—" },
                    { key: "bill_to", label: "Billing Address", render: (row) => <AddressCell party={row.bill_to} /> },
                    { key: "ship_to", label: "Ship-To Address", render: (row) => <AddressCell party={row.ship_to} /> },
                    { key: "fo_number", label: "FO", width: "110px", render: (row) => row.fo_number || "—" },
                    ...(isViewMode ? [{ key: "invoice_status", label: "Invoice Status", width: "120px", render: (row) => row.posted_invoice ? `POSTED (${row.posted_invoice.invoice_number})` : row.cancelled_invoice ? `CANCELLED (${row.cancelled_invoice.invoice_number})` : "—" }] : []),
                    { key: "inbound_number", label: "Inbound Number", width: "120px", render: (row) => {
                      const input = groupInputs[row.group_key];
                      return <input
                        // 2026-09-09 fix -- these grid cells have no name/autocomplete of their
                        // own, and every row's Inbound/Tally box is structurally identical, so
                        // Chrome's own form-field-similarity autofill was offering (and, once
                        // accepted/observed, effectively mirroring) one row's just-typed value
                        // into another row's box. A per-row unique name + autoComplete="off"
                        // stops the browser from treating these as "the same repeated field".
                        name={`pgi-ibn-${row.group_key}`}
                        autoComplete="off"
                        value={row.ibn_required ? (input?.inbound_number || "") : ""}
                        disabled={(isViewMode && !row.cancelled_invoice) || !row.ibn_required}
                        onChange={(event) => updateGroupInput(row.group_key, { inbound_number: event.target.value })}
                        placeholder={row.ibn_required ? "Required" : "Not applicable"}
                        className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-xs outline-none focus:border-sky-500 disabled:cursor-not-allowed disabled:bg-slate-100"
                      />;
                    } },
                    { key: "tally_invoice_number", label: "Tally Invoice Number", width: "140px", render: (row) => {
                      const input = groupInputs[row.group_key];
                      return <input name={`pgi-tally-number-${row.group_key}`} autoComplete="off" disabled={isViewMode && !row.cancelled_invoice} value={input?.tally_invoice_number || ""} onChange={(event) => updateGroupInput(row.group_key, { tally_invoice_number: event.target.value })} placeholder="Required" className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-xs outline-none focus:border-sky-500 disabled:bg-slate-100" />;
                    } },
                    { key: "tally_invoice_date", label: "Tally Invoice Date", width: "120px", render: (row) => {
                      const input = groupInputs[row.group_key];
                      return <input name={`pgi-tally-date-${row.group_key}`} autoComplete="off" disabled={isViewMode && !row.cancelled_invoice} type="date" min={MANUAL_DATE_BOUNDS.min} max={MANUAL_DATE_BOUNDS.max} value={input?.tally_invoice_date || ""} onChange={(event) => updateGroupInput(row.group_key, { tally_invoice_date: event.target.value })} className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-xs outline-none focus:border-sky-500 disabled:bg-slate-100" />;
                    } },
                    { key: "total", label: "Invoice Total", width: "120px", align: "right", render: (row) => {
                      const input = groupInputs[row.group_key] || defaultGroupInput(row, dc);
                      return formatFixed(isViewMode && row.posted_invoice?.total_invoice_value != null ? row.posted_invoice.total_invoice_value : computeGroupPreviewTotal(row, input).total);
                    } },
                    { key: "actions", label: "", width: "90px", render: (row) => (
                      <button type="button" onClick={() => setActiveGroupKey(row.group_key)} className="border border-sky-700 bg-sky-100 px-2 py-1 text-[11px] font-semibold text-sky-950">{isViewMode && row.cancelled_invoice ? "Recreate" : isViewMode ? "View" : "Open"}</button>
                    ) },
                  ]}
                  rows={groups}
                  rowKey={(row) => row.group_key}
                  onRowActivate={(row) => setActiveGroupKey(row.group_key)}
                  emptyMessage="No invoice groups -- this DO may have no lines."
                />
              )}
              {!isViewMode && !allGroupsReady && groups.length > 0 ? (
                <div className="mt-2 text-xs text-amber-700">Open every row and fill in Tally Invoice Number/Date (and Inbound Number where required) before posting.</div>
              ) : null}
            </ErpSectionCard>
        </div>
      </ErpScreenScaffold>

      {activeGroup ? (
        <InvoiceGroupDrawer
          group={activeGroup}
          input={groupInputs[activeGroup.group_key] || defaultGroupInput(activeGroup, dc)}
          dc={dc}
          paymentTermLabel={activeGroup.payment_term_id ? (paymentTermMap.get(activeGroup.payment_term_id) || "As per Sales Order") : null}
          onChange={(patch) => updateGroupInput(activeGroup.group_key, patch)}
          onFreightChange={(patch) => updateGroupFreight(activeGroup.group_key, patch)}
          onAddAdditionalCost={() => addAdditionalCostLine(activeGroup.group_key)}
          onUpdateAdditionalCost={(lineKey, patch) => updateAdditionalCostLine(activeGroup.group_key, lineKey, patch)}
          onRemoveAdditionalCost={(lineKey) => removeAdditionalCostLine(activeGroup.group_key, lineKey)}
          categories={categories}
          onCategoryCreated={handleCategoryCreated}
          onClose={() => setActiveGroupKey(null)}
          onSaveNext={handleSaveNextFromDrawer}
          hasNext={Boolean(nextGroup)}
          readOnly={isViewMode && !activeGroup.cancelled_invoice}
        />
      ) : null}
    </>
  );
}
