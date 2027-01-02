// PID book_qty is kept to 4 decimals while stock is kept to 6, so a "count is zero" loss can ask for a
// few millionths more than the stock holds and the engine rejects the whole batch (INSUFFICIENT_STOCK).
export const PI_ROUNDING_TOLERANCE = 0.01;

/**
 * Quantity to post for one difference line, in posting order. `available` is the running stock of the
 * same company/location/material/stock-type and is updated here. A shortfall within the tolerance is
 * trimmed to what is there (possibly 0); a bigger one is left as is so the engine still rejects it.
 */
export function takePiQuantity(available: Map<string, number>, key: string, differenceQty: number): number {
  const onHand = available.get(key) ?? 0;
  if (differenceQty >= 0) {
    available.set(key, onHand + differenceQty);
    return differenceQty;
  }
  const wanted = -differenceQty;
  const shortfall = wanted - onHand;
  const quantity = shortfall > 0 && shortfall <= PI_ROUNDING_TOLERANCE ? Number(Math.max(onHand, 0).toFixed(6)) : wanted;
  available.set(key, onHand - quantity);
  return quantity;
}
