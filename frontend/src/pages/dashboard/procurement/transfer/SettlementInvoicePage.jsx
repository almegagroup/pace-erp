/*
 * File-Path: frontend/src/pages/dashboard/procurement/transfer/SettlementInvoicePage.jsx
 * Domain: PROCUREMENT / PO12 (Plant Transfer Order)
 * Purpose: Settlement (CRCP Leg 2 Invoice) — Pending (create) + Settled
 *          (view/reverse) tabs. Design: docs/PROCUREMENT-DESIGN-DOC.md
 *          "Settlement (Leg 2 Invoice)" section, locked 2026-10-04.
 * Authority: Frontend
 */

import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import ErpDenseGrid from "../../../../components/data/ErpDenseGrid.jsx";
import TransactionCompanySelector from "../../../../components/inputs/TransactionCompanySelector.jsx";
import { resolveDefaultTransactionCompanyId } from "../../../../components/inputs/transactionCompanyRuntime.js";
import ErpMasterListTemplate from "../../../../components/templates/ErpMasterListTemplate.jsx";
import { useMenu } from "../../../../context/useMenu.js";
import { useErpVisibleColumns } from "../../../../hooks/useErpVisibleColumns.js";
import ErpColumnVisibilityDrawer from "../../../../components/ErpColumnVisibilityDrawer.jsx";
import { usePaymentTermOptionsQuery } from "../../../../hooks/queries/useProcurementMasterQueries.js";
import { useCostCentersQuery } from "../../../../hooks/queries/useOmMasterQueries.js";
import {
  listSettlementPending,
  listSettlementInvoices,
  createSettlementInvoice,
  getSettlementByTallyInvoice,
  reverseSettlementInvoice,
} from "../procurementApi.js";
// The pending list uses PO12 Tab 1's own full column set (same file the Discrepancy List and Bulk Component Map use).
import { COLUMNS as PO12_COLUMNS } from "./crcpDiscrepancyColumns.jsx";

const PENDING_COLUMN_KEYS = PO12_COLUMNS.map((column) => column.key);

// Same codes as POCreatePage.jsx/SOCreatePage.jsx -- no new options invented.
const FREIGHT_TERM_OPTIONS = [
  { value: "FOR", label: "FOR" },
  { value: "FREIGHT_SEPARATE", label: "Freight Separate" },
  { value: "FREIGHT_AT_ACTUALS", label: "Freight at Actuals" },
  { value: "EX_TRANSPORTER_GODOWN", label: "Ex Transporter Godown" },
];
const GST_TREATMENT_OPTIONS = [
  { value: "INCLUSIVE", label: "GST Inclusive" },
  { value: "EXCLUSIVE", label: "GST Exclusive" },
];
const GST_TYPE_LABELS = { CGST_SGST: "CGST + SGST", IGST: "IGST" };

function formatQty(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(3) : "0.000";
}

const INPUT_CLASS = "h-[26px] border border-slate-300 px-2 text-[11px]";

const formatDate = (value) => (value ? String(value).slice(0, 10).split("-").reverse().join("-") : "—");

const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const formatAmount = (value) => (Number.isFinite(Number(value)) ? Number(value).toFixed(2) : "0.00");

// Preview of the same maths create_settlement_invoice() applies.
function taxOf(gross, gstRate, inclusive) {
  const amount = round2(gross);
  const rate = Number(gstRate) || 0;
  const taxable = inclusive ? round2(amount / (1 + rate / 100)) : amount;
  return { taxable, gst: inclusive ? round2(amount - taxable) : round2((amount * rate) / 100) };
}

function resolveInitialTab(rawValue) {
  return rawValue === "settled" ? "settled" : "pending";
}

function initialHeader() {
  return {
    tally_invoice_number: "",
    tally_invoice_date: "",
    posting_date: "",
    currency_code: "INR",
    freight_term: "",
    payment_term_id: "",
    gst_treatment: "EXCLUSIVE",
    has_freight: false,
    freight_amount: "",
    freight_has_gst: false,
    freight_gst_rate: "",
    freight_gst_treatment: "EXCLUSIVE",
    round_off: "",
    sending_cost_center_id: "",
    receiving_cost_center_id: "",
    has_rebate: false,
    rebate_rate: "",
    rebate_rate_uom_basis: "",
    rebate_remarks: "",
    remarks: "",
  };
}

export default function SettlementInvoicePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = resolveInitialTab(searchParams.get("tab"));
  const { runtimeContext } = useMenu();
  const queryClient = useQueryClient();

  const [companyId, setCompanyId] = useState("");
  const effectiveCompanyId = companyId || resolveDefaultTransactionCompanyId(runtimeContext);

  // Pending tab is two pages: the Tally invoice's details, then the full-page GRN table.
  const [step, setStep] = useState("details");
  const [checkedGrnIds, setCheckedGrnIds] = useState(() => new Set());
  const [header, setHeader] = useState(initialHeader);
  // Materials picked for this invoice; only their rows can be ticked.
  const [materialIds, setMaterialIds] = useState(() => new Set());
  const [lineInputs, setLineInputs] = useState({});
  const [shownIds, setShownIds] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Column picker for the pending GRN list (all PO12 Tab 1 columns shown by default; the choice is remembered per browser).
  const [showColumns, setShowColumns] = useState(false);
  const { visibleColumns: pickedPo12Columns, drawerProps } = useErpVisibleColumns({
    storageKey: "po12-settlement-pending-columns",
    columnDefs: PO12_COLUMNS,
    defaultColumnKeys: PENDING_COLUMN_KEYS,
  });

  const [lookupNumber, setLookupNumber] = useState("");
  const [lookupDate, setLookupDate] = useState("");
  // What is open below the list: { settlement_invoice_id } from a list row, or the typed Tally number + date.
  const [opened, setOpened] = useState(null);
  const [reversing, setReversing] = useState(false);

  function switchTab(tab) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set("tab", tab);
      return next;
    });
  }

  const pendingQuery = useQuery({
    queryKey: ["po12-settlement-pending", effectiveCompanyId],
    queryFn: () => listSettlementPending({ company_id: effectiveCompanyId }),
    enabled: Boolean(effectiveCompanyId) && activeTab === "pending",
  });
  const pendingRows = useMemo(() => (Array.isArray(pendingQuery.data?.items) ? pendingQuery.data.items : []), [pendingQuery.data]);

  const paymentTermQuery = usePaymentTermOptionsQuery({ is_active: true });
  const sendingCostCenterQuery = useCostCentersQuery(
    { company_id: effectiveCompanyId, active: true },
    { enabled: Boolean(effectiveCompanyId) },
  );

  // The Settlement Invoice is raised in the receipts' OWN UoM (e.g. MT): the database matches
  // Invoice Quantity to sum(received_qty) per material. The grid's "GRN Qty" column is the BASE
  // UoM (e.g. KG), so grn_qty_txn / txn_uom_code are used here.
  const checkedRows = useMemo(
    () => pendingRows.filter((row) => checkedGrnIds.has(row.grn_id)),
    [pendingRows, checkedGrnIds],
  );
  const materialOptions = useMemo(
    () => [...new Map(pendingRows.map((row) => [row.material_id, row.material_name ?? "—"])).entries()]
      .sort((a, b) => a[1].localeCompare(b[1])),
    [pendingRows],
  );
  const inclusive = header.gst_treatment === "INCLUSIVE";
  const lines = materialOptions
    .filter(([id]) => materialIds.has(id))
    .map(([id, name]) => {
      const rows = checkedRows.filter((row) => row.material_id === id);
      const uoms = [...new Set(rows.map((row) => String(row.txn_uom_code ?? row.base_uom_code ?? "").trim()))];
      const quantity = rows.reduce((sum, row) => sum + Number(row.grn_qty_txn ?? row.grn_qty ?? 0), 0);
      const input = lineInputs[id] ?? {};
      const invoiceQty = Number(input.invoice_quantity);
      const rate = Number(input.rate_per_uom);
      const matches = rows.length > 0 && uoms.length === 1 && Math.round(quantity * 1e6) === Math.round(invoiceQty * 1e6);
      return { id, name, rows, uoms, quantity, input, matches, rate, ...taxOf((invoiceQty || 0) * (rate || 0), input.gst_rate, inclusive) };
    });
  const freight = header.has_freight
    ? taxOf(Number(header.freight_amount) || 0, header.freight_has_gst ? header.freight_gst_rate : 0, header.freight_has_gst && header.freight_gst_treatment === "INCLUSIVE")
    : { taxable: 0, gst: 0 };
  const taxableTotal = lines.reduce((sum, line) => sum + line.taxable, 0);
  const gstTotal = lines.reduce((sum, line) => sum + line.gst, 0) + freight.gst;
  const invoiceTotal = round2(taxableTotal + gstTotal + freight.taxable + (Number(header.round_off) || 0));
  const hiddenCount = useMemo(() => {
    const shown = new Set(shownIds.split(","));
    return checkedRows.filter((row) => !shown.has(row.grn_id)).length;
  }, [checkedRows, shownIds]);

  // Receiver and GST type come from the checked rows (all rows must share one receiver).
  const receiverIds = [...new Set(checkedRows.map((row) => row.actual_receiver_company_id))];
  const receiverId = receiverIds.length === 1 ? receiverIds[0] : "";
  const gstType = receiverId ? checkedRows[0].gst_type : "";
  const receivingCostCenterQuery = useCostCentersQuery(
    { company_id: receiverId, active: true },
    { enabled: Boolean(receiverId) },
  );
  const receivingCostCenters = receiverId ? (receivingCostCenterQuery.data?.data ?? []) : [];
  const receivingCostCenterId = receivingCostCenters.some((cc) => cc.id === header.receiving_cost_center_id)
    ? header.receiving_cost_center_id
    : "";
  const tallyNumber = header.tally_invoice_number.trim().toLowerCase();
  const tallyUsed = (pendingQuery.data?.used_tally_invoices ?? []).some(
    (used) => String(used.tally_invoice_number).trim().toLowerCase() === tallyNumber
      && used.tally_invoice_date === header.tally_invoice_date,
  );
  // Same window the server enforces (see po12_math.ts).
  const today = pendingQuery.data?.today ?? "";
  const earliestDate = pendingQuery.data?.earliest_tally_date ?? "";
  const tallyDate = header.tally_invoice_date;
  let dateWarning = "";
  if (tallyDate && today && tallyDate > today) dateWarning = "Date is after today";
  else if (tallyDate && earliestDate && tallyDate < earliestDate) dateWarning = `Month closed. From ${earliestDate.split("-").reverse().join("-")}`;
  const canContinue = Boolean(header.tally_invoice_number.trim() && header.tally_invoice_date) && !dateWarning && !tallyUsed;
  const onTablePage = activeTab === "pending" && step === "table";
  const canCreate = lines.length > 0
    && !dateWarning
    && Boolean(receiverId)
    && lines.every((line) => line.matches && line.rate > 0)
    && (!header.has_freight || Number(header.freight_amount) > 0)
    && !tallyUsed
    && header.tally_invoice_number.trim()
    && header.tally_invoice_date;

  function toggleMaterial(materialId) {
    setMaterialIds((current) => {
      const next = new Set(current);
      if (next.has(materialId)) next.delete(materialId);
      else next.add(materialId);
      return next;
    });
    // Removing a material also removes its ticks.
    if (materialIds.has(materialId)) {
      const gone = new Set(pendingRows.filter((row) => row.material_id === materialId).map((row) => row.grn_id));
      setCheckedGrnIds((current) => new Set([...current].filter((id) => !gone.has(id))));
    }
  }

  function setLine(materialId, key, value) {
    setLineInputs((current) => ({ ...current, [materialId]: { ...current[materialId], [key]: value } }));
  }

  function clearSelection() {
    setCheckedGrnIds(new Set());
    setMaterialIds(new Set());
    setLineInputs({});
  }

  function toggleRow(grnId) {
    setCheckedGrnIds((current) => {
      const next = new Set(current);
      if (next.has(grnId)) next.delete(grnId);
      else next.add(grnId);
      return next;
    });
  }

  // Select all acts only on the rows the column filters are showing. With materials already picked it
  // ticks their rows only; with none picked it ticks every shown row and picks their materials.
  const shownIdSet = new Set(shownIds.split(","));
  const selectableRows = pendingRows.filter((row) => shownIdSet.has(row.grn_id) && (materialIds.size === 0 || materialIds.has(row.material_id)));
  const allShownChecked = selectableRows.length > 0 && selectableRows.every((row) => checkedGrnIds.has(row.grn_id));

  function toggleAllShown() {
    const ids = selectableRows.map((row) => row.grn_id);
    if (allShownChecked) {
      setCheckedGrnIds((current) => new Set([...current].filter((id) => !shownIdSet.has(id))));
      return;
    }
    setMaterialIds((current) => new Set([...current, ...selectableRows.map((row) => row.material_id)]));
    setCheckedGrnIds((current) => new Set([...current, ...ids]));
  }

  async function handleCreate() {
    if (!canCreate) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await createSettlementInvoice({
        grn_ids: [...checkedGrnIds],
        tally_invoice_number: header.tally_invoice_number,
        tally_invoice_date: header.tally_invoice_date,
        posting_date: header.posting_date || header.tally_invoice_date,
        lines: lines.map((line) => ({
          material_id: line.id,
          invoice_quantity: line.input.invoice_quantity,
          rate_per_uom: line.input.rate_per_uom,
          gst_rate: line.input.gst_rate ?? "",
        })),
        freight_amount: header.has_freight ? header.freight_amount : "",
        freight_gst_rate: header.has_freight && header.freight_has_gst ? header.freight_gst_rate || "0" : "",
        freight_gst_treatment: header.has_freight && header.freight_has_gst ? header.freight_gst_treatment : "",
        round_off: header.round_off,
        currency_code: header.currency_code,
        freight_term: header.freight_term || null,
        payment_term_id: header.payment_term_id || null,
        gst_treatment: header.gst_treatment,
        sending_cost_center_id: header.sending_cost_center_id || null,
        receiving_cost_center_id: receivingCostCenterId || null,
        has_rebate: header.has_rebate,
        rebate_rate: header.rebate_rate === "" ? null : Number(header.rebate_rate),
        rebate_rate_uom_basis: header.rebate_rate_uom_basis || null,
        rebate_remarks: header.rebate_remarks || null,
        remarks: header.remarks || null,
      });
      setNotice(`Settlement Invoice created — Tally Invoice ${result.tally_invoice_number}.`);
      clearSelection();
      setHeader(initialHeader());
      setStep("details");
      await queryClient.invalidateQueries({ queryKey: ["po12-settlement-list"] });
      await queryClient.invalidateQueries({ queryKey: ["po12-settlement-pending", effectiveCompanyId] });
      await queryClient.invalidateQueries({ queryKey: ["po12-crcp-discrepancy", effectiveCompanyId] });
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "Unable to create Settlement Invoice.");
    } finally {
      setSaving(false);
    }
  }

  const settledListQuery = useQuery({
    queryKey: ["po12-settlement-list", effectiveCompanyId],
    queryFn: () => listSettlementInvoices({ company_id: effectiveCompanyId }),
    enabled: Boolean(effectiveCompanyId) && activeTab === "settled",
  });

  const settledLookupQuery = useQuery({
    queryKey: ["po12-settlement-lookup", opened],
    queryFn: () => getSettlementByTallyInvoice(opened),
    enabled: Boolean(opened),
  });

  function handleLookup() {
    setError("");
    if (!lookupNumber.trim() || !lookupDate) {
      setError("Enter both Tally Invoice Number and Date.");
      return;
    }
    setOpened({ tally_invoice_number: lookupNumber.trim(), tally_invoice_date: lookupDate });
  }

  async function handleReverse() {
    const invoice = settledLookupQuery.data?.invoice;
    if (!invoice?.id) return;
    setReversing(true);
    setError("");
    setNotice("");
    try {
      await reverseSettlementInvoice({ settlement_invoice_id: invoice.id, reason: "Reversed via PO12 Settlement page" });
      setNotice(`Settlement Invoice ${invoice.tally_invoice_number} reversed.`);
      await settledLookupQuery.refetch();
      await settledListQuery.refetch();
      await queryClient.invalidateQueries({ queryKey: ["po12-settlement-pending", effectiveCompanyId] });
      await queryClient.invalidateQueries({ queryKey: ["po12-crcp-discrepancy", effectiveCompanyId] });
    } catch (reverseError) {
      setError(reverseError instanceof Error ? reverseError.message : "Unable to reverse Settlement Invoice.");
    } finally {
      setReversing(false);
    }
  }

  const pendingColumns = [
    {
      key: "__check",
      label: <input type="checkbox" aria-label="Select all shown rows" checked={allShownChecked} disabled={selectableRows.length === 0} onChange={toggleAllShown} />,
      width: "36px",
      filterable: false,
      render: (row) => (
        <input
          type="checkbox"
          checked={checkedGrnIds.has(row.grn_id)}
          disabled={!materialIds.has(row.material_id)}
          onChange={() => toggleRow(row.grn_id)}
        />
      ),
    },
    ...pickedPo12Columns,
  ];

  const invoiceColumns = [
    { key: "tally_invoice_number", label: "Tally Invoice No.", width: "160px" },
    { key: "tally_invoice_date", label: "Date", width: "100px", render: (row) => formatDate(row.tally_invoice_date), copyValue: (row) => formatDate(row.tally_invoice_date) },
    { key: "settlement_number", label: "Settlement No.", width: "120px" },
    { key: "actual_receiver_label", label: "Actual Receiver", width: "240px" },
    { key: "total_invoice_value", label: "Invoice Total", width: "110px", align: "right", render: (row) => formatAmount(row.total_invoice_value) },
    { key: "status", label: "Status", width: "90px" },
    {
      key: "__actions", label: "", width: "150px", filterable: false, copyValue: () => "",
      render: (row) => (
        <span className="flex gap-3">
          <button type="button" className="text-sky-700 underline underline-offset-2" onClick={() => { setError(""); setNotice(""); setOpened({ settlement_invoice_id: row.id }); }}>Open</button>
          <Link to={`/dashboard/procurement/settlements/${encodeURIComponent(row.id)}/print`} target="_blank" rel="noreferrer" className="text-sky-700 underline underline-offset-2">View/Print</Link>
        </span>
      ),
    },
  ];

  // Settled tab: same picked PO12 Tab 1 columns as the Pending tab (one Columns choice for both).
  const settledColumns = pickedPo12Columns;

  return (
    <ErpMasterListTemplate
      eyebrow="Procurement · PO12"
      title="Settlement (CRCP Leg 2 Invoice)"
      notices={[
        ...(error ? [{ key: "settlement-error", tone: "error", message: error }] : []),
        ...(notice ? [{ key: "settlement-notice", tone: "success", message: notice }] : []),
      ]}
      actions={[
        { key: "columns", label: "Columns", onClick: () => setShowColumns(true) },
      ]}
      filterSection={onTablePage ? undefined : {
        eyebrow: "",
        title: "",
        children: (
          <div className="flex flex-wrap items-end gap-3">
            <button
              type="button"
              onClick={() => switchTab("pending")}
              className={`border px-3 py-2 text-sm font-semibold ${activeTab === "pending" ? "border-sky-300 bg-sky-50 text-sky-900" : "border-slate-300 bg-white text-slate-700"}`}
            >
              Pending
            </button>
            <button
              type="button"
              onClick={() => switchTab("settled")}
              className={`border px-3 py-2 text-sm font-semibold ${activeTab === "settled" ? "border-sky-300 bg-sky-50 text-sky-900" : "border-slate-300 bg-white text-slate-700"}`}
            >
              Settled
            </button>
            <TransactionCompanySelector runtimeContext={runtimeContext} value={companyId} onChange={(id) => { setCompanyId(id); clearSelection(); setOpened(null); setStep("details"); }} label="Bill-To Company" />
          </div>
        ),
      }}
      listSection={{
        eyebrow: "",
        title: "",
        children: (
          <>
        {activeTab === "pending" && step === "details" ? (
          <div className="grid grid-cols-2 gap-3 border border-slate-200 p-3 md:grid-cols-4">
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Tally Invoice Number
                <input value={header.tally_invoice_number} onChange={(event) => setHeader((current) => ({ ...current, tally_invoice_number: event.target.value }))} className={`h-[26px] border px-2 text-[11px] ${tallyUsed ? "border-rose-500 bg-rose-50 text-rose-700" : "border-slate-300"}`} />
                {tallyUsed ? <span className="text-rose-600">Already used on this date</span> : null}
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Tally Invoice Date
                <input type="date" value={header.tally_invoice_date} onChange={(event) => setHeader((current) => ({ ...current, tally_invoice_date: event.target.value, posting_date: current.posting_date || event.target.value }))} min={earliestDate || undefined} max={today || undefined} className={`h-[26px] border px-2 text-[11px] ${dateWarning ? "border-rose-500 bg-rose-50 text-rose-700" : "border-slate-300"}`} />
                {dateWarning ? <span className="text-rose-600">{dateWarning}</span> : null}
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Posting Date
                <input type="date" value={header.posting_date} onChange={(event) => setHeader((current) => ({ ...current, posting_date: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]" />
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Currency
                <input value={header.currency_code} onChange={(event) => setHeader((current) => ({ ...current, currency_code: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]" />
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Freight Term
                <select value={header.freight_term} onChange={(event) => setHeader((current) => ({ ...current, freight_term: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]">
                  <option value="">—</option>
                  {FREIGHT_TERM_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Payment Terms
                <select value={header.payment_term_id} onChange={(event) => setHeader((current) => ({ ...current, payment_term_id: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]">
                  <option value="">—</option>
                  {(paymentTermQuery.paymentTerms ?? []).map((term) => <option key={term.id} value={term.id}>{term.name}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                GST Treatment
                <select value={header.gst_treatment} onChange={(event) => setHeader((current) => ({ ...current, gst_treatment: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]">
                  {GST_TREATMENT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Bill-To Cost Center
                <select value={header.sending_cost_center_id} onChange={(event) => setHeader((current) => ({ ...current, sending_cost_center_id: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]">
                  <option value="">—</option>
                  {(sendingCostCenterQuery.data?.data ?? []).map((cc) => <option key={cc.id} value={cc.id}>{cc.cost_center_code || cc.id} — {cc.cost_center_name || cc.name}</option>)}
                </select>
              </label>
              <label className="flex items-center gap-2 text-[11px] font-medium text-slate-600">
                <input type="checkbox" checked={header.has_rebate} onChange={(event) => setHeader((current) => ({ ...current, has_rebate: event.target.checked }))} />
                Has Rebate
              </label>
              {header.has_rebate ? (
                <>
                  <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                    Rebate Rate
                    <input type="number" value={header.rebate_rate} onChange={(event) => setHeader((current) => ({ ...current, rebate_rate: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]" />
                  </label>
                  <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                    Rebate Rate Basis
                    <input value={header.rebate_rate_uom_basis} onChange={(event) => setHeader((current) => ({ ...current, rebate_rate_uom_basis: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]" />
                  </label>
                  <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                    Rebate Remarks
                    <input value={header.rebate_remarks} onChange={(event) => setHeader((current) => ({ ...current, rebate_remarks: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]" />
                  </label>
                </>
              ) : null}
              <div className="col-span-full flex items-center justify-end">
                <button
                  type="button"
                  disabled={!canContinue}
                  onClick={() => { setError(""); setNotice(""); setStep("table"); }}
                  className="h-8 border border-sky-600 bg-sky-600 px-4 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
                >
                  Next: Select GRNs
                </button>
              </div>
          </div>
        ) : activeTab === "pending" ? (
          <div className="grid gap-3">
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
              <button type="button" onClick={() => setStep("details")} className="h-8 border border-slate-300 bg-white px-3 font-semibold text-slate-700 hover:bg-slate-50">
                ← Invoice details
              </button>
              <span>Tally Invoice <strong>{header.tally_invoice_number}</strong> · <strong>{formatDate(header.tally_invoice_date)}</strong></span>
                <details className="relative w-fit">
                  <summary className="cursor-pointer border border-slate-300 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700">
                    {`Materials (${materialIds.size} selected)`}
                  </summary>
                  <div className="absolute left-0 z-20 max-h-64 w-max overflow-auto shadow-lg border border-slate-300 bg-white p-2">
                    {materialOptions.map(([id, name]) => (
                      <label key={id} className="flex items-center gap-2 py-0.5 text-[11px] text-slate-700">
                        <input type="checkbox" checked={materialIds.has(id)} onChange={() => toggleMaterial(id)} />
                        {name}
                      </label>
                    ))}
                  </div>
                </details>
              {checkedRows.length > 0 ? (
                <span className={receiverId ? "" : "text-rose-600"}>
                  {`${checkedRows.length} selected${hiddenCount ? `, ${hiddenCount} hidden by filter` : ""}`}
                  {receiverId ? "" : " — rows must share one receiver company"}
                </span>
              ) : materialIds.size === 0 ? <span>Pick a material to tick rows</span> : null}
            </div>
            <ErpDenseGrid
              columns={pendingColumns}
              rows={pendingRows}
              rowKey={(row) => row.grn_id}
              columnFilter
              maxHeight={lines.length > 0 ? "45vh" : "calc(100vh - 260px)"}
              onFilteredRowsChange={(rows) => setShownIds(rows.map((row) => row.grn_id).join(","))}
              emptyMessage={pendingQuery.isLoading ? "Loading..." : "No pending CRCP discrepancy rows for this company."}
            />
            {lines.length > 0 ? (
              <div className="grid gap-2 border border-slate-200 p-3">
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                GST Type
                <input readOnly value={GST_TYPE_LABELS[gstType] ?? "—"} className="h-[26px] border border-slate-300 bg-slate-50 px-2 text-[11px]" />
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Actual Receiver Cost Center
                <select value={receivingCostCenterId} onChange={(event) => setHeader((current) => ({ ...current, receiving_cost_center_id: event.target.value }))} className="h-[26px] border border-slate-300 px-2 text-[11px]">
                  <option value="">—</option>
                  {receivingCostCenters.map((cc) => <option key={cc.id} value={cc.id}>{cc.cost_center_code || cc.id} — {cc.cost_center_name || cc.name}</option>)}
                </select>
              </label>
                </div>
                {lines.length > 0 ? (
                  <table className="w-full text-[11px] [&_td]:border [&_td]:border-slate-200 [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-slate-200 [&_th]:px-2 [&_th]:py-1">
                    <thead className="bg-slate-50 text-slate-600">
                      <tr><th className="text-left">Material</th><th>GRN Qty</th><th>Invoice Qty</th><th>Rate</th><th>GST %</th><th>Taxable</th><th>GST</th></tr>
                    </thead>
                    <tbody>
                      {lines.map((line) => (
                        <tr key={line.id}>
                          <td>{line.name}</td>
                          <td className="text-right">{line.uoms.length > 1 ? `Mixed UoM: ${line.uoms.join(" / ")}` : `${formatQty(line.quantity)} ${line.uoms[0] ?? ""} (${line.rows.length})`}</td>
                          <td><input type="number" value={line.input.invoice_quantity ?? ""} onChange={(event) => setLine(line.id, "invoice_quantity", event.target.value)} className={`${INPUT_CLASS} w-full ${line.matches ? "border-emerald-400 bg-emerald-50" : "border-rose-300 bg-rose-50"}`} /></td>
                          <td><input type="number" value={line.input.rate_per_uom ?? ""} onChange={(event) => setLine(line.id, "rate_per_uom", event.target.value)} className={`${INPUT_CLASS} w-full`} /></td>
                          <td><input type="number" value={line.input.gst_rate ?? ""} onChange={(event) => setLine(line.id, "gst_rate", event.target.value)} className={`${INPUT_CLASS} w-full`} /></td>
                          <td className="text-right">{formatAmount(line.taxable)}</td>
                          <td className="text-right">{formatAmount(line.gst)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : null}
                <div className="flex flex-wrap items-end gap-3 text-[11px] font-medium text-slate-600">
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={header.has_freight} onChange={(event) => setHeader((current) => ({ ...current, has_freight: event.target.checked }))} />
                    Freight on invoice
                  </label>
                  {header.has_freight ? (
                    <>
                      <label className="grid gap-1">Freight Amount<input type="number" value={header.freight_amount} onChange={(event) => setHeader((current) => ({ ...current, freight_amount: event.target.value }))} className={INPUT_CLASS} /></label>
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={header.freight_has_gst} onChange={(event) => setHeader((current) => ({ ...current, freight_has_gst: event.target.checked }))} />
                        GST on freight
                      </label>
                      {header.freight_has_gst ? (
                        <>
                          <label className="grid gap-1">Freight GST %<input type="number" value={header.freight_gst_rate} onChange={(event) => setHeader((current) => ({ ...current, freight_gst_rate: event.target.value }))} className={INPUT_CLASS} /></label>
                          <label className="grid gap-1">
                            Freight GST Treatment
                            <select value={header.freight_gst_treatment} onChange={(event) => setHeader((current) => ({ ...current, freight_gst_treatment: event.target.value }))} className={INPUT_CLASS}>
                              {GST_TREATMENT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                            </select>
                          </label>
                        </>
                      ) : null}
                    </>
                  ) : null}
                  <label className="grid gap-1">Round Off (+/-)<input type="number" value={header.round_off} onChange={(event) => setHeader((current) => ({ ...current, round_off: event.target.value }))} className={INPUT_CLASS} /></label>
                </div>
                {lines.length > 0 ? (
                  <div className="flex flex-wrap justify-end gap-4 text-[11px] text-slate-600">
                    <span>Material <strong>{formatAmount(taxableTotal)}</strong></span>
                    {header.has_freight ? <span>Freight <strong>{formatAmount(freight.taxable)}</strong></span> : null}
                    <span>GST <strong>{formatAmount(gstTotal)}</strong></span>
                    <span className="text-sm text-slate-900">Invoice Total <strong>{formatAmount(invoiceTotal)}</strong></span>
                  </div>
                ) : null}
                <div className="flex justify-end">
                <button
                  type="button"
                  disabled={!canCreate || saving}
                  onClick={() => void handleCreate()}
                  className="h-8 border border-sky-600 bg-sky-600 px-4 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
                >
                  {saving ? "Saving..." : "Create Settlement Invoice"}
                </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="grid gap-4">
            <ErpDenseGrid
              columns={invoiceColumns}
              rows={settledListQuery.data?.items ?? []}
              rowKey={(row) => row.id}
              columnFilter
              emptyMessage={settledListQuery.isLoading ? "Loading..." : settledListQuery.isError ? "Unable to load the list." : "No settlement invoices yet."}
            />
            {settledLookupQuery.isError ? <div className="text-xs font-semibold text-rose-700">{settledLookupQuery.error?.message}</div> : null}
            <div className="flex flex-wrap items-end gap-3 border border-slate-200 p-3">
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Tally Invoice Number
                <input value={lookupNumber} onChange={(event) => setLookupNumber(event.target.value)} className="h-[26px] border border-slate-300 px-2 text-[11px]" />
              </label>
              <label className="grid gap-1 text-[11px] font-medium text-slate-600">
                Tally Invoice Date
                <input type="date" value={lookupDate} onChange={(event) => setLookupDate(event.target.value)} className="h-[26px] border border-slate-300 px-2 text-[11px]" />
              </label>
              <button
                type="button"
                onClick={() => void handleLookup()}
                className="h-8 border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
              >
                Check
              </button>
            </div>
            {settledLookupQuery.data?.invoice ? (
              <div className="grid gap-3">
                <div className="grid grid-cols-2 gap-2 border border-slate-200 p-3 text-sm md:grid-cols-4">
                  <div>Settlement No.<strong className="block">{settledLookupQuery.data.invoice.settlement_number}</strong></div>
                  <div>Status<strong className="block">{settledLookupQuery.data.invoice.status}</strong></div>
                  <div>Invoice Total<strong className="block">{formatAmount(settledLookupQuery.data.invoice.total_invoice_value)}</strong></div>
                  <div>GST<strong className="block">{formatAmount(settledLookupQuery.data.invoice.gst_amount)}</strong></div>
                </div>
                <div className="border border-slate-200 p-3 text-[11px]">
                  {(settledLookupQuery.data.lines ?? []).map((line) => (
                    <div key={line.id}>{`${line.material_name ?? "—"} — ${formatQty(line.quantity)} ${line.uom_code ?? ""} × ${line.rate_per_uom} · GST ${line.gst_rate}% · ${formatAmount(line.taxable_value)}`}</div>
                  ))}
                  {settledLookupQuery.data.invoice.freight_amount != null ? <div>{`Freight ${formatAmount(settledLookupQuery.data.invoice.freight_taxable_value)} · GST ${formatAmount(settledLookupQuery.data.invoice.freight_gst_amount)}`}</div> : null}
                  {Number(settledLookupQuery.data.invoice.round_off) ? <div>{`Round Off ${formatAmount(settledLookupQuery.data.invoice.round_off)}`}</div> : null}
                </div>
                <ErpDenseGrid
                  columns={settledColumns}
                  rows={settledLookupQuery.data.covered_grns ?? []}
                  rowKey={(row) => row.grn_id}
                  columnFilter
                  emptyMessage="No GRNs found."
                />
                {settledLookupQuery.data.invoice.status === "POSTED" ? (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={reversing}
                      onClick={() => void handleReverse()}
                      className="h-8 border border-rose-600 bg-rose-600 px-4 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                    >
                      {reversing ? "Reversing..." : "Reverse"}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
            <ErpColumnVisibilityDrawer
              visible={showColumns}
              {...drawerProps}
              onClose={() => setShowColumns(false)}
            />
          </>
        ),
      }}
    />
  );
}
