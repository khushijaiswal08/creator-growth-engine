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

test("gift value: the price saved at approval counts, not today's price", async () => {
  const { giftValue, giftValueUsd } = await import("@/lib/gift-value");
  const gift = { status: "approved" as const, quantity: 2, product: { price: 99 }, lines: [{ quantity: 2, approved: true, unitPriceUsd: 20, product: { price: 99 } }] };
  assert.deepEqual(giftValue(gift), { usd: 40, currentPrice: false, unpriced: 0 }, "2 x the saved $20, never the new $99");
  // A Prisma Decimal works like a number.
  assert.equal(giftValueUsd({ ...gift, lines: [{ ...gift.lines[0], unitPriceUsd: { toNumber: () => 12.5 } }] }), 25);
});

test("gift value: an item not approved is left out; an undecided or older line counts at today's price, flagged", async () => {
  const { giftValue } = await import("@/lib/gift-value");
  const value = giftValue({
    quantity: 1,
    product: { price: 50 },
    lines: [
      { quantity: 1, approved: false, unitPriceUsd: 50, product: { price: 50 } },
      { quantity: 2, approved: true, unitPriceUsd: 20, product: { price: 25 } },
      { quantity: 1, approved: null, unitPriceUsd: null, product: { price: 10 } },
    ],
  });
  assert.deepEqual(value, { usd: 50, currentPrice: true, unpriced: 0 }, "2 x 20 saved + 1 x 10 today, never the $50 runner");
});

test("gift value: an old-style gift with no item rows counts its one product once; cancelled counts nothing", async () => {
  const { giftValue, giftsValue } = await import("@/lib/gift-value");
  assert.deepEqual(giftValue({ quantity: 3, product: { price: 10 } }), { usd: 30, currentPrice: true, unpriced: 0 });
  assert.deepEqual(giftValue({ quantity: 3, product: { price: 10 }, lines: [] }), { usd: 30, currentPrice: true, unpriced: 0 });
  assert.deepEqual(giftValue({ status: "cancelled", quantity: 3, product: { price: 10 } }), { usd: null, currentPrice: false, unpriced: 0 });
  assert.deepEqual(giftValue({ quantity: 1, product: { price: null } }), { usd: null, currentPrice: false, unpriced: 1 });
  const total = giftsValue([
    { quantity: 1, product: { price: 0.1 }, lines: [{ quantity: 3, approved: true, unitPriceUsd: 0.1, product: { price: 0.1 } }] },
    { quantity: 1, product: { price: 0.2 }, lines: [{ quantity: 1, approved: true, unitPriceUsd: 0.2, product: { price: 0.2 } }] },
    { status: "cancelled", quantity: 5, product: { price: 100 } },
  ]);
  assert.deepEqual(total, { usd: 0.5, currentPrice: false, unpriced: 0 }, "added in cents, so no 0.30000000000000004");
  assert.deepEqual(giftsValue([]), { usd: null, currentPrice: false, unpriced: 0 });
});

test("gift value: the old gifts.ts helper is the same rule", async () => {
  const gifts = await import("@/lib/gifts");
  const value = await import("@/lib/gift-value");
  assert.equal(gifts.giftValueUsd, value.giftValueUsd);
});

test("sales per $ gifted: one decimal, and nothing without gifts or sales", async () => {
  const { salesPerGiftDollar, GIFT_VALUE_LABEL } = await import("@/lib/gift-value");
  assert.equal(salesPerGiftDollar(310, 100), 3.1);
  assert.equal(salesPerGiftDollar(0, 100), 0);
  assert.equal(salesPerGiftDollar(310, 0), null);
  assert.equal(salesPerGiftDollar(null, 100), null);
  assert.equal(salesPerGiftDollar(310, null), null);
  assert.equal(GIFT_VALUE_LABEL, "Amazon price, not our cost");
});

test("full months inside a period: only whole calendar months of the app zone", async () => {
  const { fullMonthsInside } = await import("@/lib/report-period");
  const quarter = resolvePeriod("last-quarter", undefined, undefined, NOW);
  assert.deepEqual(fullMonthsInside(quarter).map((month) => month.key), ["2026-07", "2026-08", "2026-09"]);
  const lastMonth = resolvePeriod("last-month", undefined, undefined, NOW);
  assert.deepEqual(fullMonthsInside(lastMonth).map((month) => month.key), ["2026-10"]);
  assert.deepEqual(fullMonthsInside(resolvePeriod("this-week", undefined, undefined, NOW)), []);
  // 15 Sep to 31 Oct holds only October whole.
  assert.deepEqual(fullMonthsInside(resolvePeriod("custom", "2026-09-15", "2026-10-31", NOW)).map((month) => month.key), ["2026-10"]);
});

test("money row: creator link share of brand sales, and gifts counted by the day they were shipped", async () => {
  const { giftsSentWhere, linkShareOfBrand } = await import("@/lib/performance-stats");
  assert.equal(linkShareOfBrand(250, 10_000), 2.5);
  assert.equal(linkShareOfBrand(250, null), null);
  assert.equal(linkShareOfBrand(250, 0), null);
  const range = { from: new Date("2026-10-01T00:00:00Z"), to: new Date("2026-11-01T00:00:00Z") };
  const where = giftsSentWhere(range);
  assert.deepEqual(where.status, { not: "cancelled" });
  assert.deepEqual(where.OR, [{ shippedAt: { gte: range.from, lt: range.to } }, { shippedAt: null, deliveredAt: { gte: range.from, lt: range.to } }]);
});

test("creator card chart: Attribution sales spread over calendar months, months on the app clock", async () => {
  const { linkSalesByMonth, monthlySeries, seriesMonthKeys } = await import("@/lib/creator-card");
  const day = (text: string) => new Date(`${text}T00:00:00Z`);
  const sales = linkSalesByMonth(
    [
      { periodStart: day("2026-10-10"), periodEnd: day("2026-10-10"), productSales: 40 },
      // 30 Oct to 2 Nov: two days in each month.
      { periodStart: day("2026-10-30"), periodEnd: day("2026-11-02"), productSales: 100 },
      { periodStart: day("2026-01-01"), periodEnd: day("2026-01-31"), productSales: 999 },
    ],
    ["2026-10", "2026-11"],
  );
  assert.deepEqual([...sales], [["2026-10", 90], ["2026-11", 50]]);
  const keys = seriesMonthKeys(6, NOW);
  assert.equal(keys.length, 6);
  assert.equal(keys[5], dayValueInZone(NOW).slice(0, 7));
  const months = monthlySeries([{ at: NOW, kind: "post", salesUsd: 7 }], 6, NOW, new Map([[keys[5], 12]]));
  assert.deepEqual(months.map((point) => point.month), keys);
  assert.deepEqual([months[5].salesUsd, months[5].linkSalesUsd, months[4].linkSalesUsd], [7, 12, 0], "typed-in and link sales sit side by side");
});

test("Amazon sales page: creator totals equal their creator-by-product rows, weeks add up to the period", async () => {
  const { groupAttribution, creatorProductKey, isAllZero, EMPTY_TOTALS } = await import("@/lib/amazon-stats");
  const day = (text: string) => new Date(`${text}T00:00:00Z`);
  const stat = (start: string, end: string, influencerId: string, asin: string | null, clicks: number, purchases: number, sales: number, bonus: number | null = null) => ({
    periodStart: day(start),
    periodEnd: day(end),
    influencerId,
    asin,
    clicks,
    detailPageViews: clicks,
    addToCarts: purchases,
    purchases,
    unitsSold: purchases,
    productSales: sales as never,
    brandReferralBonus: bonus as never,
  });
  const rows = [
    stat("2026-11-03", "2026-11-03", "maya", "B0TABLE001", 20, 2, 60, 6),
    stat("2026-11-10", "2026-11-10", "maya", null, 5, 1, 30),
    stat("2026-11-11", "2026-11-11", "maya", "b0table001", 4, 1, 25),
    stat("2026-11-12", "2026-11-12", "noor", "B0NAPKIN01", 10, 3, 90),
    // Before the period: left out.
    stat("2026-10-20", "2026-10-20", "noor", "B0NAPKIN01", 99, 9, 999),
  ];
  const weeks = [
    { from: day("2026-11-01"), to: day("2026-11-08") },
    { from: day("2026-11-08"), to: day("2026-11-15") },
    { from: day("2026-11-15"), to: day("2026-12-01") },
  ];
  const grouped = groupAttribution(rows, day("2026-11-01"), day("2026-12-01"), weeks);
  assert.deepEqual([grouped.totals.clicks, grouped.totals.purchases, grouped.totals.productSales, grouped.totals.brandReferralBonus], [39, 7, 205, 6]);
  const maya = grouped.byInfluencer.get("maya")!;
  const mayaProducts = [...grouped.byInfluencerAsin].filter(([key]) => key.startsWith("maya|")).map(([, totals]) => totals);
  assert.equal(mayaProducts.length, 2, "a Store page link and one product (the ASIN matched whatever its case)");
  assert.equal(mayaProducts.reduce((sum, totals) => sum + totals.productSales, 0), maya.productSales);
  assert.equal(mayaProducts.reduce((sum, totals) => sum + totals.purchases, 0), maya.purchases);
  assert.equal(grouped.byInfluencerAsin.get(creatorProductKey("maya", null))?.productSales, 30, "Store page");
  assert.equal(grouped.byInfluencer.get("maya")?.brandReferralBonus, 6);
  assert.equal(grouped.byInfluencer.get("noor")?.brandReferralBonus, null, "no bonus in the file stays unknown, not $0");
  assert.deepEqual(grouped.buckets, [{ purchases: 2, productSales: 60 }, { purchases: 5, productSales: 145 }, { purchases: 0, productSales: 0 }]);
  assert.equal(grouped.buckets.reduce((sum, bucket) => sum + bucket.productSales, 0), grouped.totals.productSales);
  // A summary row over two weeks is spread over them.
  const spread = groupAttribution([stat("2026-11-01", "2026-11-14", "maya", null, 14, 14, 140)], day("2026-11-01"), day("2026-12-01"), weeks);
  assert.deepEqual(spread.buckets.map((bucket) => bucket.purchases), [7, 7, 0]);
  assert.equal(isAllZero(EMPTY_TOTALS), true);
  assert.equal(isAllZero({ ...EMPTY_TOTALS, clicks: 1 }), false);
});

test("Amazon sales page: units by child ASIN count only uploaded months, and the creator-link share compares like with like", async () => {
  const { asinTable, creatorLinkShare, monthsTouching } = await import("@/lib/amazon-stats");
  assert.equal(creatorLinkShare(25, 200), 12.5);
  assert.equal(creatorLinkShare(25, 0), null);
  assert.equal(creatorLinkShare(25, null), null);
  const months = [new Date("2026-10-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z")];
  const table = asinTable(months, [true, false], [
    { asin: "B0TABLE001", sku: "TC-1", product: null, title: "Tablecloth", units: [10, 0], sessions: [100, null], linkUnits: [2, 3], sales: [400, 0], linkSales: [80, 120] },
    { asin: "B0NAPKIN01", sku: "NP-1", product: null, title: "Napkins", units: [4, 0], sessions: [40, null], linkUnits: [0, 0], sales: [100, 0], linkSales: [0, 0] },
  ]);
  assert.deepEqual(table.rows.map((row) => row.asin), ["B0TABLE001", "B0NAPKIN01"], "most units first");
  assert.deepEqual([table.rows[0].salesUsd, table.rows[0].linkSalesUsd, table.rows[0].share], [400, 80, 20], "November is not uploaded, so its link sales stay out of the share");
  assert.equal(table.rows[1].share, 0);
  assert.deepEqual([table.totals.units, table.totals.salesUsd, table.totals.linkSalesUsd, table.totals.share], [[14, 0], 500, 80, 16]);
  // The months a period touches, as Business Report months.
  const keys = (period: { from: Date; to: Date }) => monthsTouching(period).map((month) => month.toISOString().slice(0, 7));
  assert.deepEqual(keys(resolvePeriod("this-week", undefined, undefined, NOW)), ["2026-11", "2026-12"], "a week across a month end touches both months");
  assert.deepEqual(keys(resolvePeriod("last-quarter", undefined, undefined, NOW)), ["2026-07", "2026-08", "2026-09"]);
  assert.deepEqual(keys(resolvePeriod("this-month", undefined, undefined, NOW)), ["2026-11"]);
});

test("report periods: the trend and Amazon buckets come from the shared helper", async () => {
  const shared = await import("@/lib/report-period");
  const stats = await import("@/lib/performance-stats");
  assert.equal(stats.bucketRanges, shared.bucketRanges);
});

test("ranking: the periods are whole days on the app clock, and all time has no edges", async () => {
  const { rankingRange, RANKING_PERIOD_KEYS } = await import("@/lib/ranking");
  assert.deepEqual(RANKING_PERIOD_KEYS, ["all", "90-days", "this-quarter"]);
  assert.equal(rankingRange(undefined, NOW).range, null);
  assert.equal(rankingRange("nonsense", NOW).key, "all");
  const ninety = rankingRange("90-days", NOW).range!;
  assert.equal(dayValueInZone(ninety.from), "2026-09-02", "today and the 89 days before it");
  assert.equal(dayValueInZone(new Date(ninety.to.getTime() - 1)), dayValueInZone(NOW), "up to the end of today");
  assert.equal(rankingRange("this-quarter", NOW).range!.from.getTime(), startOfQuarterInZone(NOW).getTime());
});

test("ranking: gifts count by the day they were sent and posts by the day they went up", async () => {
  const { giftInPeriod, giftSentDay, postInPeriod } = await import("@/lib/ranking");
  const range = { from: new Date("2026-10-01T00:00:00Z"), to: new Date("2026-11-01T00:00:00Z") };
  const october = new Date("2026-10-10T00:00:00Z");
  const august = new Date("2026-08-10T00:00:00Z");
  assert.equal(giftSentDay({ shippedAt: null, deliveredAt: october }), october, "delivered with no ship date counts on delivery");
  assert.equal(giftInPeriod({ shippedAt: october, deliveredAt: null }, range), true);
  assert.equal(giftInPeriod({ shippedAt: null, deliveredAt: null }, range), false, "not sent yet: not in a period");
  assert.equal(giftInPeriod({ shippedAt: null, deliveredAt: null }, null), true, "but counts for all time");
  assert.equal(postInPeriod({ postedAt: august, createdAt: october }, range), false, "went up in August, added in October: August");
  assert.equal(postInPeriod({ postedAt: null, createdAt: october }, range), true, "no posted day: the day it was added");
});

test("ranking: the last post uses the day it went up, falling back to the day it was added", async () => {
  const { lastPostDay } = await import("@/lib/track-record");
  const posts = [
    { postedAt: new Date("2026-08-01T00:00:00Z"), createdAt: new Date("2026-11-20T00:00:00Z") },
    { postedAt: null, createdAt: new Date("2026-10-05T00:00:00Z") },
  ];
  assert.equal(lastPostDay(posts)?.toISOString().slice(0, 10), "2026-10-05");
  assert.equal(lastPostDay([]), null);
});

test("ranking: money stays brand by brand, and the most link sales come first under the new sort", async () => {
  const { moneyByBrand, sortRanking, topOf } = await import("@/lib/ranking");
  const gift = (price: number) => ({ quantity: 1, product: { price }, lines: [] });
  const both = moneyByBrand(
    [
      { brandId: "ridhi", gift: gift(40) },
      { brandId: "cotton-print-club", gift: gift(20) },
    ],
    new Map([
      ["ridhi", { purchases: 3, productSales: 120 }],
      ["cotton-print-club", { purchases: 1, productSales: 10 }],
    ]),
  );
  assert.deepEqual(
    both.map((entry) => [entry.brandId, entry.giftUsd, entry.orders, entry.salesUsd, entry.perDollar]),
    [
      ["ridhi", 40, 3, 120, 3],
      ["cotton-print-club", 20, 1, 10, 0.5],
    ],
    "one line per brand, never added",
  );
  assert.equal(topOf(both, (entry) => entry.salesUsd), 120, "sorting uses the biggest single brand, not the sum");
  const untagged = moneyByBrand([{ brandId: "ridhi", gift: gift(40) }], new Map());
  assert.deepEqual([untagged[0].tracked, untagged[0].perDollar], [false, null], "no tracking link: no sales per $ (not $0)");

  const base = { content: 1, rate: 50, followers: 1000, engagement: 1, gifts: 1, gmv: null, tier: null, lastCollaboration: null, added: new Date("2026-10-01T00:00:00Z") };
  const rows = [
    { ...base, id: "low", money: moneyByBrand([{ brandId: "ridhi", gift: gift(10) }], new Map([["ridhi", { purchases: 1, productSales: 30 }]])) },
    { ...base, id: "none", content: 9, money: [] },
    { ...base, id: "top", money: moneyByBrand([{ brandId: "ridhi", gift: gift(100) }], new Map([["ridhi", { purchases: 5, productSales: 200 }]])) },
  ];
  assert.deepEqual(sortRanking([...rows], "links").map((row) => row.id), ["top", "low", "none"]);
  assert.deepEqual(sortRanking([...rows], "perDollar").map((row) => row.id), ["low", "top", "none"], "$3 per $1 beats $2 per $1");
  // Review fix (30 Nov): "Reverse order" puts the weakest real sellers first; creators with no link stay at the end.
  assert.deepEqual(sortRanking([...rows], "links", true).map((row) => row.id), ["low", "top", "none"]);
});

test("ranking: the address bar choices round-trip, and the own-sales sort no longer claims the old sheet", async () => {
  const { rankingParams, rankingQuery, SORTS } = await import("@/lib/ranking");
  const choice = rankingParams({ sort: "perDollar", period: "90-days", dir: "asc", min: "5000", q: " Jane ", page: "2" });
  assert.deepEqual([choice.sort, choice.period, choice.reversed, choice.minFollowers, choice.q, choice.page], ["perDollar", "90-days", true, 5000, "jane", 2]);
  assert.deepEqual(rankingParams(rankingQuery(choice) as Record<string, string | undefined>), choice);
  assert.equal(rankingParams({ sort: "bogus", period: "bogus" }).sort, "posts");
  assert.equal(rankingQuery(rankingParams({})).period, undefined, "all time is the default, left out of the address");
  // Review fix (30 Nov): the figure is editable with an "as of" date since step 9, so the label no longer names the October sheet.
  assert.equal(SORTS.gmv, "Creator's own Amazon sales per month");
});

test("by product: a multi-item gift credits each product, a not-approved item counts nothing, posts count after the gift arrived", async () => {
  const { productRows, median } = await import("@/lib/product-stats");
  const product = (id: string, brandId = "A", price: number | null = 20, asin: string | null = `B0${id}`) => ({ id, brandId, sku: `SKU-${id}`, title: "Tablecloth", color: "Sage", size: "60 in", asin, price });
  const cloth = product("1");
  const runner = product("2", "A", 10);
  const napkin = product("3");
  const other = product("9", "B");
  const day = (text: string) => new Date(`${text}T12:00:00Z`);
  const gifts = [
    // Creator c1: two products and one item a person did not approve.
    {
      campaignCreatorId: "c1",
      status: "delivered" as const,
      quantity: 1,
      shippedAt: day("2026-11-02"),
      deliveredAt: day("2026-11-05"),
      product: cloth,
      lines: [
        { quantity: 2, approved: true, unitPriceUsd: 25, product: cloth },
        { quantity: 1, approved: null, unitPriceUsd: null, product: runner },
        { quantity: 4, approved: false, unitPriceUsd: 5, product: napkin },
      ],
    },
    // Creator c2: an old-style gift with no item rows, shipped only.
    { campaignCreatorId: "c2", status: "shipped" as const, quantity: 3, shippedAt: day("2026-11-10"), deliveredAt: null, product: cloth, lines: [] },
    // Another brand's product never shows in brand A's table.
    { campaignCreatorId: "c3", status: "delivered" as const, quantity: 1, shippedAt: day("2026-11-03"), deliveredAt: day("2026-11-04"), product: other, lines: [] },
  ];
  const posts = [
    { campaignCreatorId: "c1", postedAt: day("2026-11-01"), createdAt: day("2026-11-01") }, // before the gift arrived: not counted
    { campaignCreatorId: "c1", postedAt: day("2026-11-12"), createdAt: day("2026-11-12") },
    { campaignCreatorId: "c1", postedAt: day("2026-11-20"), createdAt: day("2026-11-20") },
    { campaignCreatorId: "c3", postedAt: day("2026-11-06"), createdAt: day("2026-11-06") },
  ];
  const rows = productRows(gifts, posts, "A");
  assert.deepEqual(rows.map((row) => row.product.id), ["1", "2"], "the not-approved napkins and brand B's product are left out");
  const [first, second] = rows;
  assert.equal(first.unitsGifted, 5, "2 on the item line plus 3 on the old-style gift");
  assert.equal(first.creatorsGifted, 2);
  assert.equal(first.creatorsPosted, 1, "c1 posted after delivery; c2 has not posted");
  assert.equal(first.contentRate, 50);
  assert.equal(first.medianDaysToPost, 7, "5 Nov delivered, first post after it on 12 Nov");
  assert.equal(first.giftValueUsd, 2 * 25 + 3 * 20, "saved price on the line, today's price on the old gift");
  assert.equal(first.currentPrice, true);
  assert.equal(second.unitsGifted, 1, "an undecided item counts");
  assert.equal(second.creatorsPosted, 1, "the same post is credited to every product in the gift");
  assert.equal(second.giftValueUsd, 10);
  assert.equal(productRows([{ ...gifts[1], status: "cancelled" as const }], [], "A").length, 0, "a cancelled gift counts nothing");
  assert.equal(median([]), null);
  assert.equal(median([9, 1, 4]), 4);
  assert.equal(median([1, 2, 4, 8]), 3);
});

test("Creator Connections: the match suggests by name or handle, best first, and never decides", async () => {
  const { nameKey, suggestMatches } = await import("@/lib/creator-connections");
  assert.equal(nameKey("Priya's Home Finds!"), "priyashomefinds");
  assert.equal(nameKey("@Chloé.Décor"), "chloedecor");
  const creators = [
    { influencerId: "a", name: "Priya Sharma", handles: ["priyashomefinds"] },
    { influencerId: "b", name: "Priya Home", handles: ["priya_home"] },
    { influencerId: "c", name: "Mira Patel", handles: ["mira.makes"] },
    { influencerId: "d", name: "Priya's Home Finds", handles: [] },
  ];
  const found = suggestMatches("Priya's Home Finds", creators);
  assert.deepEqual(found.map((match) => match.influencerId), ["d", "a", "b"], "same name, then same handle, then part of the name");
  assert.equal(found[0].reason, "Same name");
  assert.match(found[1].reason, /Same handle \(@priyashomefinds\)/);
  assert.deepEqual(suggestMatches("Mira", creators).map((match) => match.influencerId), ["c"]);
  assert.deepEqual(suggestMatches("Nobody Here", creators), [], "no look-alike, no suggestion");
  assert.deepEqual(suggestMatches("x", creators), [], "one letter is too little to match on");
  assert.equal(suggestMatches("Priya", creators, 2).length, 2, "the list is capped");
});

test("Creator Connections: typed figures are read strictly; empty stays empty, never 0", async () => {
  const { parseUsdField, parseWholeField, plainDayFromField } = await import("@/lib/creator-connections");
  assert.equal(parseWholeField(""), null);
  assert.equal(parseWholeField("1,204"), 1204);
  assert.equal(parseWholeField("2.5"), "bad");
  assert.equal(parseWholeField("-3"), "bad");
  assert.equal(parseUsdField(" $1,204.50 "), 1204.5);
  assert.equal(parseUsdField("96"), 96);
  assert.equal(parseUsdField("9.999"), "bad");
  assert.equal(parseUsdField("abc"), "bad");
  assert.equal(parseUsdField(undefined), null);
  assert.equal(plainDayFromField("2026-11-03", NOW)?.toISOString(), "2026-11-03T00:00:00.000Z");
  assert.equal(plainDayFromField("2026-02-30", NOW), null, "not a real day");
  assert.equal(plainDayFromField("2026-12-25", NOW), null, "not in the future");
});

test("Creator Connections: totals stay per brand, keep untyped figures empty and never touch Attribution", async () => {
  const { connectionsTotals, monthSpan, totalsByBrand } = await import("@/lib/creator-connections");
  const oct = new Date("2026-10-01T00:00:00Z");
  const nov = new Date("2026-11-01T00:00:00Z");
  const rows = [
    { brandId: "ridhi", month: oct, clicks: 100, orders: 3, salesUsd: 90.1, commissionUsd: 9.01 },
    { brandId: "ridhi", month: nov, clicks: null, orders: 2, salesUsd: 60.2, commissionUsd: null },
    { brandId: "cotton-print-club", month: nov, clicks: 50, orders: 1, salesUsd: 25, commissionUsd: 2.5 },
  ];
  const byBrand = totalsByBrand(rows);
  assert.deepEqual(byBrand.map((entry) => entry.brandId), ["ridhi", "cotton-print-club"], "one line per brand, in the portal's order");
  const ridhi = byBrand[0].totals;
  assert.deepEqual([ridhi.rows, ridhi.clicks, ridhi.orders, ridhi.salesUsd, ridhi.commissionUsd], [2, 100, 5, 150.3, 9.01]);
  assert.equal(byBrand[1].totals.salesUsd, 25, "the other brand's sales are not added in");
  const empty = connectionsTotals([{ month: nov, clicks: null, orders: null, salesUsd: null, commissionUsd: null }]);
  assert.deepEqual([empty.clicks, empty.orders, empty.salesUsd, empty.commissionUsd], [null, null, null, null], "nothing typed is not $0");
  assert.equal(monthSpan(ridhi.months), "2 months, Oct 2026 to Nov 2026");
  assert.equal(monthSpan([nov]), "Nov 2026");
  // The creator card's Sales figure is built from Attribution and hand-logged post sales only.
  const { readFileSync } = await import("node:fs");
  const card = readFileSync("src/lib/creator-card-data.ts", "utf8");
  const salesLine = card.split(/\r?\n/).find((line) => line.trim().startsWith("salesUsd: Math.round("));
  assert.ok(salesLine && !/connection/i.test(salesLine), "Creator Connections never feeds the card's Sales figure");
});

test("weekly email: Attribution coverage counts each day of the week once, across overlapping files", async () => {
  const { daysCovered } = await import("@/lib/report-status");
  const day = (text: string) => new Date(`${text}T00:00:00Z`);
  const from = day("2026-11-23");
  const to = day("2026-11-30");
  assert.deepEqual(daysCovered([], from, to), { covered: 0, days: 7 });
  assert.deepEqual(daysCovered([{ periodStart: day("2026-11-01"), periodEnd: day("2026-11-30") }], from, to), { covered: 7, days: 7 });
  assert.deepEqual(daysCovered([{ periodStart: day("2026-11-20"), periodEnd: day("2026-11-25") }, { periodStart: day("2026-11-24"), periodEnd: day("2026-11-26") }], from, to), { covered: 4, days: 7 });
  assert.deepEqual(daysCovered([{ periodStart: day("2026-11-30"), periodEnd: day("2026-12-05") }], from, to), { covered: 0, days: 7 }, "a file starting the day after the week covers none of it");
});

test("weekly email: changes against the week before, the Amazon line, and the report link", async () => {
  const { amazonLine, changeText, rateText, reportLink } = await import("@/lib/weekly-summary");
  assert.equal(changeText(5, 2), "(3 more than the week before)");
  assert.equal(changeText(1, 4), "(3 fewer than the week before)");
  assert.equal(changeText(2, 2), "(same as the week before)");
  assert.equal(rateText(40, 50), "40% (10 points down on the week before)");
  assert.equal(rateText(40, null), "40%");
  assert.match(rateText(null, 20), /^–/);
  assert.match(amazonLine({ covered: 0, days: 7 }), /no Attribution report covers last week/);
  const full = amazonLine({ covered: 7, days: 7, orders: 5, salesUsd: 230.4, before: { orders: 3, salesUsd: 190 } });
  assert.match(full, /5 orders, \$230 in sales/);
  assert.match(full, /week before: 3 orders, \$190; sales \$40 more than the week before/);
  assert.doesNotMatch(full, /covers/);
  const part = amazonLine({ covered: 3, days: 7, orders: 1, salesUsd: 20, before: null });
  assert.match(part, /1 order, \$20/);
  assert.match(part, /covers 3 of the 7 days/);
  assert.match(part, /no comparison/);
  const week = resolvePeriod("last-week", undefined, undefined, NOW);
  const link = reportLink("https://example.test/", "ridhi", week);
  assert.equal(link, `https://example.test/reports/performance?period=custom&from=${dayValueInZone(week.from)}&to=${dayValueInZone(new Date(week.to.getTime() - 1))}&brand=ridhi`);
  // The link opens exactly the week the email counted, whenever it is clicked.
  const params = new URL(link).searchParams;
  const opened = resolvePeriod(params.get("period") ?? undefined, params.get("from") ?? undefined, params.get("to") ?? undefined, new Date("2027-02-01T09:00:00Z"));
  assert.equal(opened.from.getTime(), week.from.getTime());
  assert.equal(opened.to.getTime(), week.to.getTime());
});

test("waiting for content: oldest first, delivery or ship date, sent items only, grouped by person", async () => {
  const { uploadLinkState, waitingByPerson, waitingRows } = await import("@/lib/outreach-stats");
  assert.equal(uploadLinkState({ uploadSentAt: null, uploadOpenedAt: null, files: 0 }), "not sent");
  assert.equal(uploadLinkState({ uploadSentAt: NOW, uploadOpenedAt: null, files: 0 }), "sent, not opened");
  assert.equal(uploadLinkState({ uploadSentAt: NOW, uploadOpenedAt: NOW, files: 0 }), "opened, nothing sent");
  assert.equal(uploadLinkState({ uploadSentAt: NOW, uploadOpenedAt: NOW, files: 2 }), "files received, no post link");

  const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
  const base = { followUpsSent: 0, contentDueAt: null, uploadSentAt: null, uploadOpenedAt: null, campaign: { name: "Demo" }, _count: { contentAssets: 0 } };
  const rows = waitingRows(
    [
      {
        ...base,
        id: "cc-new",
        status: "content_expected",
        ownerId: "u-yahika",
        influencer: { id: "i-new", name: "Newer" },
        contentDueAt: daysAgo(1),
        giftOrders: [{ shippedAt: daysAgo(6), deliveredAt: daysAgo(3), product: { title: "Mirror line" }, lines: [{ approved: true, product: { title: "Cushion" } }, { approved: false, product: { title: "Not sent" } }, { approved: null, product: { title: "Runner" } }] }],
      },
      { ...base, id: "cc-old", status: "no_content", ownerId: "u-aditi", influencer: { id: "i-old", name: "Older" }, giftOrders: [{ shippedAt: daysAgo(40), deliveredAt: daysAgo(35), product: { title: "Quilt" }, lines: [] }] },
      { ...base, id: "cc-ship", status: "product_shipped", ownerId: null, influencer: { id: "i-ship", name: "Shipped" }, giftOrders: [{ shippedAt: daysAgo(10), deliveredAt: null, product: { title: "Napkins" }, lines: [] }] },
      { ...base, id: "cc-none", status: "agreed", ownerId: "u-aditi", influencer: { id: "i-none", name: "Nothing yet" }, giftOrders: [{ shippedAt: null, deliveredAt: null, product: { title: "x" }, lines: [] }] },
    ],
    NOW,
  );
  assert.deepEqual(rows.map((row) => row.name), ["Older", "Shipped", "Newer"], "oldest first; a gift neither shipped nor delivered is not waiting");
  const newer = rows.find((row) => row.name === "Newer")!;
  assert.deepEqual(newer.products, ["Cushion", "Runner"], "items not approved are left out; lines win over the gift's own product");
  assert.equal(newer.daysSince, 3);
  assert.equal(newer.deliveryConfirmed, true);
  assert.equal(newer.overdue, true);
  const shipped = rows.find((row) => row.name === "Shipped")!;
  assert.equal(shipped.deliveryConfirmed, false);
  assert.equal(shipped.daysSince, 10);
  assert.equal(rows.find((row) => row.name === "Older")!.closedNoContent, true);

  const groups = waitingByPerson(rows, [
    { id: "u-yahika", name: "Yahika" },
    { id: "u-aditi", name: "Aditi" },
  ]);
  assert.deepEqual(groups.map((group) => group.name), ["Aditi", "Yahika", "Nobody owns these"]);
  assert.deepEqual(groups[2].rows.map((row) => row.name), ["Shipped"]);
});

test("review fixes: link sales are unknown (not $0) for a period no Attribution file reaches", async () => {
  const { amazonCsvCells, linkSalesGap, linkSalesKnown, linkSalesState, partialCoverageNote } = await import("@/lib/report-status");
  assert.equal(linkSalesState(false, { covered: 7, days: 7 }), "no_file");
  assert.equal(linkSalesState(true, { covered: 0, days: 30 }), "not_covered", "an October file does not cover November");
  assert.equal(linkSalesState(true, { covered: 12, days: 30 }), "partly_covered");
  assert.equal(linkSalesState(true, { covered: 30, days: 30 }), "covered");
  assert.equal(linkSalesKnown("not_covered"), false);
  assert.equal(linkSalesKnown("partly_covered"), true);
  assert.equal(linkSalesGap("not_covered"), "No Attribution report covers this period yet");
  assert.equal(linkSalesGap("covered"), null);
  assert.equal(partialCoverageNote({ covered: 12, days: 30 }), "The uploaded Attribution reports cover 12 of the 30 days");
  assert.equal(partialCoverageNote({ covered: 30, days: 30 }), null);
  const totals = { purchases: 3, unitsSold: 4, productSales: 99 };
  assert.deepEqual(amazonCsvCells("covered", totals), [3, 4, "99.00"]);
  assert.deepEqual(amazonCsvCells("no_file", totals), ["no Attribution report uploaded", "", ""], "never 0 for no file");
  assert.deepEqual(amazonCsvCells("not_covered", totals), ["no Attribution report covers this period", "", ""]);
});

test("review fixes: sales per $ gifted is null, not $0.00, when no file covers the period", async () => {
  const { taggedPerDollar } = await import("@/lib/performance-stats");
  assert.equal(taggedPerDollar(2, 0, 50, { covered: 0 }), null, "sales unknown");
  assert.equal(taggedPerDollar(0, 0, 50, { covered: 7 }), null, "no tagged creator");
  assert.equal(taggedPerDollar(2, 150, 50, { covered: 7 }), 3);
  assert.equal(taggedPerDollar(2, 0, 50, { covered: 7 }), 0, "a covered period with no sales really is $0");
});

test("review fixes: only gifts that went out carry value, whatever the period", async () => {
  const { giftWentOut } = await import("@/lib/gift-value");
  const day = new Date("2026-11-10T00:00:00Z");
  assert.equal(giftWentOut({ status: "needs_approval", shippedAt: null, deliveredAt: null }), false, "waiting for approval: items may still be turned down");
  assert.equal(giftWentOut({ status: "approved", shippedAt: null, deliveredAt: null }), false);
  assert.equal(giftWentOut({ status: "ordered", shippedAt: null, deliveredAt: null }), false);
  assert.equal(giftWentOut({ status: "shipped", shippedAt: day, deliveredAt: null }), true);
  assert.equal(giftWentOut({ status: "delivered", shippedAt: null, deliveredAt: null }), true, "an old delivered gift with no dates on file");
  assert.equal(giftWentOut({ status: "cancelled", shippedAt: day, deliveredAt: null }), false, "cancelled after it shipped");
});

test("review fixes: Reverse order keeps creators with no figure at the end for every money sort", async () => {
  const { moneyByBrand, sortRanking } = await import("@/lib/ranking");
  const gift = (price: number) => ({ quantity: 1, product: { price }, lines: [] });
  const base = { content: 1, rate: null as number | null, followers: 1000, engagement: 1, gifts: 1, gmv: null as number | null, tier: null, lastCollaboration: null, added: new Date("2026-10-01T00:00:00Z") };
  const rows = [
    { ...base, id: "blank-a", money: [] },
    { ...base, id: "small", rate: 20, gmv: 100, money: moneyByBrand([{ brandId: "ridhi", gift: gift(10) }], new Map([["ridhi", { purchases: 1, productSales: 5 }]])) },
    { ...base, id: "blank-b", content: 5, money: [] },
    { ...base, id: "big", rate: 90, gmv: 900, money: moneyByBrand([{ brandId: "ridhi", gift: gift(10) }], new Map([["ridhi", { purchases: 9, productSales: 90 }]])) },
  ];
  for (const sort of ["links", "perDollar", "gmv", "rate"] as const) {
    const ids = sortRanking([...rows], sort, true).map((row) => row.id);
    assert.deepEqual(ids.slice(0, 2), ["small", "big"], `${sort}: weakest real figure first`);
    assert.deepEqual(ids.slice(2).sort(), ["blank-a", "blank-b"], `${sort}: blanks last`);
  }
  assert.deepEqual(sortRanking([...rows], "links").map((row) => row.id).slice(0, 2), ["big", "small"], "the normal order is unchanged");
});

test("review fixes: Business Report months skip the month still running and name the ones missing", async () => {
  const { businessMonthsFor } = await import("@/lib/product-stats");
  const month = (key: string) => new Date(`${key}-01T00:00:00Z`);
  const quarter = [month("2026-10"), month("2026-11"), month("2026-12")];
  assert.deepEqual(businessMonthsFor(quarter, new Set(["2026-10"]), NOW), { reported: ["2026-10"], missing: [], notOver: ["2026-11", "2026-12"] });
  assert.deepEqual(businessMonthsFor([month("2026-11")], new Set(), NOW), { reported: [], missing: [], notOver: ["2026-11"] }, "this month cannot have a report yet");
  assert.deepEqual(businessMonthsFor([month("2026-09"), month("2026-10")], new Set(["2026-10"]), NOW), { reported: ["2026-10"], missing: ["2026-09"], notOver: [] }, "a partly uploaded period names the gap");
});

test("review fixes: the Waiting for content cap keeps the longest waiting by gift arrival, not by last update", async () => {
  const { longestWaitingIds, waitingArrival } = await import("@/lib/outreach-stats");
  const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
  assert.equal(waitingArrival([{ shippedAt: daysAgo(9), deliveredAt: null }, { shippedAt: daysAgo(20), deliveredAt: daysAgo(15) }])?.getTime(), daysAgo(15).getTime(), "a delivery date wins over ship dates");
  assert.equal(waitingArrival([{ shippedAt: null, deliveredAt: null }]), null);
  const creators = [
    { id: "recent", giftOrders: [{ shippedAt: daysAgo(2), deliveredAt: null }] },
    { id: "long-ago-touched-yesterday", giftOrders: [{ shippedAt: daysAgo(60), deliveredAt: daysAgo(55) }] },
    { id: "middle", giftOrders: [{ shippedAt: daysAgo(20), deliveredAt: null }] },
    { id: "not-sent", giftOrders: [{ shippedAt: null, deliveredAt: null }] },
  ];
  assert.deepEqual(longestWaitingIds(creators, 2), ["long-ago-touched-yesterday", "middle"]);
});

/* ---------- Creator ranking: Filter and Sort dropdowns (3 Dec) ---------- */

type TestRow = import("@/lib/ranking").RankingRow;
function rankingRow(id: string, extra: Partial<TestRow> = {}): TestRow {
  return {
    id,
    name: id,
    location: null,
    profiles: [{ id: `${id}-ig`, platform: "instagram", handle: id.toLowerCase(), followers: 1000, engagementRate: null, country: null, bio: null }],
    followers: 1000,
    engagement: 0,
    gifts: 0,
    giftsEver: 0,
    content: 0,
    contentEver: 0,
    postsEver: 0,
    rate: null,
    record: null,
    grade: "new",
    tier: null,
    gmv: null,
    gmvAsOf: null,
    money: [],
    lastCollaboration: null,
    added: new Date("2026-01-05T12:00:00Z"),
    us: false,
    hasEmail: false,
    doNotContact: false,
    campaigns: [],
    ...extra,
  };
}

test("ranking filters: lists read from commas or repeated keys, unknown values are dropped, and the address round-trips", async () => {
  const { rankingParams, rankingQuery } = await import("@/lib/ranking");
  const choice = rankingParams({ grade: "good,star,bogus", tier: ["Silver", "gold,none"], stage: "content-in,talking", platform: "youtube,instagram", us: "0", max: "50000", min: "10000", owner: "abc123", campaign: "c_1", posted: "yes", rate: "half", gifts: "two", last: "never", added: "30-days", gmv: "recent", links: "sold", email: "yes", dnc: "hide", deal: "gifted", warmth: "hot" });
  assert.deepEqual(choice.grade, ["star", "good"], "fixed order, unknown dropped");
  assert.deepEqual(choice.tier, ["gold", "silver", "none"], "tiers in the portal's order, extras last");
  assert.deepEqual(choice.stage, ["talking", "content-in"]);
  assert.deepEqual(choice.platform, ["instagram", "youtube"]);
  assert.equal(choice.us, "no");
  assert.deepEqual([choice.minFollowers, choice.maxFollowers], [10000, 50000]);
  const query = rankingQuery(choice);
  assert.equal(query.tier, "gold,silver,none", "lists are comma-joined so the CSV route keeps every value");
  assert.equal(query.us, "0");
  assert.deepEqual(rankingParams(query), choice, "a copied link opens the same view");
  // Old links keep working.
  const old = rankingParams({ tier: "gold", us: "1", min: "5000", worked: "yes" });
  assert.deepEqual([old.tier, old.us, old.minFollowers, old.maxFollowers, old.worked], [["gold"], "yes", 5000, null, "yes"]);
  // Defaults stay out of the address.
  assert.deepEqual(Object.values(rankingQuery(rankingParams({}))).filter(Boolean), []);
  assert.equal(rankingParams({ owner: "<script>", campaign: "a b" }).owner, "", "ids that are not ids are ignored");
  assert.equal(rankingParams({ owner: "none" }).owner, "none");
});

test("ranking filters: every campaign status sits in exactly one Stage group", async () => {
  const { STAGES, STAGE_KEYS } = await import("@/lib/ranking");
  const { CREATOR_STATUSES } = await import("@/lib/status");
  const seen: string[] = STAGE_KEYS.flatMap((key) => [...STAGES[key].statuses]);
  assert.equal(seen.length, new Set(seen).size, "no status in two groups");
  assert.deepEqual([...seen].sort(), [...CREATOR_STATUSES].sort(), "every status has a group");
});

test("ranking filters: AND between filters, OR inside a ticked list", async () => {
  const { matchesFilters, rankingParams } = await import("@/lib/ranking");
  const now = new Date("2026-12-03T09:00:00Z");
  const match = (row: TestRow, params: Record<string, string>) => matchesFilters(row, rankingParams(params), now);
  const star = rankingRow("Star", { grade: "star", giftsEver: 2, gifts: 2, contentEver: 2, content: 2, rate: 100, tier: "Gold", hasEmail: true, us: true });
  const risky = rankingRow("Risky", { grade: "risky", giftsEver: 1, gifts: 1, rate: 0 });
  const fresh = rankingRow("Fresh");
  assert.equal(match(star, { grade: "star,good" }), true);
  assert.equal(match(risky, { grade: "star,good" }), false);
  assert.equal(match(star, { grade: "star", email: "yes", us: "1", tier: "gold" }), true, "several filters at once");
  assert.equal(match(star, { grade: "star", email: "no" }), false, "AND: one miss is enough");
  // Posted for us goes by all-time content, whatever the period.
  assert.equal(match(rankingRow("p", { contentEver: 3, content: 0 }), { posted: "yes" }), true);
  assert.equal(match(risky, { posted: "no" }), true, "gifted, no content yet");
  assert.equal(match(fresh, { posted: "no" }), false, "never gifted is not 'gifted, no content'");
  // Content rate bands only match creators with a rate.
  assert.equal(match(star, { rate: "full" }), true);
  assert.equal(match(risky, { rate: "low" }), true);
  assert.equal(match(fresh, { rate: "low" }), false);
  assert.equal(match(fresh, { rate: "none" }), true);
  assert.equal(match(star, { gifts: "two" }), true);
  assert.equal(match(fresh, { gifts: "none" }), true);
  // Tiers: named ones, any tier, no tier.
  assert.equal(match(star, { tier: "silver,any" }), true);
  assert.equal(match(fresh, { tier: "any" }), false);
  assert.equal(match(fresh, { tier: "gold,none" }), true);
  assert.equal(match(star, { tier: "none" }), false);
  // Followers: bands fill From and To; no figure is left out once a size is chosen.
  const big = rankingRow("Big", { followers: 60_000 });
  const blank = rankingRow("Blank", { followers: 0 });
  assert.equal(match(big, { min: "50000", max: "100000" }), true);
  assert.equal(match(big, { max: "9999" }), false);
  assert.equal(match(blank, { max: "9999" }), false, "no follower figure");
  assert.equal(match(blank, {}), true, "but listed when no size is chosen");
  // Platform.
  const youtube = rankingRow("Yt", { profiles: [{ id: "y", platform: "youtube", handle: "yt", followers: 1, engagementRate: null, country: null, bio: null }] });
  assert.equal(match(youtube, { platform: "instagram,youtube" }), true);
  assert.equal(match(youtube, { platform: "instagram" }), false);
  // Search: name, handle or bio.
  assert.equal(match(rankingRow("Maya", { profiles: [{ id: "m", platform: "instagram", handle: "maya.home", followers: 1, engagementRate: null, country: null, bio: "Rug lover" }] }), { q: "rug" }), true);
});

test("ranking filters: dates count whole days on the team clock; sheet-only history counts as Never", async () => {
  const { matchesFilters, rankingParams, daysAgo } = await import("@/lib/ranking");
  const now = new Date("2026-12-03T09:00:00Z");
  const ago = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  assert.equal(daysAgo(ago(10), now), 10);
  const match = (row: TestRow, params: Record<string, string>) => matchesFilters(row, rankingParams(params), now);
  const recent = rankingRow("recent", { lastCollaboration: ago(10), added: ago(5) });
  const old = rankingRow("old", { lastCollaboration: ago(300), added: ago(200) });
  const never = rankingRow("never");
  assert.equal(match(recent, { last: "30-days" }), true);
  assert.equal(match(old, { last: "30-days" }), false);
  assert.equal(match(old, { last: "older" }), true);
  assert.equal(match(recent, { last: "older" }), false);
  assert.equal(match(never, { last: "never" }), true);
  assert.equal(match(never, { last: "6-months" }), false);
  assert.equal(match(recent, { added: "30-days" }), true);
  assert.equal(match(old, { added: "90-days" }), false);
  // Own Amazon sales "checked lately" needs an as-of date; old-sheet figures have none.
  assert.equal(match(rankingRow("g", { gmv: 500, gmvAsOf: ago(20) }), { gmv: "recent" }), true);
  assert.equal(match(rankingRow("g", { gmv: 500, gmvAsOf: null }), { gmv: "recent" }), false);
  assert.equal(match(rankingRow("g", { gmv: 500, gmvAsOf: null }), { gmv: "yes" }), true);
  assert.equal(match(rankingRow("g"), { gmv: "none" }), true);
});

test("ranking filters: link sales are judged brand by brand, campaign filters read only the creator's campaigns in view", async () => {
  const { matchesFilters, moneyByBrand, rankingParams } = await import("@/lib/ranking");
  const now = new Date("2026-12-03T09:00:00Z");
  const match = (row: TestRow, params: Record<string, string>) => matchesFilters(row, rankingParams(params), now);
  const tracked = rankingRow("t", { money: moneyByBrand([], new Map([["ridhi", { purchases: 0, productSales: 0 }]])) });
  const sold = rankingRow("s", { money: moneyByBrand([], new Map([["cotton-print-club", { purchases: 2, productSales: 40 }]])) });
  const giftOnly = rankingRow("g", { money: moneyByBrand([{ brandId: "ridhi", gift: { quantity: 1, product: { price: 20 }, lines: [] } }], new Map()) });
  assert.equal(match(tracked, { links: "tracked" }), true);
  assert.equal(match(tracked, { links: "sold" }), false, "a link with figures but no sale");
  assert.equal(match(sold, { links: "sold" }), true);
  assert.equal(match(giftOnly, { links: "none" }), true, "a gift without a tracking link has no tracking figures");

  const placed = rankingRow("p", {
    campaigns: [
      { campaignId: "camp-a", status: "content_posted", ownerId: "aditi", deal: "gifted", warmth: "hot" },
      { campaignId: "camp-b", status: "no_reply", ownerId: null, deal: null, warmth: null },
    ],
  });
  const loose = rankingRow("l", { campaigns: [{ campaignId: "camp-b", status: "contacted", ownerId: null, deal: null, warmth: null }] });
  assert.equal(match(placed, { stage: "content-in" }), true, "any campaign at a ticked stage");
  assert.equal(match(placed, { stage: "waiting,said-no" }), false);
  assert.equal(match(loose, { stage: "waiting" }), true);
  assert.equal(match(placed, { owner: "aditi" }), true);
  assert.equal(match(placed, { owner: "none" }), true, "camp-b has nobody assigned");
  assert.equal(match(placed, { owner: "none", campaign: "camp-a" }), false, "but camp-a has an owner");
  assert.equal(match(loose, { owner: "none" }), true);
  assert.equal(match(placed, { campaign: "camp-a" }), true);
  assert.equal(match(loose, { campaign: "camp-a" }), false);
  assert.equal(match(rankingRow("x"), { campaign: "other-brand-campaign" }), false, "an id from outside the view matches nobody");
  assert.equal(match(placed, { deal: "gifted" }), true);
  assert.equal(match(loose, { deal: "none" }), true);
  assert.equal(match(placed, { warmth: "hot" }), true);
  assert.equal(match(loose, { warmth: "none" }), true);
  assert.equal(match(rankingRow("d", { doNotContact: true }), { dnc: "hide" }), false);
  assert.equal(match(rankingRow("d", { doNotContact: true }), { dnc: "only" }), true);
  assert.equal(match(rankingRow("d"), { dnc: "only" }), false);
});

test("ranking sorts: blanks go last in both orders, and the new sorts order as promised", async () => {
  const { sortRanking } = await import("@/lib/ranking");
  const ids = (rows: TestRow[]) => rows.map((row) => row.id);
  const followers = [rankingRow("none", { followers: 0 }), rankingRow("small", { followers: 500 }), rankingRow("big", { followers: 90_000 })];
  assert.deepEqual(ids(sortRanking([...followers], "followers")), ["big", "small", "none"]);
  assert.deepEqual(ids(sortRanking([...followers], "followers", true)), ["small", "big", "none"], "no figure stays last when reversed");
  const recent = [rankingRow("never"), rankingRow("old", { lastCollaboration: new Date("2026-01-01T00:00:00Z") }), rankingRow("new", { lastCollaboration: new Date("2026-11-01T00:00:00Z") })];
  assert.deepEqual(ids(sortRanking([...recent], "recent", true)), ["old", "new", "never"]);
  const content = [rankingRow("stranger"), rankingRow("zero", { giftsEver: 1 }), rankingRow("two", { giftsEver: 1, content: 2 })];
  assert.deepEqual(ids(sortRanking([...content], "posts", true)), ["zero", "two", "stranger"], "a real 0 sorts as 0; never gifted goes last");
  assert.deepEqual(ids(sortRanking([...content], "gifts")).at(-1), "stranger");
  const grades = [rankingRow("risky", { grade: "risky" }), rankingRow("new", { grade: "new" }), rankingRow("star", { grade: "star" }), rankingRow("mixed", { grade: "mixed" })];
  assert.deepEqual(ids(sortRanking([...grades], "grade")), ["star", "mixed", "new", "risky"]);
  const tiers = [rankingRow("none"), rankingRow("silver", { tier: "Silver" }), rankingRow("platinum", { tier: "platinum" }), rankingRow("gold-low", { tier: "Gold", gmv: 10 }), rankingRow("gold-high", { tier: "Gold", gmv: 900 })];
  assert.deepEqual(ids(sortRanking([...tiers], "tier")), ["platinum", "gold-high", "gold-low", "silver", "none"], "ties broken by own Amazon sales");
  assert.deepEqual(ids(sortRanking([...tiers], "tier", true)), ["silver", "gold-low", "gold-high", "platinum", "none"]);
  const names = [rankingRow("bea"), rankingRow("Alma"), rankingRow("carl")];
  assert.deepEqual(ids(sortRanking([...names], "name")), ["Alma", "bea", "carl"]);
  assert.deepEqual(ids(sortRanking([...names], "name", true)), ["carl", "bea", "Alma"]);
});

test("ranking sorts: gift value uses the biggest single brand, never a sum, and blanks go last", async () => {
  const { moneyByBrand, sortRanking } = await import("@/lib/ranking");
  const gift = (price: number) => ({ quantity: 1, product: { price }, lines: [] });
  const both = rankingRow("both", { money: moneyByBrand([{ brandId: "ridhi", gift: gift(30) }, { brandId: "cotton-print-club", gift: gift(30) }], new Map()) });
  const one = rankingRow("one", { money: moneyByBrand([{ brandId: "ridhi", gift: gift(50) }], new Map()) });
  const none = rankingRow("none");
  assert.deepEqual(sortRanking([none, both, one], "giftValue").map((row) => row.id), ["one", "both", "none"], "$50 in one brand beats $30 + $30");
});

test("ranking sorts: the menu lists every sort once, and the order words fit the sort", async () => {
  const { SORT_GROUPS, SORT_KEYS, sortOrderWords } = await import("@/lib/ranking");
  const listed = SORT_GROUPS.flatMap((group) => group.keys);
  assert.deepEqual([...listed].sort(), [...SORT_KEYS].sort());
  assert.equal(listed.length, new Set(listed).size);
  assert.equal(sortOrderWords("followers").normal, "High to low (top to bottom)");
  assert.equal(sortOrderWords("followers").reversed, "Low to high (bottom to top)");
  assert.equal(sortOrderWords("added").normal, "Newest first");
  assert.equal(sortOrderWords("name").reversed, "Z to A");
});

test("ranking chips: plain words, each removes one value, Clear all keeps the sort", async () => {
  const { activeFilterCount, clearedParams, filterChips, followerBand, rankingParams, rankingQuery } = await import("@/lib/ranking");
  const choice = rankingParams({ sort: "followers", dir: "asc", period: "90-days", worked: "yes", grade: "star,good", min: "10000", max: "49999", tier: "gold", us: "1", email: "yes", stage: "content-in", owner: "u1", campaign: "c1", q: "rug" });
  const names = { owners: [{ id: "u1", name: "Aditi" }], campaigns: [{ id: "c1", name: "Past Outreach 2025-26" }] };
  const chips = filterChips(choice, names);
  assert.deepEqual(
    chips.map((chip) => chip.label),
    ["Last 90 days", "Worked with before", "Rachna says: Star", "Rachna says: Good bet", "10K to 50K followers", "Amazon: Gold", "In the US", "Has email", "Stage: Content in", "Owner: Aditi", "Campaign: Past Outreach 2025-26", "Search: rug"],
  );
  const withoutStar = chips.find((chip) => chip.label === "Rachna says: Star")!.without;
  assert.deepEqual(withoutStar.grade, ["good"], "removing one grade keeps the other");
  assert.equal(withoutStar.sort, "followers");
  assert.equal(activeFilterCount(choice), 9, "search and period are not counted; From and To count once");
  const cleared = rankingQuery(clearedParams(choice));
  assert.deepEqual(Object.entries(cleared).filter((entry) => entry[1]), [["sort", "followers"], ["dir", "asc"]]);
  assert.equal(followerBand(5000, null), "custom", "an old min=5000 link shows as Custom");
  assert.equal(followerBand(100_000, null), "100k-plus");
  assert.equal(filterChips(rankingParams({ owner: "someone-else" }), names)[0].label, "Owner: not in this view");
});

test("ranking panel: only choices with something behind them, and the links filter waits for an Attribution file", async () => {
  const { filterPanel, rankingParams } = await import("@/lib/ranking");
  const context = { tiers: ["gold", "platinum"], platforms: ["instagram" as const], owners: [{ id: "u1", name: "Aditi" }], campaigns: [{ id: "c1", name: "Ridhi outreach" }], linksAvailable: false };
  const groups = filterPanel(rankingParams({ tier: "gold" }), context);
  const controls = groups.flatMap((group) => group.controls);
  const byParam = (param: string) => controls.find((control) => control.kind !== "followers" && control.param === param);
  assert.equal(byParam("platform"), undefined, "one platform in view: no platform choice");
  const tier = byParam("tier");
  assert.ok(tier && tier.kind === "checks");
  assert.deepEqual(tier.options.map((option) => option.value), ["platinum", "gold", "any", "none"]);
  assert.deepEqual(tier.values, ["gold"]);
  const links = byParam("links");
  assert.ok(links && links.kind === "select");
  assert.equal(links.disabledNote, "Needs an Amazon Attribution file");
  const owner = byParam("owner");
  assert.ok(owner && owner.kind === "select");
  assert.deepEqual(owner.options.map((option) => option.label), ["Anyone (default)", "Aditi", "Nobody assigned"], "only owners in view");
  const withTwo = filterPanel(rankingParams({}), { ...context, platforms: ["instagram", "youtube"], linksAvailable: true });
  assert.ok(withTwo.flatMap((group) => group.controls).some((control) => control.kind === "checks" && control.param === "platform"));
  assert.deepEqual(groups.map((group) => group.title), ["Period", "Track record with us", "Size", "Amazon and sales", "Where they are and how to reach them", "Where they stand in our campaigns"]);
});

/* ---------- Creator ranking review fixes (3 Dec) ---------- */

test("ranking filters: stage, owner, campaign, deal and reply mood must all match in the same campaign", async () => {
  const { matchesFilters, rankingParams } = await import("@/lib/ranking");
  const now = new Date("2026-12-03T09:00:00Z");
  const match = (row: TestRow, params: Record<string, string>) => matchesFilters(row, rankingParams(params), now);
  const split = rankingRow("split", {
    campaigns: [
      { campaignId: "camp-a", status: "replied", ownerId: "yahika", deal: "gifted", warmth: "hot" },
      { campaignId: "camp-b", status: "no_content", ownerId: "aditi", deal: null, warmth: null },
    ],
  });
  assert.equal(match(split, { campaign: "camp-b", stage: "talking", owner: "yahika" }), false, "no single campaign is B, Talking and Yahika's");
  assert.equal(match(split, { campaign: "camp-a", stage: "talking", owner: "yahika" }), true);
  assert.equal(match(split, { stage: "on-the-way", owner: "aditi" }), false, "Aditi's campaign is not at Gift on its way");
  assert.equal(match(split, { stage: "no-content", owner: "aditi" }), true);
  assert.equal(match(split, { deal: "gifted", warmth: "hot", campaign: "camp-a" }), true);
  assert.equal(match(split, { deal: "gifted", campaign: "camp-b" }), false);
  assert.equal(match(split, { deal: "none", owner: "yahika" }), false, "Yahika's campaign has a deal");
  assert.equal(match(split, { warmth: "none", stage: "no-content" }), true);
  assert.equal(match(rankingRow("nowhere"), { stage: "talking" }), false, "no campaign, no stage");
  assert.equal(match(rankingRow("nowhere"), {}), true, "no campaign filter, everyone listed");
});

test("ranking filters: follower bands do not overlap, and a band named by a form sent without JavaScript fills From and To", async () => {
  const { FOLLOWER_BANDS, followerBand, matchesFilters, rankingParams } = await import("@/lib/ranking");
  const now = new Date("2026-12-03T09:00:00Z");
  const bandsFor = (followers: number) =>
    (Object.keys(FOLLOWER_BANDS) as (keyof typeof FOLLOWER_BANDS)[]).filter((key) => {
      const band = FOLLOWER_BANDS[key];
      return matchesFilters(rankingRow("x", { followers }), rankingParams({ min: String(band.min), ...(band.max !== null ? { max: String(band.max) } : {}) }), now);
    });
  assert.deepEqual(bandsFor(9_999), ["under-10k"]);
  assert.deepEqual(bandsFor(10_000), ["10k-50k"]);
  assert.deepEqual(bandsFor(50_000), ["50k-100k"], "exactly 50,000 is in one band only");
  assert.deepEqual(bandsFor(99_999), ["50k-100k"]);
  assert.deepEqual(bandsFor(100_000), ["100k-plus"], "exactly 100,000 is in one band only");
  assert.equal(followerBand(10_000, 49_999), "10k-50k");
  const fromBand = rankingParams({ band: "50k-100k" });
  assert.deepEqual([fromBand.minFollowers, fromBand.maxFollowers], [50_000, 99_999]);
  const plus = rankingParams({ band: "100k-plus" });
  assert.deepEqual([plus.minFollowers, plus.maxFollowers], [100_000, null]);
  const typed = rankingParams({ band: "custom", min: "2000", max: "" });
  assert.deepEqual([typed.minFollowers, typed.maxFollowers], [2000, null], "typed numbers win; Custom is not a band");
  assert.deepEqual([rankingParams({ band: "bogus" }).minFollowers, rankingParams({ band: "bogus" }).maxFollowers], [0, null]);
});

test("ranking gifts: only gifts that went out count, for every gift filter and Last worked with", async () => {
  const { rankingGifts, rankingRange } = await import("@/lib/ranking");
  const day = (text: string) => new Date(`${text}T12:00:00Z`);
  const waiting = { status: "needs_approval" as const, shippedAt: null, deliveredAt: null, createdAt: day("2026-12-01") };
  const shipped = { status: "shipped" as const, shippedAt: day("2026-06-01"), deliveredAt: null, createdAt: day("2026-05-30") };
  const deliveredOnly = { status: "delivered" as const, shippedAt: null, deliveredAt: day("2026-07-10"), createdAt: day("2026-07-01") };
  const onlyWaiting = rankingGifts([waiting], null);
  assert.deepEqual([onlyWaiting.ever, onlyWaiting.counted.length, onlyWaiting.lastSent], [0, 0, null], "a gift waiting for approval is not worked with");
  const both = rankingGifts([waiting, shipped, deliveredOnly], null);
  assert.equal(both.ever, 2);
  assert.equal(both.counted.length, 2);
  assert.equal(both.lastSent?.toISOString(), day("2026-07-10").toISOString(), "the delivered day when no ship day is known");
  const recent = rankingGifts([waiting, shipped, deliveredOnly], rankingRange("90-days", day("2026-08-01")).range);
  assert.deepEqual([recent.ever, recent.counted.length], [2, 2]);
  const later = rankingGifts([shipped], rankingRange("90-days", day("2026-12-03")).range);
  assert.deepEqual([later.ever, later.counted.length], [1, 0], "ever ignores the period, counted does not");
});

/* ---------- Creators list: Filter and Sort dropdowns (3 Dec) ---------- */

test("creators list: the address round-trips, defaults stay out, and the list keeps its own search, archive and page", async () => {
  const { creatorsParams, creatorsQuery } = await import("@/lib/creators-list");
  const empty = creatorsParams({});
  assert.deepEqual([empty.sort, empty.reversed, empty.archived, empty.q, empty.page], ["name", false, false, "", 1]);
  assert.deepEqual(Object.values(creatorsQuery(empty)).filter(Boolean), [], "defaults stay out of the address");
  const choice = creatorsParams({ q: "  Maya Home ", archived: "1", page: "3", sort: "sales", dir: "asc", grade: "star", tier: "gold", stage: "talking", period: "90-days", min: "10000" });
  assert.equal(choice.q, "Maya Home", "the search is kept as typed (trimmed), not lowercased");
  assert.equal(choice.filters.q, "", "the ranking's own name/handle/bio search is not used");
  assert.equal(choice.filters.period, "all", "the list has no period: its figures are all time");
  assert.deepEqual([choice.sort, choice.reversed, choice.archived, choice.page], ["sales", true, true, 3]);
  const query = creatorsQuery(choice);
  assert.equal(query.period, undefined);
  assert.deepEqual([query.q, query.archived, query.page, query.sort, query.dir, query.grade, query.tier, query.stage, query.min], ["Maya Home", "1", "3", "sales", "asc", "star", "gold", "talking", "10000"]);
  assert.deepEqual(creatorsParams(query), choice, "a copied link opens the same view");
  assert.equal(creatorsParams({ sort: "posts" }).sort, "name", "a ranking-only sort falls back to the name");
  // Old links keep working: ?q=...&archived=1&page=2.
  const old = creatorsParams({ q: "maya", archived: "1", page: "2" });
  assert.deepEqual([old.q, old.archived, old.page], ["maya", true, 2]);
});

test("creators list: database filters stay inside the brand scope, and only ranking figures need the slower path", async () => {
  const { viewed } = await import("@/lib/brand-scope");
  const { creatorsParams, creatorsWhere, needsRankingRows } = await import("@/lib/creators-list");
  const view = viewed({ id: "u1", brandId: "ridhi", viewBrand: null });
  const now = new Date("2026-12-03T09:00:00Z");
  const choice = creatorsParams({ q: "maya", worked: "yes", posted: "no", gifts: "none", stage: "talking", owner: "none", campaign: "c1", deal: "none", warmth: "hot", min: "10000", max: "49999", platform: "youtube", tier: "gold,none", gmv: "recent", email: "yes", added: "30-days" });
  const where = creatorsWhere(view, choice, now);
  const and = (where.AND as object[]) ?? [];
  assert.deepEqual(and[0], view.influencers, "the brand scope comes first");
  assert.deepEqual(and[1], { archived: false });
  // Every campaign relation filter carries the brand's campaign filter, so the other brand never counts.
  let relations = 0;
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "campaigns" && value && typeof value === "object" && node !== view.influencers) {
        const inner = (value as Record<string, { AND?: unknown[] } | undefined>).some;
        if (inner?.AND) {
          relations += 1;
          assert.deepEqual(inner.AND[0], view.creators);
        }
      }
      walk(value);
    }
  };
  walk(where);
  assert.equal(relations, 4, "worked, never gifted, posted and the campaign filters each read campaigns");
  assert.equal(needsRankingRows(choice), false, "all of these are answered by the database");
  for (const extra of [{ grade: "star" }, { rate: "half" }, { gifts: "two" }, { last: "never" }, { links: "sold" }, { us: "1" }, { dnc: "hide" }, { sort: "recent" }]) {
    assert.equal(needsRankingRows(creatorsParams(extra)), true, JSON.stringify(extra));
  }
  for (const extra of [{ sort: "sales" }, { sort: "followers" }, { worked: "no" }, { gifts: "one" }, { email: "no" }, { archived: "1" }]) {
    assert.equal(needsRankingRows(creatorsParams(extra)), false, JSON.stringify(extra));
  }
  // Both brands: no scope filter is added, but the archive choice still is.
  const both = creatorsWhere(viewed({ id: "u2", brandId: null, viewBrand: null }), creatorsParams({ archived: "1" }), now);
  assert.deepEqual(both, { AND: [{}, { archived: true }] });
});

test("creators list: the database day edges match the ranking's whole days on the team clock", async () => {
  const { daysAgo, zoneDayStart, rankingRange } = await import("@/lib/ranking");
  const now = new Date("2026-12-03T09:00:00Z");
  assert.equal(zoneDayStart(-89, now).getTime(), rankingRange("90-days", now).range!.from.getTime(), "the same edge as the ranking's 90 days");
  for (let hours = 0; hours < 24 * 40; hours += 7) {
    const day = new Date(now.getTime() - hours * 60 * 60 * 1000);
    assert.equal(day >= zoneDayStart(-29, now), daysAgo(day, now) < 30, day.toISOString());
  }
});

test("creators list: the own-Amazon-sales date edge matches the ranking's 90 days for a date-only column", async () => {
  const { daysAgo } = await import("@/lib/ranking");
  const { creatorsParams, creatorsWhere, zoneCalendarDay } = await import("@/lib/creators-list");
  const { viewed } = await import("@/lib/brand-scope");
  // Early morning in India (still the day before in UTC) and late evening (already the next day in UTC).
  for (const now of [new Date("2026-12-03T09:00:00Z"), new Date("2026-12-02T20:00:00Z"), new Date("2026-12-03T18:45:00Z")]) {
    const edge = zoneCalendarDay(-89, now);
    assert.equal(edge.getUTCHours() + edge.getUTCMinutes(), 0, "a plain date, so the database's date cast cannot move it");
    // amazonGmvAsOf is stored as a date: UTC midnight of the day.
    for (let back = 80; back <= 100; back++) {
      const day = new Date(edge.getTime() - (back - 89) * 86400000);
      assert.equal(day >= edge, daysAgo(day, now) < 90, `${now.toISOString()} ${day.toISOString()}`);
    }
    const where = creatorsWhere(viewed({ id: "u1", brandId: null, viewBrand: null }), creatorsParams({ gmv: "recent" }), now);
    assert.deepEqual((where.AND as object[])[2], { amazonMonthlyGmvUsd: { not: null }, amazonGmvAsOf: { gte: edge } });
  }
});

test("creators list: every column sorts, blanks go last in both orders, ties go by name", async () => {
  const { CREATOR_SORT_GROUPS, CREATOR_SORT_KEYS, sortCreators } = await import("@/lib/creators-list");
  const listed = CREATOR_SORT_GROUPS.flatMap((group) => group.keys);
  assert.deepEqual([...listed].sort(), [...CREATOR_SORT_KEYS].sort());
  assert.equal(listed.length, new Set(listed).size);
  type Entry = import("@/lib/creators-list").CreatorSortEntry;
  const figures = (extra: Partial<NonNullable<Entry["figures"]>> = {}) => ({ gifts: 0, giftValueUsd: null, content: 0, views: null, clicks: null, orders: null, salesUsd: null, ...extra });
  const entry = (id: string, extra: Partial<Entry> = {}): Entry => ({ id, name: id, added: new Date("2026-01-01T00:00:00Z"), followers: 0, campaigns: 0, lastWorked: null, figures: undefined, ...extra });
  const ids = (rows: Entry[]) => rows.map((row) => row.id);
  const rows = [entry("Cara", { figures: figures({ salesUsd: 10 }) }), entry("abe"), entry("Bo", { figures: figures({ salesUsd: 99 }) }), entry("dee", { figures: figures({ salesUsd: 10 }) })];
  assert.deepEqual(ids(sortCreators([...rows], "sales")), ["Bo", "Cara", "dee", "abe"], "no sales figure goes last; equal sales go A to Z");
  assert.deepEqual(ids(sortCreators([...rows], "sales", true)), ["dee", "Cara", "Bo", "abe"], "and stays last when reversed");
  assert.deepEqual(ids(sortCreators([...rows], "name")), ["abe", "Bo", "Cara", "dee"], "A to Z, whatever the case");
  assert.deepEqual(ids(sortCreators([...rows], "name", true)), ["dee", "Cara", "Bo", "abe"]);
  // Gifts and content show 0, never a dash: a 0 is a real figure.
  const gifts = [entry("none"), entry("two", { figures: figures({ gifts: 2 }) }), entry("zero", { figures: figures() })];
  assert.deepEqual(ids(sortCreators([...gifts], "gifts", true)), ["zero", "none", "two"]);
  // Followers 0 means no figure.
  const size = [entry("blank"), entry("big", { followers: 90_000 }), entry("small", { followers: 900 })];
  assert.deepEqual(ids(sortCreators([...size], "followers", true)), ["small", "big", "blank"]);
  const dates = [entry("never"), entry("old", { lastWorked: new Date("2026-01-01T00:00:00Z") }), entry("new", { lastWorked: new Date("2026-11-01T00:00:00Z") })];
  assert.deepEqual(ids(sortCreators([...dates], "recent")), ["new", "old", "never"]);
  assert.deepEqual(ids(sortCreators([...dates], "recent", true)), ["old", "new", "never"]);
  const added = [entry("jan"), entry("nov", { added: new Date("2026-11-01T00:00:00Z") })];
  assert.deepEqual(ids(sortCreators([...added], "added")), ["nov", "jan"]);
  const camps = [entry("one", { campaigns: 1 }), entry("three", { campaigns: 3 }), entry("zero")];
  assert.deepEqual(ids(sortCreators([...camps], "campaigns")), ["three", "one", "zero"]);
});

test("creators list: Show archived is a filter with a chip, the panel has no period, Clear all keeps the sort", async () => {
  const { creatorsActiveCount, creatorsChips, creatorsCleared, creatorsPanel, creatorsParams, creatorsQuery } = await import("@/lib/creators-list");
  const names = { owners: [{ id: "u1", name: "Aditi" }], campaigns: [{ id: "c1", name: "Ridhi outreach" }] };
  const choice = creatorsParams({ archived: "1", grade: "star", owner: "u1", q: "rug", sort: "views", dir: "asc", page: "4" });
  const chips = creatorsChips(choice, names);
  assert.deepEqual(chips.map((chip) => chip.label), ["Archived creators", "Rachna says: Star", "Owner: Aditi", "Search: rug"]);
  assert.equal(chips[0].without.archived, false);
  assert.deepEqual(chips[1].without.filters.grade, []);
  assert.ok(chips.every((chip) => chip.without.page === 1 && chip.without.sort === "views"), "removing a chip goes back to page 1 and keeps the sort");
  assert.equal(chips[3].without.q, "");
  assert.equal(creatorsActiveCount(choice), 3, "archived counts; the search does not");
  assert.deepEqual(Object.entries(creatorsQuery(creatorsCleared(choice))).filter((entry) => entry[1]), [["sort", "views"], ["dir", "asc"]]);
  const groups = creatorsPanel(choice, { ...names, tiers: [], platforms: ["instagram"], linksAvailable: true });
  assert.deepEqual(groups.map((group) => group.title), ["Show", "Track record with us", "Size", "Amazon and sales", "Where they are and how to reach them", "Where they stand in our campaigns"]);
  const archived = groups[0].controls[0];
  assert.ok(archived.kind === "select" && archived.param === "archived" && archived.value === "1");
  const gifts = groups.flatMap((group) => group.controls).find((control) => control.kind === "select" && control.param === "gifts");
  assert.ok(gifts && gifts.help?.startsWith("Counts gifts that went out"));
  // Email is a yes/no choice only: the panel never carries an address.
  const email = groups.flatMap((group) => group.controls).find((control) => control.kind === "select" && control.param === "email");
  assert.ok(email && email.kind === "select");
  assert.deepEqual(email.options.map((option) => option.value), ["", "yes", "no"]);
});

test("creators list: one A to Z everywhere (the ranking's), and Date added ties go the same way in every view", async () => {
  const { sortCreators } = await import("@/lib/creators-list");
  const { sortRanking } = await import("@/lib/ranking");
  type Entry = import("@/lib/creators-list").CreatorSortEntry;
  const day = new Date("2026-11-01T00:00:00Z");
  const entry = (id: string, name: string, added = day): Entry => ({ id, name, added, followers: 0, campaigns: 0, lastWorked: null, figures: undefined });
  // Names fall back to the handle, so capitals, lower case, punctuation and emoji all turn up.
  const names = ["Zara", "aditi", "_the.home.edit", ".zoe", "Émile", "bea", "🌿 leaf", "Bea"];
  const entries = names.map((name, index) => entry(`id${index}`, name));
  const listOrder = sortCreators([...entries], "name").map((row) => row.name);
  const base = { content: 1, rate: 50, followers: 1000, engagement: 1, gifts: 1, gmv: null, tier: null, money: [], lastCollaboration: null, added: day };
  const rankingOrder = sortRanking(names.map((name) => ({ ...base, name })), "name").map((row) => row.name);
  // Equal names (Bea and bea) may sit either way on the ranking; every other place must match.
  const fold = (list: (string | undefined)[]) => list.map((name) => name?.toLowerCase());
  assert.deepEqual(fold(listOrder), fold(rankingOrder), "the Creators list's A to Z is the ranking's");
  assert.ok(listOrder.indexOf("aditi") < listOrder.indexOf("Zara"), "lower case is not put after every capital");
  // Bea and bea tie: the id decides, the same way in every view.
  assert.deepEqual(sortCreators([entry("b", "bea"), entry("a", "Bea")], "name").map((row) => row.id), ["a", "b"]);
  assert.deepEqual(sortCreators([entry("a", "Bea"), entry("b", "bea")], "name").map((row) => row.id), ["a", "b"]);
  // One import batch shares its Date added: the batch goes A to Z whichever order the rows came in.
  const batch = [entry("3", "Cara"), entry("1", "abe"), entry("2", "Bo"), entry("0", "old", new Date("2026-01-01T00:00:00Z"))];
  assert.deepEqual(sortCreators([...batch], "added").map((row) => row.name), ["abe", "Bo", "Cara", "old"]);
  assert.deepEqual(sortCreators([...batch].reverse(), "added").map((row) => row.name), ["abe", "Bo", "Cara", "old"]);
  assert.deepEqual(sortCreators([...batch], "added", true).map((row) => row.name), ["old", "Cara", "Bo", "abe"]);
});

test("creators list: a page past the end goes to the last page, and the empty message says what narrowed the list", async () => {
  const { CREATORS_PAGE_SIZE, creatorsEmptyKind, creatorsLastPage, creatorsParams } = await import("@/lib/creators-list");
  assert.equal(creatorsLastPage(0), 1);
  assert.equal(creatorsLastPage(1), 1);
  assert.equal(creatorsLastPage(CREATORS_PAGE_SIZE), 1);
  assert.equal(creatorsLastPage(CREATORS_PAGE_SIZE + 1), 2);
  assert.equal(creatorsLastPage(120), 2);
  assert.equal(creatorsEmptyKind(creatorsParams({})), "none");
  assert.equal(creatorsEmptyKind(creatorsParams({ page: "9" })), "none", "an old page number alone is not a filter");
  assert.equal(creatorsEmptyKind(creatorsParams({ q: "zzz" })), "search", "only a search: the search message, not the filters one");
  assert.equal(creatorsEmptyKind(creatorsParams({ q: "zzz", grade: "star" })), "filters");
  assert.equal(creatorsEmptyKind(creatorsParams({ archived: "1" })), "filters");
});

test("creators list: the Show choice is named for what it picks, and the panel's reset is not called Clear all", async () => {
  const { creatorsPanel, creatorsParams } = await import("@/lib/creators-list");
  const groups = creatorsPanel(creatorsParams({}), { owners: [], campaigns: [], tiers: [], platforms: [], linksAvailable: false });
  const show = groups[0].controls[0];
  assert.ok(show.kind === "select");
  assert.equal(show.label, "Which creators");
  assert.deepEqual(show.options.map((option) => option.label), ["Active creators (default)", "Archived creators"]);
  const { readFileSync } = await import("node:fs");
  const page = readFileSync("src/app/(app)/influencers/page.tsx", "utf8");
  assert.ok(page.includes('clearLabel="Clear filters"'), "the Creators panel's reset keeps the search, so it has its own name");
  const panel = readFileSync("src/components/ranking-filter.tsx", "utf8");
  assert.ok(panel.includes('clearLabel = "Clear all"'), "the ranking keeps its label");
});

test("sort choice: a new Sort by opens in its normal order, Order keeps the sort, both go back to page 1", async () => {
  const { sortChoiceHref } = await import("@/lib/query-string");
  const keep = { q: "rug", grade: "star" };
  const current = { sort: "name", defaultSort: "name" };
  assert.equal(sortChoiceHref("/influencers", keep, current, { sort: "followers", dir: "asc" }), "/influencers?q=rug&grade=star&sort=followers", "Z to A does not carry over to Followers");
  assert.equal(sortChoiceHref("/influencers", keep, current, { sort: "name", dir: "asc" }), "/influencers?q=rug&grade=star&dir=asc");
  assert.equal(sortChoiceHref("/influencers", { ...keep, page: "3" }, { sort: "sales", defaultSort: "name" }, { sort: "sales", dir: "" }), "/influencers?q=rug&grade=star&sort=sales");
  assert.equal(sortChoiceHref("/influencers", {}, { sort: "sales", defaultSort: "name" }, { sort: "name", dir: "asc" }), "/influencers", "back to the default sort, in its normal order");
});
