/**
 * Analytics tests: pure functions behind the report pages (no database).
 *
 *   pnpm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { dayValueInZone, startOfMonthInZone, startOfQuarterInZone, startOfWeekInZone } from "@/lib/format";
import { monthsLater, PERIOD_KEYS, previousPeriod, resolvePeriod } from "@/lib/report-period";

const NOW = new Date("2026-11-30T09:00:00Z");

test("report periods: every choice has a start before its end, in whole days of the app zone", () => {
  for (const key of PERIOD_KEYS) {
    const period = resolvePeriod(key, "2026-09-01", "2026-09-30", NOW);
    assert.ok(period.from < period.to, `${key} starts before it ends`);
    assert.equal(period.key, key);
  }
  assert.equal(resolvePeriod("this-week", undefined, undefined, NOW).from.getTime(), startOfWeekInZone(NOW).getTime());
  assert.equal(resolvePeriod("this-month", undefined, undefined, NOW).from.getTime(), startOfMonthInZone(NOW).getTime());
  assert.equal(resolvePeriod("this-quarter", undefined, undefined, NOW).from.getTime(), startOfQuarterInZone(NOW).getTime());
});

test("report periods: last month and last quarter end where this month and this quarter begin", () => {
  const lastMonth = resolvePeriod("last-month", undefined, undefined, NOW);
  assert.equal(lastMonth.to.getTime(), startOfMonthInZone(NOW).getTime());
  assert.equal(dayValueInZone(lastMonth.from).slice(8), "01");
  const lastQuarter = resolvePeriod("last-quarter", undefined, undefined, NOW);
  assert.equal(lastQuarter.to.getTime(), startOfQuarterInZone(NOW).getTime());
  const thisQuarter = resolvePeriod("this-quarter", undefined, undefined, NOW);
  assert.equal(thisQuarter.to.getTime(), monthsLater(thisQuarter.from, 3).getTime());
  assert.equal(dayValueInZone(thisQuarter.to).slice(8), "01");
});

test("report periods: custom dates include the last day; bad input falls back to this week", () => {
  const custom = resolvePeriod("custom", "2026-09-01", "2026-09-30", NOW);
  assert.equal(dayValueInZone(custom.from), "2026-09-01");
  assert.equal(dayValueInZone(new Date(custom.to.getTime() - 1)), "2026-09-30");
  assert.equal(resolvePeriod("custom", "2026-09-30", "2026-09-01", NOW).key, "this-week", "end before start");
  assert.equal(resolvePeriod("custom", "nonsense", "2026-09-30", NOW).key, "this-week");
  assert.equal(resolvePeriod(undefined, undefined, undefined, NOW).key, "this-week");
});

test("report periods: the previous period has the same length and ends where this one starts", () => {
  const month = resolvePeriod("this-month", undefined, undefined, NOW);
  const before = previousPeriod(month);
  assert.equal(before.to.getTime(), month.from.getTime());
  assert.equal(before.to.getTime() - before.from.getTime(), month.to.getTime() - month.from.getTime());
});

test("performance-stats still hands out the same period helpers", async () => {
  const stats = await import("@/lib/performance-stats");
  assert.equal(stats.resolvePeriod, resolvePeriod);
  assert.equal(stats.previousPeriod, previousPeriod);
  assert.equal(stats.PERIOD_KEYS, PERIOD_KEYS);
});
