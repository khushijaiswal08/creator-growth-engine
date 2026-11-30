import type { Prisma } from "@prisma/client";
import { attributionTotals } from "@/lib/amazon-stats";
import { inBatches } from "@/lib/batches";
import { db } from "@/lib/db";
import { DAY_MS, wholePercent } from "@/lib/format";
import { GIFT_VALUE_SELECT, type GiftValue, giftsValue, salesPerGiftDollar } from "@/lib/gift-value";
import { bucketRanges, type BucketRange, fullMonthsInside } from "@/lib/report-period";
import { attributionCoverage } from "@/lib/report-status";
import { TIDY_NOTE } from "@/lib/tidy-up-rules";

/**
 * The performance figures for any period: how many creators moved through
 * each step, what shipped, what came back, within a brand or one campaign.
 * Every figure counts events whose own date falls in the period (a status
 * change, a shipment, a post), so a creator contacted in March and posting in
 * May counts once in each month, which is what a monthly report should show.
 * The creator steps (contacted, replied, agreed, picked a gift, delivered,
 * posted) count each creator once per period, however many rows they have.
 */

export { bucketRanges, type BucketRange, PERIOD_KEYS, PERIOD_LABELS, previousPeriod, resolvePeriod } from "@/lib/report-period";

type Range = { from: Date; to: Date };

export type Figures = {
  creatorsAdded: number;
  messages: number;
  replies: number;
  contacted: number;
  /** Creators whose first reply came in the period (CampaignCreator.repliedAt is written once, at the first reply). */
  replied: number;
  agreed: number;
  /** Gift orders the creators picked in the period (cancelled ones left out). */
  giftsOrdered: number;
  /** Creators who picked at least one gift in the period. */
  giftPickers: number;
  giftsShipped: number;
  giftsDelivered: number;
  /** Creators with at least one gift delivered in the period. */
  deliveredCreators: number;
  /** Creators with at least one post in the period (see postDay for the date a post counts on). */
  posted: number;
  completed: number;
  /** Creators changed to No content in the period who did not also post in it. */
  noContent: number;
  /** Creators who posted, over creators who posted plus creators changed to No content, or null. */
  contentRate: number | null;
};

export const FIGURE_LABELS: Record<keyof Figures, string> = {
  creatorsAdded: "Creators added",
  messages: "Messages sent",
  replies: "Replies",
  contacted: "Contacted",
  replied: "Creators who replied",
  agreed: "Agreed",
  giftsOrdered: "Gift picked by creator",
  giftPickers: "Creators who picked a gift",
  giftsShipped: "Gifts shipped",
  giftsDelivered: "Gifts delivered",
  deliveredCreators: "Creators with a gift delivered",
  posted: "Creators who posted",
  completed: "Completed",
  noContent: "No content delivered",
  contentRate: "Content rate",
};

/** The day a post counts on: when it went up, or, when that is not known, when the team added it. */
export function postDay(post: { postedAt: Date | null; createdAt: Date }): Date {
  return post.postedAt ?? post.createdAt;
}

/** Whether a post counts in a period, by postDay. */
export function postInRange(post: { postedAt: Date | null; createdAt: Date }, range: Range): boolean {
  const day = postDay(post);
  return day >= range.from && day < range.to;
}

/** The same rule as postInRange, as a database filter. */
export function postsInRangeWhere(range: Range): Prisma.PostWhereInput {
  const at = { gte: range.from, lt: range.to };
  return { OR: [{ postedAt: at }, { postedAt: null, createdAt: at }] };
}

/**
 * Content rate counted per creator: creators who posted, over creators who posted plus creators
 * changed to No content. A creator in both lists counts once, as posted.
 */
export function contentRateOfCreators(postedIds: Iterable<string>, noContentIds: Iterable<string>): { posted: number; noContent: number; contentRate: number | null } {
  const posted = new Set(postedIds);
  const noContent = [...new Set(noContentIds)].filter((id) => !posted.has(id)).length;
  return { posted: posted.size, noContent, contentRate: wholePercent(posted.size, posted.size + noContent) };
}

const ids = (rows: { campaignCreatorId: string | null }[]) => rows.flatMap((row) => (row.campaignCreatorId ? [row.campaignCreatorId] : []));

/** The creators behind status changes to a status in the period. A tidy-up and its undo move statuses too, but they are housekeeping, not events. */
function movedTo(status: string, at: Prisma.DateTimeFilter, campaign: Prisma.CampaignWhereInput) {
  return db.activity.groupBy({
    by: ["campaignCreatorId"],
    where: { kind: "status_change", createdAt: at, body: { contains: ` to ${status}` }, NOT: { body: { startsWith: TIDY_NOTE } }, campaignCreatorId: { not: null }, campaignCreator: { campaign } },
  });
}

function postersIn(range: Range, campaign: Prisma.CampaignWhereInput) {
  return db.post.groupBy({ by: ["campaignCreatorId"], where: { ...postsInRangeWhere(range), campaignCreator: { campaign } } });
}

export async function figuresFor(range: Range, campaign: Prisma.CampaignWhereInput): Promise<Figures> {
  const at = { gte: range.from, lt: range.to };
  const inCampaign = { campaignCreator: { campaign } };
  const giftPicked: Prisma.GiftOrderWhereInput = { createdAt: at, status: { not: "cancelled" }, ...inCampaign };
  const [creatorsAdded, messages, replies, contacted, replied, agreed, giftsOrdered, giftPickers, giftsShipped, giftsDelivered, deliveredCreators, posters, completed, noContent] = await Promise.all([
    db.campaignCreator.count({ where: { createdAt: at, campaign } }),
    db.message.count({ where: { direction: "outbound", sentAt: at, ...inCampaign } }),
    db.message.count({ where: { direction: "inbound", sentAt: at, ...inCampaign } }),
    movedTo("Contacted", at, campaign),
    db.campaignCreator.count({ where: { repliedAt: at, campaign } }),
    movedTo("Agreed", at, campaign),
    db.giftOrder.count({ where: giftPicked }),
    db.giftOrder.groupBy({ by: ["campaignCreatorId"], where: giftPicked }),
    // A gift cancelled after it shipped keeps its ship date; it is left out here, as in the Gifts and money row.
    db.giftOrder.count({ where: { shippedAt: at, status: { not: "cancelled" }, ...inCampaign } }),
    db.giftOrder.count({ where: { deliveredAt: at, status: { not: "cancelled" }, ...inCampaign } }),
    db.giftOrder.groupBy({ by: ["campaignCreatorId"], where: { deliveredAt: at, status: { not: "cancelled" }, ...inCampaign } }),
    postersIn(range, campaign),
    movedTo("Completed", at, campaign),
    movedTo("No content delivered", at, campaign),
  ]);
  const rate = contentRateOfCreators(ids(posters), ids(noContent));
  return {
    creatorsAdded,
    messages,
    replies,
    contacted: contacted.length,
    replied,
    agreed: agreed.length,
    giftsOrdered,
    giftPickers: giftPickers.length,
    giftsShipped,
    giftsDelivered,
    deliveredCreators: deliveredCreators.length,
    posted: rate.posted,
    completed: completed.length,
    noContent: rate.noContent,
    contentRate: rate.contentRate,
  };
}

/** Only the content rate and its creator count, with the same rule as figuresFor: Home shows nothing else, so it skips the other counts. */
export async function contentRateFor(range: Range, campaign: Prisma.CampaignWhereInput): Promise<Pick<Figures, "posted" | "contentRate">> {
  const at = { gte: range.from, lt: range.to };
  const [posters, noContent] = await Promise.all([postersIn(range, campaign), movedTo("No content delivered", at, campaign)]);
  const rate = contentRateOfCreators(ids(posters), ids(noContent));
  return { posted: rate.posted, contentRate: rate.contentRate };
}

/** Rachna's reading of replies in a period: how many, how many hot, how often the team agreed, how fast hot ones were answered. */
export type ReadingFigures = { repliesRead: number; hot: number; accuracy: number | null; hotAnsweredInDay: number | null };

export async function readingFiguresFor(range: Range, campaign: Prisma.CampaignWhereInput): Promise<ReadingFigures> {
  const at = { gte: range.from, lt: range.to };
  const read = await db.message.findMany({
    where: { direction: "inbound", sentAt: at, suggestedClass: { not: null }, campaignCreator: { campaign } },
    select: { campaignCreatorId: true, sentAt: true, suggestedClass: true, classification: true, warmth: true },
    take: 5000,
  });
  const hot = read.filter((row) => row.warmth === "hot");
  const agreed = read.filter((row) => row.suggestedClass === row.classification).length;
  let hotAnsweredInDay: number | null = null;
  if (hot.length > 0) {
    const answers = await db.message.findMany({
      where: { direction: "outbound", campaignCreatorId: { in: [...new Set(hot.map((row) => row.campaignCreatorId))] }, sentAt: { gte: range.from } },
      select: { campaignCreatorId: true, sentAt: true },
    });
    const inADay = hot.filter((row) => answers.some((answer) => answer.campaignCreatorId === row.campaignCreatorId && answer.sentAt > row.sentAt && answer.sentAt.getTime() - row.sentAt.getTime() <= DAY_MS)).length;
    hotAnsweredInDay = Math.round((inADay / hot.length) * 100);
  }
  return { repliesRead: read.length, hot: hot.length, accuracy: wholePercent(agreed, read.length), hotAnsweredInDay };
}

type Bucket = BucketRange & { figures: Figures };

/** Every figure per bucket of the period, oldest first. The trend chart and the week-by-week table both read these. */
export async function bucketsFor(period: Range, campaign: Prisma.CampaignWhereInput): Promise<Bucket[]> {
  // Two buckets of fourteen counts each at a time: the report page runs other figures alongside, so this keeps
  // the number of queries in flight well inside the connection pool (see src/lib/batches.ts).
  return inBatches(bucketRanges(period), 2, async (range) => ({ ...range, figures: await figuresFor(range, campaign) }));
}

/** A Business Report month (a plain date at midnight UTC) as "2026-10". */
const plainMonthKey = (month: Date) => month.toISOString().slice(0, 7);

/** The "Gifts and money" row of one brand for a period. Never mix two brands: call it once per brand. */
export type MoneyFigures = {
  /** Gifts sent in the period: shipped in it (or delivered in it when no ship date is on file). Cancelled ones left out. */
  gifts: number;
  /** Those gifts at Amazon price (gift-value.ts): not what they cost us. */
  giftValue: GiftValue;
  /** Campaign records (a creator in a campaign) with a gift sent in the period. */
  creatorsGifted: number;
  /** Agreed fees (approvedFee) of those creators, in whole dollars; null when none has a fee on file. */
  paidFeesUsd: number | null;
  /**
   * Sales per dollar gifted, over only the gifted creators who have an Amazon tracking tag (a live link, or a
   * removed one that has figures). perDollar is null when no Attribution file covers the period: unknown, not $0.
   */
  tagged: { creators: number; giftUsd: number | null; salesUsd: number; perDollar: number | null };
  /** How many days of the period this brand's Attribution files cover ({ covered: 0 }: none). */
  coverage: { covered: number; days: number };
  /**
   * The Business Report for the finished calendar months wholly inside the period: the brand's total Amazon sales
   * in the months that have a report, and what creator links sold in those same months.
   */
  business: { months: string[]; missing: string[]; brandSalesUsd: number | null; linkSalesUsd: number; share: number | null; linkCovered: boolean };
};

/**
 * Sales per dollar gifted for the tagged creators: null without a tagged creator, or when no Attribution file
 * covers the period (the sales are unknown, not zero).
 */
export function taggedPerDollar(taggedCreators: number, salesUsd: number, giftUsd: number | null, coverage: { covered: number }): number | null {
  if (taggedCreators <= 0 || coverage.covered <= 0) return null;
  return salesPerGiftDollar(salesUsd, giftUsd);
}

/** A link counts as a tag when it is live, or was removed but has figures (the rule of amazon-stats.ts). */
export const COUNTING_LINK: Prisma.AttributionLinkWhereInput = { OR: [{ archived: false }, { stats: { some: {} } }] };

/** A gift counts in the period it was sent: its ship date, or its delivery date when it has no ship date. */
export function giftsSentWhere(range: Range): Prisma.GiftOrderWhereInput {
  const at = { gte: range.from, lt: range.to };
  return { status: { not: "cancelled" }, OR: [{ shippedAt: at }, { shippedAt: null, deliveredAt: at }] };
}

/** Link sales over brand sales, as a whole percent with one decimal; null without brand sales. */
export function linkShareOfBrand(linkSalesUsd: number, brandSalesUsd: number | null): number | null {
  if (brandSalesUsd === null || brandSalesUsd <= 0) return null;
  return Math.round((linkSalesUsd / brandSalesUsd) * 1000) / 10;
}

/**
 * One brand's money for a period. `campaign` must already hold the brand (and the viewer's scope);
 * brandId picks that brand's Business Report rows, which are brand-wide.
 */
export async function moneyFor(range: Range, campaign: Prisma.CampaignWhereInput, brandId: string, now = new Date()): Promise<MoneyFigures> {
  const scoped: Prisma.CampaignWhereInput = { AND: [campaign, { brandId }] };
  // Only months that are over: a month still running has no Business Report yet, and is not "missing".
  const months = fullMonthsInside(range).filter((month) => month.to <= now);
  const [gifts, sales, coverage] = await Promise.all([
    db.giftOrder.findMany({
      where: { ...giftsSentWhere(range), campaignCreator: { campaign: scoped } },
      select: { campaignCreatorId: true, ...GIFT_VALUE_SELECT, campaignCreator: { select: { approvedFee: true, attributionLinks: { where: COUNTING_LINK, select: { id: true }, take: 1 } } } },
    }),
    months.length > 0
      ? db.productMonthlySales.groupBy({ by: ["month"], where: { brandId, month: { in: months.map((month) => new Date(`${month.key}-01T00:00:00Z`)) } }, _sum: { orderedProductSales: true } })
      : Promise.resolve([]),
    attributionCoverage(brandId, range),
  ]);

  const creators = new Map<string, { fee: number | null; tagged: boolean }>();
  for (const gift of gifts) creators.set(gift.campaignCreatorId, { fee: gift.campaignCreator.approvedFee, tagged: gift.campaignCreator.attributionLinks.length > 0 });
  const fees = [...creators.values()].map((creator) => creator.fee).filter((fee): fee is number => fee !== null);
  const taggedIds = [...creators].filter(([, creator]) => creator.tagged).map(([id]) => id);
  const taggedGifts = giftsValue(gifts.filter((gift) => creators.get(gift.campaignCreatorId)?.tagged));

  const reported = new Map(sales.map((row) => [plainMonthKey(row.month), Number(row._sum.orderedProductSales ?? 0)]));
  const withReport = months.filter((month) => reported.has(month.key));
  const [taggedSales, monthCoverage, ...linkByMonth] = await Promise.all([
    taggedIds.length > 0 && coverage.covered > 0 ? attributionTotals({ id: { in: taggedIds } }, range) : Promise.resolve(null),
    // The creator link share only means something for months the Attribution files cover in full.
    Promise.all(withReport.map((month) => attributionCoverage(brandId, month))),
    ...withReport.map((month) => attributionTotals({ campaign: scoped }, month)),
  ]);
  const linkCovered = monthCoverage.every((month) => month.days > 0 && month.covered >= month.days);
  const cents = (value: number) => Math.round(value * 100) / 100;
  const brandSalesUsd = withReport.length > 0 ? cents(withReport.reduce((sum, month) => sum + (reported.get(month.key) ?? 0), 0)) : null;
  const linkSalesUsd = cents(linkByMonth.reduce((sum, totals) => sum + (totals?.productSales ?? 0), 0));
  const taggedSalesUsd = taggedSales?.productSales ?? 0;

  return {
    gifts: gifts.length,
    giftValue: giftsValue(gifts),
    creatorsGifted: creators.size,
    paidFeesUsd: fees.length > 0 ? fees.reduce((sum, fee) => sum + fee, 0) : null,
    tagged: { creators: taggedIds.length, giftUsd: taggedGifts.usd, salesUsd: taggedSalesUsd, perDollar: taggedPerDollar(taggedIds.length, taggedSalesUsd, taggedGifts.usd, coverage) },
    coverage,
    business: {
      months: withReport.map((month) => month.key),
      missing: months.filter((month) => !reported.has(month.key)).map((month) => month.key),
      brandSalesUsd,
      linkSalesUsd,
      share: linkCovered ? linkShareOfBrand(linkSalesUsd, brandSalesUsd) : null,
      linkCovered,
    },
  };
}
