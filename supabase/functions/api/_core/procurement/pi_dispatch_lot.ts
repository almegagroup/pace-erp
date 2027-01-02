// A dispatch's stock rows carry the batch but not the Packing PO it was picked from; the delivery
// order line does. Without this, a batch packed by two Packing POs never nets its dispatch against either.
export type DispatchLine = { invoiceId: string; batchNumber: string; packingOrderId: string; quantity: number };
export type DispatchRow = { invoiceId: string; batchNumber: string; direction: string; quantity: number };

/** Packing PO per dispatch (or dispatch-reversal) stock row, matched on invoice + batch, then quantity. */
export function matchDispatchLots(rows: DispatchRow[], lines: DispatchLine[]): Array<string | null> {
  const used = new Set<string>();
  return rows.map((row) => {
    const candidates = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.invoiceId === row.invoiceId && line.batchNumber === row.batchNumber);
    if (candidates.length === 0) return null;
    // A reversal is matched against the same lines again, so usage is tracked per direction.
    const free = candidates.filter(({ index }) => !used.has(`${row.direction}:${index}`));
    const pool = free.length > 0 ? free : candidates;
    const pick = pool.find(({ line }) => Math.abs(line.quantity - row.quantity) < 0.0001) ?? pool[0];
    used.add(`${row.direction}:${pick.index}`);
    return pick.line.packingOrderId;
  });
}
