/*
 * CountSheetDownloadModal — IN08 "Download Count Sheet" (feasibility §149):
 * tick storage locations, get one Excel count template per location.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import ModalBase from "../../../../components/layer/ModalBase.jsx";
import { getPICountSheet, listPICountSheetLocations } from "../procurementApi.js";

const keyOf = (row) => `${row.company_id}|${row.storage_location_id}`;

// Sheet protection only guards against accidental edits, so a throw-away password is enough.
function randomPassword() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(36)).join("");
}

function saveFile(buffer, fileName) {
  const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export default function CountSheetDownloadModal({ onClose }) {
  const [selected, setSelected] = useState(() => new Set());
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const query = useQuery({ queryKey: ["procurement", "pi-count-sheet-locations"], queryFn: listPICountSheetLocations });
  const locations = query.data?.locations ?? [];
  const busy = Boolean(progress);

  function toggle(key) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function handleDownload() {
    const targets = locations.filter((row) => selected.has(keyOf(row)));
    setError("");
    try {
      setProgress("Preparing...");
      const [{ default: ExcelJS }, { buildCountSheetWorkbook, countSheetFileNames }] = await Promise.all([
        import("exceljs"),
        import("./countSheetWorkbook.js"),
      ]);
      // DEPENDENT — one location at a time so the files download in order and the API is not flooded.
      for (const [index, row] of targets.entries()) {
        setProgress(`${index + 1} / ${targets.length}: ${row.code}`);
        const sheet = await getPICountSheet({ company_id: row.company_id, storage_location_id: row.storage_location_id });
        const workbook = await buildCountSheetWorkbook(ExcelJS, sheet, randomPassword());
        const buffer = await workbook.xlsx.writeBuffer();
        for (const fileName of countSheetFileNames(sheet)) saveFile(buffer, fileName);
      }
      onClose();
    } catch (downloadError) {
      setError(downloadError instanceof Error ? downloadError.message : "PI_COUNT_SHEET_FAILED");
    } finally {
      setProgress("");
    }
  }

  return (
    <ModalBase
      visible
      eyebrow="Physical Inventory"
      title="Download Count Sheet"
      onEscape={busy ? undefined : onClose}
      width="min(560px, calc(100vw - 32px))"
      actions={(
        <>
          <button type="button" onClick={onClose} disabled={busy} className="border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 disabled:opacity-50">
            Cancel
          </button>
          <button type="button" onClick={() => void handleDownload()} disabled={busy || selected.size === 0} className="bg-sky-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
            {busy ? progress : `Download${selected.size ? ` (${selected.size})` : ""}`}
          </button>
        </>
      )}
    >
      {error ? <div className="mb-3 border border-rose-300 bg-rose-50 px-3 py-2 text-sm text-rose-900">{error}</div> : null}
      {query.isLoading ? <p className="text-sm text-slate-500">Loading...</p> : null}
      {query.isError ? <p className="text-sm text-rose-700">{query.error?.message}</p> : null}
      {!query.isLoading && !query.isError && locations.length === 0 ? <p className="text-sm text-slate-500">No storage location found.</p> : null}
      <div className="flex flex-col">
        {locations.map((row, index) => (
          <div key={keyOf(row)}>
            {index === 0 || locations[index - 1].company_id !== row.company_id ? (
              <p className="mt-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500">{row.company_code} — {row.company_name}</p>
            ) : null}
            <label className="flex cursor-pointer items-center gap-3 border-b border-slate-200 py-2 text-sm text-slate-800">
              <input type="checkbox" checked={selected.has(keyOf(row))} disabled={busy} onChange={() => toggle(keyOf(row))} className="h-4 w-4" />
              <span className="w-16 font-semibold">{row.code}</span>
              <span>{row.name}</span>
            </label>
          </div>
        ))}
      </div>
    </ModalBase>
  );
}
