// A dispatch's or a PID adjustment's stock rows carry the batch but not the Packing PO; the delivery
// order line / PID line does. Without this, a batch packed by two Packing POs nets them against the wrong one.
import { serviceRoleClient } from "../../_shared/serviceRoleClient.ts";
import { fetchInChunks } from "../../_shared/chunkedIn.ts";

export type DispatchLine = { invoiceId: string; batchNumber: string; packingOrderId: string; quantity: number };
export type DispatchRow = { invoiceId: string; batchNumber: string; direction: string; quantity: number };

/** Packing PO per dispatch (or dispatch-reversal) stock row, matched on invoice + batch, then quantity. */
export function matchDispatchLots(rows: DispatchRow[], lines: DispatchLine[]): Array<string | null> {
  const used = new Set<string>();
  return rows.map((row) => {
    const candidates = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.invoiceId === row.invoiceId && (!row.batchNumber || line.batchNumber === row.batchNumber));
    if (candidates.length === 0) return null;
    // A reversal is matched against the same lines again, so usage is tracked per direction.
    const free = candidates.filter(({ index }) => !used.has(`${row.direction}:${index}`));
    const pool = free.length > 0 ? free : candidates;
    const pick = pool.find(({ line }) => Math.abs(line.quantity - row.quantity) < 0.0001) ?? pool[0];
    used.add(`${row.direction}:${pick.index}`);
    return pick.line.packingOrderId;
  });
}

export type MovementLot = { packingOrderId: string; batchNumber: string };

/** Packing PO (and batch) of every sales-dispatch or PID stock_ledger row among `rows`. */
export async function resolveMovementLots(
  rows: Record<string, unknown>[],
  docById: Map<string, Record<string, unknown>>,
): Promise<Map<Record<string, unknown>, MovementLot>> {
  const text = (value: unknown) => String(value ?? "").trim();
  const result = new Map<Record<string, unknown>, MovementLot>();
  const movements = rows.flatMap((row) => {
    const doc = docById.get(text(row.stock_document_id));
    const type = text(doc?.reference_document_type).toUpperCase();
    const refId = text(doc?.reference_document_id);
    return (type === "SALES_INVOICE" || type === "PI") && refId ? [{ row, type, refId }] : [];
  });
  const idsOf = (type: string) => [...new Set(movements.filter((m) => m.type === type).map((m) => m.refId))];
  const invoiceIds = idsOf("SALES_INVOICE");
  const piIds = idsOf("PI");

  // Through each invoice's own lines: one delivery order can be split over several invoices.
  const invoiceLines = await fetchInChunks<Record<string, unknown>>(invoiceIds, (chunk) =>
    serviceRoleClient.schema("erp_procurement").from("sales_invoice_line")
      .select("invoice_id, dc_line_id").in("invoice_id", chunk));
  const dcLineIds = [...new Set(invoiceLines.map((l) => text(l.dc_line_id)).filter(Boolean))];
  const [dcLines, piItems] = await Promise.all([
    fetchInChunks<Record<string, unknown>>(dcLineIds, (chunk) =>
      serviceRoleClient.schema("erp_procurement").from("delivery_challan_line")
        .select("id, material_id, batch_number, packing_order_id, quantity")
        .in("id", chunk).not("packing_order_id", "is", null)),
    fetchInChunks<Record<string, unknown>>(piIds, (chunk) =>
      serviceRoleClient.schema("erp_procurement").from("physical_inventory_item")
        .select("document_id, material_id, batch_number, packing_order_id, difference_qty")
        .in("document_id", chunk).not("packing_order_id", "is", null)),
  ]);
  const dcLineById = new Map(dcLines.map((l) => [text(l.id), l]));

  const line = (refId: string, source: Record<string, unknown>, quantity: unknown): DispatchLine => ({
    invoiceId: `${refId}|${text(source.material_id)}`,
    batchNumber: text(source.batch_number),
    packingOrderId: text(source.packing_order_id),
    quantity: Math.abs(Number(quantity ?? 0)),
  });
  const lines = [
    ...invoiceLines.flatMap((invoiceLine) => {
      const dcLine = dcLineById.get(text(invoiceLine.dc_line_id));
      return dcLine ? [line(text(invoiceLine.invoice_id), dcLine, dcLine.quantity)] : [];
    }),
    ...piItems.map((i) => line(text(i.document_id), i, i.difference_qty)),
  ];
  const lots = matchDispatchLots(
    movements.map(({ row, refId }) => ({
      invoiceId: `${refId}|${text(row.material_id)}`,
      batchNumber: text(row.batch_number),
      direction: text(row.direction).toUpperCase(),
      quantity: Math.abs(Number(row.quantity ?? 0)),
    })),
    lines,
  );
  movements.forEach(({ row, refId }, index) => {
    const packingOrderId = lots[index];
    if (!packingOrderId) return;
    const source = lines.find((l) => l.packingOrderId === packingOrderId && l.invoiceId === `${refId}|${text(row.material_id)}`);
    result.set(row, { packingOrderId, batchNumber: text(row.batch_number) || source?.batchNumber || "" });
  });
  return result;
}
