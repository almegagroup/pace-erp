import ErpComboboxField from "../../../../components/forms/ErpComboboxField.jsx";
import { HSS_TRADE_TYPE, VENDOR_CLEARED_TRADE_TYPE } from "./poHss.js";

const DOMESTIC_VENDOR_OPTIONS = [
  { value: HSS_TRADE_TYPE, label: "High Sea Sale (HSS)?", hint: "Import CSN, you clear customs, import lead time." },
  { value: VENDOR_CLEARED_TRADE_TYPE, label: "Import – cleared by vendor?", hint: "Import CSN and lead time; vendor clears customs and bills GST." },
];

// High Sea Sale fields for PO Create and Legacy PO Create -- state helpers live in poHss.js.
export default function PoHssFields({ form, vendorSelected, vendorIsImport, isHss, motherOptions, onToggleHss, onChange }) {
  return (
    <>
      {vendorSelected && !vendorIsImport ? DOMESTIC_VENDOR_OPTIONS.map((option) => (
        <label key={option.value} className="flex items-start gap-2 text-xs font-semibold text-slate-700">
          <input
            type="checkbox"
            checked={form.is_hss === true && form.import_trade_type === option.value}
            onChange={(event) => onToggleHss(event.target.checked, option.value)}
            className="mt-0.5"
          />
          <span>
            {option.label}
            <span className="block text-[10px] font-normal text-slate-400">{option.hint}</span>
          </span>
        </label>
      )) : null}
      {isHss ? (
        <label className="flex items-start gap-2 text-xs font-semibold text-slate-700">
          <input
            type="checkbox"
            checked={form.has_hss_mother === true}
            onChange={(event) => onChange({
              has_hss_mother: event.target.checked,
              hss_mother_vendor_id: event.target.checked ? form.hss_mother_vendor_id : "",
            })}
            className="mt-0.5"
          />
          <span>
            Has Mother Company?
            <span className="block text-[10px] font-normal text-slate-400">
              The overseas company that actually ships. Its Import Lead Time is used for the CSN ETA.
            </span>
          </span>
        </label>
      ) : null}
      {isHss && form.has_hss_mother ? (
        <label className="grid gap-1 text-xs font-semibold text-slate-700">
          Mother Company <span className="text-rose-500">*</span>
          <ErpComboboxField
            value={form.hss_mother_vendor_id}
            onChange={(value) => onChange({ hss_mother_vendor_id: value })}
            options={motherOptions}
            blankLabel="Select Mother Company (Import vendor)"
          />
        </label>
      ) : null}
    </>
  );
}
