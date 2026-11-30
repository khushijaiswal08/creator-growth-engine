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

test("posts: a post counts on the day it went up, or the day it was added when that is not known", async () => {
  const { postDay, postInRange, postsInRangeWhere } = await import("@/lib/performance-stats");
  const lastMonth = resolvePeriod("last-month", undefined, undefined, NOW);
  const thisMonth = resolvePeriod("this-month", undefined, undefined, NOW);
  const posted = new Date(lastMonth.from.getTime() + 3 * 86_400_000);
  const added = new Date(thisMonth.from.getTime() + 2 * 86_400_000);
  const late = { postedAt: posted, createdAt: added };
  assert.equal(postDay(late).getTime(), posted.getTime());
  assert.ok(postInRange(late, lastMonth), "posted last month, added this month: counts last month");
  assert.ok(!postInRange(late, thisMonth), "and not this month");
  const undated = { postedAt: null, createdAt: added };
  assert.ok(postInRange(undated, thisMonth), "no post date: counts on the day it was added");
  assert.ok(!postInRange(undated, lastMonth));
  assert.ok(postInRange({ postedAt: thisMonth.from, createdAt: added }, thisMonth), "the first instant is inside");
  assert.ok(!postInRange({ postedAt: thisMonth.to, createdAt: added }, thisMonth), "the end is outside");
  const where = postsInRangeWhere(thisMonth);
  assert.deepEqual(where, {
    OR: [{ postedAt: { gte: thisMonth.from, lt: thisMonth.to } }, { postedAt: null, createdAt: { gte: thisMonth.from, lt: thisMonth.to } }],
  });
});

test("content rate: counted per creator, posted over posted plus No content", async () => {
  const { contentRateOfCreators } = await import("@/lib/performance-stats");
  // A creator with two posts counts once.
  assert.deepEqual(contentRateOfCreators(["a", "a", "b", "c"], ["d"]), { posted: 3, noContent: 1, contentRate: 75 });
  // A creator who posted and was also marked No content counts once, as posted.
  assert.deepEqual(contentRateOfCreators(["a"], ["a", "b", "b"]), { posted: 1, noContent: 1, contentRate: 50 });
  assert.deepEqual(contentRateOfCreators([], []), { posted: 0, noContent: 0, contentRate: null });
  assert.deepEqual(contentRateOfCreators([], ["x"]), { posted: 0, noContent: 1, contentRate: 0 });
});

test("trend buckets follow the period: weeks for a month, months for a quarter", async () => {
  const { bucketRanges } = await import("@/lib/performance-stats");
  const month = bucketRanges(resolvePeriod("this-month", undefined, undefined, NOW));
  assert.ok(month.length >= 4 && month.every((bucket) => bucket.unit === "week"));
  const quarter = resolvePeriod("last-quarter", undefined, undefined, NOW);
  const months = bucketRanges(quarter);
  assert.equal(months.length, 3);
  assert.ok(months.every((bucket) => bucket.unit === "month"));
  assert.equal(months[0].from.getTime(), quarter.from.getTime());
  assert.equal(months[2].to.getTime(), quarter.to.getTime());
  for (let index = 1; index < months.length; index += 1) assert.equal(months[index].from.getTime(), months[index - 1].to.getTime(), "no gaps");
});

test("performance labels say what they count", async () => {
  const { FIGURE_LABELS } = await import("@/lib/performance-stats");
  assert.equal(FIGURE_LABELS.giftsOrdered, "Gift picked by creator");
  assert.equal(FIGURE_LABELS.posted, "Creators who posted");
  assert.equal(new Set(Object.values(FIGURE_LABELS)).size, Object.keys(FIGURE_LABELS).length, "every label is different, so CSV headers are too");
});

test("report status: unmatched ad group names come out of the stored import list, once each", async () => {
  const { unmatchedAdGroupNames } = await import("@/lib/report-status");
  assert.deepEqual(unmatchedAdGroupNames(null), []);
  assert.deepEqual(unmatchedAdGroupNames({ adGroup: "x" }), []);
  assert.deepEqual(
    unmatchedAdGroupNames([
      { adGroup: "Priya reel", campaign: "Creators", clicks: 4, purchases: 0 },
      { adGroup: " Priya reel ", campaign: "Other", clicks: 1, purchases: 0 },
      { adGroup: "", campaign: "Creators", clicks: 0, purchases: 0 },
      { campaign: "no name" },
      "Old style name",
    ]),
    ["Priya reel", "Old style name"],
  );
});

test("report status: tag coverage is tagged over delivered, and nothing when no gift was delivered", async () => {
  const { hasAttribution, tagCoverage } = await import("@/lib/report-status");
  assert.equal(tagCoverage({ deliveredCreators: 0, taggedDelivered: 0 }), null);
  assert.deepEqual(tagCoverage({ deliveredCreators: 12, taggedDelivered: 5 }), { tagged: 5, of: 12, percent: 42 });
  assert.deepEqual(tagCoverage({ deliveredCreators: 2, taggedDelivered: 3 }), { tagged: 2, of: 2, percent: 100 });
  assert.equal(hasAttribution(undefined), false);
  assert.equal(hasAttribution({ attribution: null }), false);
  assert.equal(hasAttribution({ attribution: { periodStart: new Date(), periodEnd: new Date(), uploadedAt: new Date() } }), true);
});
