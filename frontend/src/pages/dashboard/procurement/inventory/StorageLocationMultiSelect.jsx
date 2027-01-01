// Dropdown with check boxes, used by IN01 to pick several storage locations of one company.
import { useEffect, useRef, useState } from "react";

export default function StorageLocationMultiSelect({ options, value, onChange }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsideClick = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", closeOnOutsideClick);
    return () => document.removeEventListener("mousedown", closeOnOutsideClick);
  }, [open]);

  const selected = options.filter((option) => value.includes(option.value));
  const summary = selected.length === 0
    ? "Select storage location(s)"
    : selected.length === 1
      ? selected[0].label
      : `${selected.length} locations selected`;

  function toggle(id) {
    onChange(value.includes(id) ? value.filter((entry) => entry !== id) : [...value, id]);
  }

  return (
    <div
      ref={rootRef}
      className="relative"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex h-8 w-full items-center justify-between border border-slate-300 bg-white px-2 text-left text-sm font-normal text-slate-900 outline-none focus:border-sky-500"
      >
        <span className="truncate">{summary}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open ? (
        <div className="absolute z-30 mt-1 max-h-64 w-full overflow-y-auto border border-slate-300 bg-white shadow-lg">
          <div className="sticky top-0 flex gap-3 border-b border-slate-200 bg-slate-50 px-2 py-1">
            <button type="button" onClick={() => onChange(options.map((option) => option.value))} className="text-xs font-semibold text-sky-700">
              Select all
            </button>
            <button type="button" onClick={() => onChange([])} className="text-xs font-semibold text-slate-600">
              Clear
            </button>
          </div>
          {options.map((option) => (
            <label key={option.value} className="flex cursor-pointer items-center gap-2 px-2 py-1 text-sm font-normal text-slate-900 hover:bg-sky-50">
              <input type="checkbox" checked={value.includes(option.value)} onChange={() => toggle(option.value)} className="h-4 w-4" />
              {option.label}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  );
}
