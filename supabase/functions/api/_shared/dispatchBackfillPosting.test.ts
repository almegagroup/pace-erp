import {
  DISPATCH_BACKLOG_GRACE_PERIOD_END,
  canUseBacklogTallyDate,
  isDdDispatchDateWithinGrace,
  isDispatchBacklogGracePeriodOpen,
  tallyDateBlockReason,
  isDdTallyDateWithinGrace,
} from "./dispatchBacklogWindow.ts";

function equal(actual: unknown, expected: unknown, message: string) {
  if (actual !== expected) throw new Error(`${message}: ${actual}`);
}

Deno.test("one shared backlog window governs VDC, Dependent Depot, and FG STO dispatches", () => {
  equal(DISPATCH_BACKLOG_GRACE_PERIOD_END, "2026-12-31", "published cutoff");
  equal(isDispatchBacklogGracePeriodOpen("2026-12-31"), true, "cutoff day remains available");
  equal(isDispatchBacklogGracePeriodOpen("2027-01-01"), false, "Today-2 rule resumes the next day");
  equal(canUseBacklogTallyDate("2026-12-31"), true, "every dispatch type follows the shared window");
  equal(canUseBacklogTallyDate("2027-01-01"), false, "same day rule resumes the next day");
});

Deno.test("Dependent Direct accepts a Tally Invoice Date from Today-2 through Today only", () => {
  equal(isDdTallyDateWithinGrace("DEPENDENT_DIRECT", "2026-12-15", "2026-12-17"), true, "Today-2 accepted");
  equal(isDdTallyDateWithinGrace("DEPENDENT_DIRECT", "2026-12-17", "2026-12-17"), true, "today accepted");
  equal(isDdTallyDateWithinGrace("DEPENDENT_DIRECT", "2026-12-14", "2026-12-17"), false, "Today-3 rejected");
  equal(isDdTallyDateWithinGrace("DEPENDENT_DIRECT", "2026-12-18", "2026-12-17"), false, "future rejected");
  equal(isDdTallyDateWithinGrace("DEPENDENT_DEPOT", "2026-12-16", "2026-12-17"), false, "other types unchanged");
});

Deno.test("DD Dispatch Date: free back date to the 31st, then 2 days only", () => {
  equal(isDdDispatchDateWithinGrace("2026-12-01", "2026-12-31"), true, "window open");
  equal(isDdDispatchDateWithinGrace("2027-01-01", "2027-01-03"), true, "1st posts on the 3rd");
  equal(isDdDispatchDateWithinGrace("2027-01-01", "2027-01-04"), false, "1st does not post on the 4th");
  equal(isDdDispatchDateWithinGrace("2026-12-24", "2026-12-23"), false, "future rejected");
});

Deno.test("Tally date block reason follows the posting rules", () => {
  equal(tallyDateBlockReason("2026-12-10", "2026-12-23", true, null), null, "backlog window");
  equal(tallyDateBlockReason("2026-12-21", "2026-12-23", false, "2026-12-21"), null, "DD 2 day grace");
  equal(tallyDateBlockReason("2026-12-20", "2026-12-23", false, "2026-12-21") !== null, true, "too old for DD");
  equal(tallyDateBlockReason("2026-12-22", "2026-12-23", false, null) !== null, true, "same day rule");
  equal(tallyDateBlockReason("2026-12-24", "2026-12-23", true, null) !== null, true, "future blocked");
});
