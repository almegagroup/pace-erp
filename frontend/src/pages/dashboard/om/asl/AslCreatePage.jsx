/*
 * File-ID: 15.9
 * File-Path: frontend/src/pages/dashboard/om/asl/AslCreatePage.jsx
 * Gate: 15
 * Phase: 15
 * Domain: OPERATION_MANAGEMENT
 * Purpose: Render the approved source list creation form with vendor/material lookups
 *          and per-pair UOM, currency, and payment term lists.
 * Authority: Frontend
 */

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import ErpComboboxField from "../../../../components/forms/ErpComboboxField.jsx";
import ErpDenseFormRow from "../../../../components/forms/ErpDenseFormRow.jsx";
import ErpEntryFormTemplate from "../../../../components/templates/ErpEntryFormTemplate.jsx";
import { openScreen, popScreen } from "../../../../navigation/screenStackEngine.js";
import { OPERATION_SCREENS } from "../../../../navigation/screens/projects/operationModule/operationScreens.js";
import { CURRENCY_OPTIONS } from "../../../../data/currencyOptions.js";
import { createVendorMaterialInfo, listMappedMaterialIdsForVendor, listMaterialUomConversions } from "../omApi.js";
import { factorMismatch, masterFactorOf, unconfirmedMismatches } from "./aslUomFactor.js";
import { usePaymentTermOptionsQuery } from "../../../../hooks/queries/useProcurementMasterQueries.js";
import {
  MASTER_PICKER_FETCH_LIMIT,
  useMaterialOptionsQuery,
  useUomsQuery,
  useVendorOptionsQuery,
} from "../../../../hooks/queries/useOmMasterQueries.js";

function makeUomRow() {
  // No silent factor: a blank is filled from the Material Master conversion once a UoM is picked.
  return { key: crypto.randomUUID(), uom_code: "", conversion_factor: "", is_default: false, confirmed: false };
}

function makeCurrencyRow() {
  return { key: crypto.randomUUID(), currency_code: "", is_default: false };
}

function makePaymentTermRow() {
  return { key: crypto.randomUUID(), payment_term_id: "", is_default: false };
}

function withSingleDefault(rows, key) {
  return rows.map((row) => (row.key === key ? { ...row, is_default: true } : { ...row, is_default: false }));
}

export default function AslCreatePage() {
  const [form, setForm] = useState({
    vendor_id: "",
    material_id: "",
    vendor_material_code: "",
  });
  const [uomRows, setUomRows] = useState([makeUomRow()]);
  const [currencyRows, setCurrencyRows] = useState([makeCurrencyRow()]);
  const [paymentTermRows, setPaymentTermRows] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const vendorQuery = useVendorOptionsQuery({ status: "ACTIVE", limit: MASTER_PICKER_FETCH_LIMIT, offset: 0 });
  const materialQuery = useMaterialOptionsQuery({ status: "ACTIVE", limit: MASTER_PICKER_FETCH_LIMIT, offset: 0 });
  const uomQuery = useUomsQuery({ is_active: true });
  const paymentTermQuery = usePaymentTermOptionsQuery();
  const vendors = vendorQuery.vendors;
  const materials = materialQuery.materials;
  const uoms = Array.isArray(uomQuery.data?.data) ? uomQuery.data.data : [];
  const paymentTerms = paymentTermQuery.paymentTerms;
  const mappedMaterialsQuery = useQuery({
    queryKey: ["om", "asl-mapped-materials", form.vendor_id],
    queryFn: () => listMappedMaterialIdsForVendor(form.vendor_id),
    enabled: Boolean(form.vendor_id),
  });
  const mappedMaterialIds = useMemo(
    () => new Set(Array.isArray(mappedMaterialsQuery.data?.data) ? mappedMaterialsQuery.data.data : []),
    [mappedMaterialsQuery.data]
  );
  const conversionsQuery = useQuery({
    queryKey: ["om", "material-uom-conversions", form.material_id],
    queryFn: () => listMaterialUomConversions(form.material_id),
    enabled: Boolean(form.material_id),
  });
  const masterConversions = useMemo(
    () => (Array.isArray(conversionsQuery.data?.data) ? conversionsQuery.data.data : []),
    [conversionsQuery.data]
  );
  const baseUomCode = materials.find((entry) => entry.id === form.material_id)?.base_uom_code ?? "";
  const loading =
    vendorQuery.isLoading ||
    materialQuery.isLoading ||
    uomQuery.isLoading ||
    paymentTermQuery.isLoading;

  useEffect(() => {
    setError(
      error ||
      vendorQuery.error?.message ||
      materialQuery.error?.message ||
      uomQuery.error?.message ||
      paymentTermQuery.error?.message ||
      ""
    );
  }, [error, materialQuery.error, paymentTermQuery.error, uomQuery.error, vendorQuery.error]);

  function updateField(key, value) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  // Picking a UoM prefills the Material Master factor; editing the factor needs a fresh confirmation.
  function updateUomRow(key, field, value) {
    setUomRows((rows) => rows.map((row) => {
      if (row.key !== key) return row;
      if (field === "uom_code") {
        const master = masterFactorOf(masterConversions, value, baseUomCode);
        return { ...row, uom_code: value, conversion_factor: master === null ? "" : String(master), confirmed: false };
      }
      return { ...row, [field]: value, ...(field === "conversion_factor" ? { confirmed: false } : {}) };
    }));
  }

  // Conversions arrive after the UoM was picked (or the material changed): fill rows still blank.
  useEffect(() => {
    setUomRows((rows) => {
      let changed = false;
      const next = rows.map((row) => {
        if (!row.uom_code || String(row.conversion_factor).trim() !== "") return row;
        const master = masterFactorOf(masterConversions, row.uom_code, baseUomCode);
        if (master === null) return row;
        changed = true;
        return { ...row, conversion_factor: String(master) };
      });
      return changed ? next : rows;
    });
  }, [masterConversions, baseUomCode]);

  function updateCurrencyRow(key, field, value) {
    setCurrencyRows((rows) => rows.map((row) => (row.key === key ? { ...row, [field]: value } : row)));
  }

  function updatePaymentTermRow(key, field, value) {
    setPaymentTermRows((rows) => rows.map((row) => (row.key === key ? { ...row, [field]: value } : row)));
  }

  async function handleSubmit() {
    if (!form.vendor_id || !form.material_id) {
      setError("OM_VMI_CREATE_FAILED");
      return;
    }
    if (uomRows.some((row) => row.uom_code && !(Number(row.conversion_factor) > 0))) {
      setError("Enter a conversion factor greater than 0 for every UOM row (1 UOM = ___ base UOM).");
      return;
    }
    const validUoms = uomRows.filter((row) => row.uom_code && Number(row.conversion_factor) > 0);
    if (validUoms.length === 0) {
      setError("OM_INVALID_UOM");
      return;
    }
    if (unconfirmedMismatches(uomRows, masterConversions, baseUomCode).length > 0) {
      setError("A conversion factor differs from the Material Master. Tick \"Yes, this vendor's pack is different\" on each highlighted row, or correct it.");
      return;
    }
    const validCurrencies = currencyRows.filter((row) => row.currency_code);
    if (validCurrencies.length === 0) {
      setError("OM_INVALID_CURRENCY");
      return;
    }
    const validPaymentTerms = paymentTermRows.filter((row) => row.payment_term_id);

    setSaving(true);
    setError("");
    setNotice("");
    try {
      await createVendorMaterialInfo({
        vendor_id: form.vendor_id,
        material_id: form.material_id,
        vendor_material_code: form.vendor_material_code || undefined,
        uoms: validUoms.map((row) => ({
          uom_code: row.uom_code,
          conversion_factor: Number(row.conversion_factor),
          is_default: row.is_default,
        })),
        currencies: validCurrencies.map((row) => ({
          currency_code: row.currency_code,
          is_default: row.is_default,
        })),
        payment_terms: validPaymentTerms.map((row) => ({
          payment_term_id: row.payment_term_id,
          is_default: row.is_default,
        })),
      });
      setNotice("Approved source row created.");
      openScreen(OPERATION_SCREENS.OM_ASL_LIST.screen_code, { mode: "replace" });
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "OM_VMI_CREATE_FAILED");
    } finally {
      setSaving(false);
    }
  }

  const selectedMaterial = materials.find((entry) => entry.id === form.material_id);

  const vendorOptions = useMemo(
    () =>
      vendors.map((entry) => {
        const location = [entry.reg_address_city, entry.reg_address_state].filter(Boolean).join(", ");
        return {
          value: entry.id,
          label: location
            ? `${entry.vendor_code} | ${entry.vendor_name} — ${location}`
            : `${entry.vendor_code} | ${entry.vendor_name}`,
        };
      }),
    [vendors]
  );
  const materialOptions = useMemo(
    () =>
      materials.map((entry) => {
        const isMapped = mappedMaterialIds.has(entry.id);
        return {
          value: entry.id,
          label: isMapped
            ? `${[entry.material_name, entry.document_name].filter(Boolean).join(" — ")} (Already Mapped)`
            : [entry.material_name, entry.document_name].filter(Boolean).join(" — "),
          disabled: isMapped,
        };
      }),
    [materials, mappedMaterialIds]
  );

  return (
    <ErpEntryFormTemplate
      eyebrow="Operation Management"
      title="Create Approved Source"
      actions={[
        { key: "back", label: "Back", tone: "neutral", onClick: () => popScreen() },
        { key: "save", label: saving ? "Saving..." : "Save ASL", tone: "primary", onClick: () => void handleSubmit(), disabled: saving || loading },
      ]}
      notices={[
        ...(error ? [{ key: "error", tone: "error", message: error }] : []),
        ...(notice ? [{ key: "notice", tone: "success", message: notice }] : []),
      ]}
      formEyebrow="Vendor-Material Setup"
      formTitle="Create a new approved source list row"
      formContent={
        loading ? (
          <div className="border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-sm text-slate-500">
            Loading vendor, material, UOM, and payment term options...
          </div>
        ) : (
          <div className="grid gap-5">
            <div className="grid gap-3">
              <ErpDenseFormRow label="Vendor" required>
                <ErpComboboxField
                  value={form.vendor_id}
                  onChange={(value) => {
                    setForm((current) => ({ ...current, vendor_id: value, material_id: "" }));
                  }}
                  options={vendorOptions}
                  blankLabel="Select vendor"
                />
              </ErpDenseFormRow>
              <ErpDenseFormRow label="Material" required>
                <ErpComboboxField
                  value={form.material_id}
                  onChange={(value) => updateField("material_id", value)}
                  options={materialOptions}
                  blankLabel="Select material"
                  disabled={!form.vendor_id}
                />
                {!form.vendor_id ? (
                  <p className="mt-1 text-[11px] text-slate-400">Select a vendor first to see which materials are already mapped.</p>
                ) : mappedMaterialsQuery.isLoading ? (
                  <p className="mt-1 text-[11px] text-slate-400">Checking already-mapped materials for this vendor...</p>
                ) : null}
              </ErpDenseFormRow>
              {selectedMaterial ? (
                <p className="text-xs text-slate-500">
                  Base UOM (Material Master): <span className="font-semibold text-slate-700">{selectedMaterial.base_uom_code}</span>
                  {" "}— internal stock counting unit, independent of vendor packaging below.
                </p>
              ) : null}
              <ErpDenseFormRow label="Vendor Material Code">
                <input
                  value={form.vendor_material_code}
                  onChange={(event) => updateField("vendor_material_code", event.target.value)}
                  placeholder="Vendor's own catalog/part code for this material"
                  className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                />
              </ErpDenseFormRow>
            </div>

            <div className="grid gap-2 border border-slate-200 bg-slate-50 p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-[0.1em] text-slate-600">
                  Valid Delivery UOMs (this vendor's packaging — independent of Material Master)
                </p>
                <button
                  type="button"
                  onClick={() => setUomRows((rows) => [...rows, makeUomRow()])}
                  className="border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700"
                >
                  + Add UOM
                </button>
              </div>
              {uomRows.map((row) => {
                const mismatch = factorMismatch(row, masterConversions, baseUomCode);
                return (
                <div key={row.key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto] items-center gap-2">
                  <select
                    value={row.uom_code}
                    onChange={(event) => updateUomRow(row.key, "uom_code", event.target.value)}
                    className="h-8 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                  >
                    <option value="">Select UOM</option>
                    {uoms.map((entry) => (
                      <option key={entry.id || entry.code} value={entry.code}>
                        {entry.code} | {entry.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min="0.0001"
                    step="0.0001"
                    placeholder={selectedMaterial ? `1 ${row.uom_code || "UOM"} = ___ ${selectedMaterial.base_uom_code}` : "Conversion to Base UOM"}
                    value={row.conversion_factor}
                    onChange={(event) => updateUomRow(row.key, "conversion_factor", event.target.value)}
                    className="h-8 w-full border border-slate-300 bg-[#fffef7] px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                  />
                  <label className="flex items-center gap-1 text-xs text-slate-600">
                    <input
                      type="radio"
                      name="uom-default"
                      checked={row.is_default}
                      onChange={() => setUomRows((rows) => withSingleDefault(rows, row.key))}
                    />
                    Default
                  </label>
                  <button
                    type="button"
                    onClick={() => setUomRows((rows) => rows.filter((entry) => entry.key !== row.key))}
                    disabled={uomRows.length === 1}
                    className="border border-slate-300 bg-white px-2 py-1 text-xs text-slate-500 disabled:opacity-40"
                  >
                    Remove
                  </button>
                  {mismatch ? (
                    <div className="col-span-4 border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900">
                      Material Master: 1 {row.uom_code} = {mismatch.master} {baseUomCode}. You entered {mismatch.entered}.
                      <label className="ml-3 inline-flex items-center gap-1 font-semibold">
                        <input
                          type="checkbox"
                          checked={row.confirmed === true}
                          onChange={(event) => updateUomRow(row.key, "confirmed", event.target.checked)}
                        />
                        Yes, this vendor's pack is different
                      </label>
                    </div>
                  ) : null}
                </div>
                );
              })}
            </div>

            <div className="grid gap-2 border border-slate-200 bg-slate-50 p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-[0.1em] text-slate-600">Valid Currencies</p>
                <button
                  type="button"
                  onClick={() => setCurrencyRows((rows) => [...rows, makeCurrencyRow()])}
                  className="border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700"
                >
                  + Add Currency
                </button>
              </div>
              {currencyRows.map((row) => (
                <div key={row.key} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2">
                  <select
                    value={row.currency_code}
                    onChange={(event) => updateCurrencyRow(row.key, "currency_code", event.target.value)}
                    className="h-8 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                  >
                    <option value="">Select currency</option>
                    {CURRENCY_OPTIONS.map((entry) => (
                      <option key={entry.code} value={entry.code}>
                        {entry.code} | {entry.country}
                      </option>
                    ))}
                  </select>
                  <label className="flex items-center gap-1 text-xs text-slate-600">
                    <input
                      type="radio"
                      name="currency-default"
                      checked={row.is_default}
                      onChange={() => setCurrencyRows((rows) => withSingleDefault(rows, row.key))}
                    />
                    Default
                  </label>
                  <button
                    type="button"
                    onClick={() => setCurrencyRows((rows) => rows.filter((entry) => entry.key !== row.key))}
                    disabled={currencyRows.length === 1}
                    className="border border-slate-300 bg-white px-2 py-1 text-xs text-slate-500 disabled:opacity-40"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>

            <div className="grid gap-2 border border-slate-200 bg-slate-50 p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-[0.1em] text-slate-600">
                  Payment Terms (optional — from Payment Terms Master)
                </p>
                <button
                  type="button"
                  onClick={() => setPaymentTermRows((rows) => [...rows, makePaymentTermRow()])}
                  className="border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700"
                >
                  + Add Payment Term
                </button>
              </div>
              {paymentTermRows.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No payment term linked. PO creation will fall back to this vendor's last-used payment term.
                </p>
              ) : null}
              {paymentTermRows.map((row) => (
                <div key={row.key} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2">
                  <select
                    value={row.payment_term_id}
                    onChange={(event) => updatePaymentTermRow(row.key, "payment_term_id", event.target.value)}
                    className="h-8 w-full border border-slate-300 bg-white px-2 text-sm text-slate-900 outline-none focus:border-sky-500"
                  >
                    <option value="">Select payment term</option>
                    {paymentTerms.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.code} | {entry.name}
                      </option>
                    ))}
                  </select>
                  <label className="flex items-center gap-1 text-xs text-slate-600">
                    <input
                      type="radio"
                      name="payment-term-default"
                      checked={row.is_default}
                      onChange={() => setPaymentTermRows((rows) => withSingleDefault(rows, row.key))}
                    />
                    Default
                  </label>
                  <button
                    type="button"
                    onClick={() => setPaymentTermRows((rows) => rows.filter((entry) => entry.key !== row.key))}
                    className="border border-slate-300 bg-white px-2 py-1 text-xs text-slate-500"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          </div>
        )
      }
    />
  );
}
