/*
 * Shared temporary backlog window for physical dispatch completion.
 *
 * The original VDC/DD implementation established this owner-approved
 * schedule. DEPENDENT_DEPOT PGI and FG STO PGI use the same calendar policy
 * rather than carrying independently-maintained cutoffs.
 */
// Extended 2026-11-15 -> 2026-11-30 (business owner, 2026-11-18), then -> 2026-12-20 (business owner, 2026-12-15): October MTS
// dispatches (CMP005 VDC/DD invoice-only DOs awaiting Truck & Dispatch Date) and
// Dependent Depot / FG STO PGIs still need their real historical dates.
export const DISPATCH_BACKLOG_GRACE_PERIOD_END = "2026-12-20";

export function isDispatchBacklogGracePeriodOpen(todayIso: string): boolean {
  return todayIso <= DISPATCH_BACKLOG_GRACE_PERIOD_END;
}

export function canUseDependentDepotBacklogTallyDate(
  dispatchType: string | null | undefined,
  todayIso: string,
): boolean {
  return String(dispatchType ?? "").trim().toUpperCase() === "DEPENDENT_DEPOT"
    && isDispatchBacklogGracePeriodOpen(todayIso);
}

// FG STO is an INTER_PLANT STO whose dispatched lines are all FG. The caller
// derives that classification from the STO and material records; this helper
// owns only the shared, time-boxed date policy.
export function canUseFgStoBacklogTallyDate(isFgSto: boolean, todayIso: string): boolean {
  return isFgSto && isDispatchBacklogGracePeriodOpen(todayIso);
}

// Permanent (not time-boxed) Dependent Direct rule (business owner, 2026-12-17): on the 17th, a Tally
// Invoice Date of the 15th, 16th or 17th (Today-2 .. Today) must not block posting. Older or future
// dates keep the normal same-day rule. Stock posts on the dispatch/truck date, not on this date.
export const DD_TALLY_DATE_GRACE_DAYS = 2;

export function ddTallyDateFloor(todayIso: string): string {
  const floor = new Date(`${todayIso}T00:00:00Z`);
  floor.setUTCDate(floor.getUTCDate() - DD_TALLY_DATE_GRACE_DAYS);
  return floor.toISOString().slice(0, 10);
}

export function isDdTallyDateWithinGrace(
  dispatchType: string | null | undefined,
  tallyDate: string,
  todayIso: string,
): boolean {
  return String(dispatchType ?? "").trim().toUpperCase() === "DEPENDENT_DIRECT"
    && tallyDate >= ddTallyDateFloor(todayIso)
    && tallyDate <= todayIso;
}
