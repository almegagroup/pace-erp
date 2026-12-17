import {
  DISPATCH_BACKLOG_GRACE_PERIOD_END,
  canUseDependentDepotBacklogTallyDate,
  canUseFgStoBacklogTallyDate,
  isDispatchBacklogGracePeriodOpen,
  isDdTallyDateWithinGrace,
} from "./dispatchBacklogWindow.ts";

function equal(actual: unknown, expected: unknown, message: string) {
  if (actual !== expected) throw new Error(`${message}: ${actual}`);
}

Deno.test("one shared backlog window governs VDC, Dependent Depot, and FG STO dispatches", () => {
  equal(DISPATCH_BACKLOG_GRACE_PERIOD_END, "2026-12-20", "published cutoff");
  equal(isDispatchBacklogGracePeriodOpen("2026-12-20"), true, "cutoff day remains available");
  equal(isDispatchBacklogGracePeriodOpen("2026-12-21"), false, "Today-2 rule resumes the next day");
  equal(canUseDependentDepotBacklogTallyDate("DEPENDENT_DEPOT", "2026-12-20"), true, "Depot follows the shared window");
  equal(canUseDependentDepotBacklogTallyDate(" dependent_depot ", "2026-12-20"), true, "dispatch type is normalized");
  equal(canUseDependentDepotBacklogTallyDate("DEPENDENT_DEPOT", "2026-12-21"), false, "Depot window also expires");
  equal(canUseDependentDepotBacklogTallyDate("DEPENDENT_DIRECT", "2026-12-20"), false, "other dispatch types remain unchanged");
  equal(canUseDependentDepotBacklogTallyDate(null, "2026-12-20"), false, "missing type never receives the exception");
  equal(canUseFgStoBacklogTallyDate(true, "2026-12-20"), true, "FG STO follows the shared window");
  equal(canUseFgStoBacklogTallyDate(true, "2026-12-21"), false, "FG STO window also expires");
  equal(canUseFgStoBacklogTallyDate(false, "2026-12-20"), false, "ordinary STO remains unchanged");
});

Deno.test("Dependent Direct accepts a Tally Invoice Date from Today-2 through Today only", () => {
  equal(isDdTallyDateWithinGrace("DEPENDENT_DIRECT", "2026-12-15", "2026-12-17"), true, "Today-2 accepted");
  equal(isDdTallyDateWithinGrace("DEPENDENT_DIRECT", "2026-12-17", "2026-12-17"), true, "today accepted");
  equal(isDdTallyDateWithinGrace("DEPENDENT_DIRECT", "2026-12-14", "2026-12-17"), false, "Today-3 rejected");
  equal(isDdTallyDateWithinGrace("DEPENDENT_DIRECT", "2026-12-18", "2026-12-17"), false, "future rejected");
  equal(isDdTallyDateWithinGrace("DEPENDENT_DEPOT", "2026-12-16", "2026-12-17"), false, "other types unchanged");
});
