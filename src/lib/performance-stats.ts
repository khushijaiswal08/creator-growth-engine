import type { Prisma } from "@prisma/client";
import { inBatches } from "@/lib/batches";
import { db } from "@/lib/db";
import { DAY_MS, dayValueInZone, startOfMonthInZone, startOfWeekInZone, wholePercent } from "@/lib/format";
import { monthsLater } from "@/lib/report-period";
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

export { PERIOD_KEYS, PERIOD_LABELS, previousPeriod, resolvePeriod } from "@/lib/report-period";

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
    db.giftOrder.count({ where: { shippedAt: at, ...inCampaign } }),
    db.giftOrder.count({ where: { deliveredAt: at, ...inCampaign } }),
    db.giftOrder.groupBy({ by: ["campaignCreatorId"], where: { deliveredAt: at, ...inCampaign } }),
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

export type BucketRange = Range & { unit: "week" | "month"; label: string };
type Bucket = BucketRange & { figures: Figures };

/** The period split into weeks (up to about ten weeks) or months (a quarter or longer), oldest first. */
export function bucketRanges(period: Range): BucketRange[] {
  const days = (period.to.getTime() - period.from.getTime()) / DAY_MS;
  const byMonth = days > 70;
  const ranges: BucketRange[] = [];
  let cursor = byMonth ? startOfMonthInZone(period.from) : startOfWeekInZone(period.from);
  if (cursor < period.from) cursor = period.from;
  let guard = 0;
  while (cursor < period.to && guard < 60) {
    guard += 1;
    const next = byMonth ? monthsLater(startOfMonthInZone(new Date(cursor.getTime() + DAY_MS)), 1) : new Date(startOfWeekInZone(new Date(cursor.getTime() + DAY_MS)).getTime() + 7 * DAY_MS);
    const end = next > period.to ? period.to : next;
    ranges.push({ from: cursor, to: end, unit: byMonth ? "month" : "week", label: byMonth ? dayValueInZone(cursor).slice(0, 7) : `Week of ${dayValueInZone(cursor)}` });
    cursor = end;
  }
  return ranges;
}

/** Every figure per bucket of the period, oldest first. The trend chart and the week-by-week table both read these. */
export async function bucketsFor(period: Range, campaign: Prisma.CampaignWhereInput): Promise<Bucket[]> {
  // Two buckets of fourteen counts each at a time: the report page runs other figures alongside, so this keeps
  // the number of queries in flight well inside the connection pool (see src/lib/batches.ts).
  return inBatches(bucketRanges(period), 2, async (range) => ({ ...range, figures: await figuresFor(range, campaign) }));
}
