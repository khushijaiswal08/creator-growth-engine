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
 */

export { PERIOD_KEYS, PERIOD_LABELS, previousPeriod, resolvePeriod } from "@/lib/report-period";

export type Figures = {
  creatorsAdded: number;
  messages: number;
  replies: number;
  contacted: number;
  agreed: number;
  giftsOrdered: number;
  giftsShipped: number;
  giftsDelivered: number;
  posted: number;
  completed: number;
  noContent: number;
  /** Posts that came back as a share of collaborations that ended in the period (posted + no content), or null. */
  contentRate: number | null;
};

export const FIGURE_LABELS: Record<keyof Figures, string> = {
  creatorsAdded: "Creators added",
  messages: "Messages sent",
  replies: "Replies",
  contacted: "Contacted",
  agreed: "Agreed",
  giftsOrdered: "Gifts chosen",
  giftsShipped: "Gifts shipped",
  giftsDelivered: "Gifts delivered",
  posted: "Content posted",
  completed: "Completed",
  noContent: "No content delivered",
  contentRate: "Content rate",
};

export async function figuresFor(range: { from: Date; to: Date }, campaign: Prisma.CampaignWhereInput): Promise<Figures> {
  const at = { gte: range.from, lt: range.to };
  const inCampaign = { campaignCreator: { campaign } };
  // A tidy-up and its undo move statuses too, but they are housekeeping, not events.
  const moved = (to: string) => db.activity.count({ where: { kind: "status_change", createdAt: at, body: { contains: ` to ${to}` }, NOT: { body: { startsWith: TIDY_NOTE } }, ...inCampaign } });
  const [creatorsAdded, messages, replies, contacted, agreed, giftsOrdered, giftsShipped, giftsDelivered, posted, completed, noContent] = await Promise.all([
    db.campaignCreator.count({ where: { createdAt: at, campaign } }),
    db.message.count({ where: { direction: "outbound", sentAt: at, ...inCampaign } }),
    db.message.count({ where: { direction: "inbound", sentAt: at, ...inCampaign } }),
    moved("Contacted"),
    moved("Agreed"),
    db.giftOrder.count({ where: { createdAt: at, status: { not: "cancelled" }, ...inCampaign } }),
    db.giftOrder.count({ where: { shippedAt: at, ...inCampaign } }),
    db.giftOrder.count({ where: { deliveredAt: at, ...inCampaign } }),
    db.post.count({ where: { createdAt: at, ...inCampaign } }),
    moved("Completed"),
    moved("No content delivered"),
  ]);
  const finished = posted + noContent;
  return { creatorsAdded, messages, replies, contacted, agreed, giftsOrdered, giftsShipped, giftsDelivered, posted, completed, noContent, contentRate: wholePercent(posted, finished) };
}

/** Only the content rate and its post count, with the same filters as figuresFor: Home shows nothing else, so it skips the other nine counts. */
export async function contentRateFor(range: { from: Date; to: Date }, campaign: Prisma.CampaignWhereInput): Promise<Pick<Figures, "posted" | "contentRate">> {
  const at = { gte: range.from, lt: range.to };
  const inCampaign = { campaignCreator: { campaign } };
  const [posted, noContent] = await Promise.all([
    db.post.count({ where: { createdAt: at, ...inCampaign } }),
    db.activity.count({ where: { kind: "status_change", createdAt: at, body: { contains: " to No content delivered" }, NOT: { body: { startsWith: TIDY_NOTE } }, ...inCampaign } }),
  ]);
  return { posted, contentRate: wholePercent(posted, posted + noContent) };
}

/** Rachna's reading of replies in a period: how many, how many hot, how often the team agreed, how fast hot ones were answered. */
export type ReadingFigures = { repliesRead: number; hot: number; accuracy: number | null; hotAnsweredInDay: number | null };

export async function readingFiguresFor(range: { from: Date; to: Date }, campaign: Prisma.CampaignWhereInput): Promise<ReadingFigures> {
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

type BucketRange = { from: Date; to: Date; unit: "week" | "month"; label: string };
type Bucket = BucketRange & { figures: Figures };

/** The period split into weeks (short periods) or months (long ones), oldest first. */
function bucketRanges(period: { from: Date; to: Date }): BucketRange[] {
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

/** Every figure per bucket of the period, oldest first. */
export async function bucketsFor(period: { from: Date; to: Date }, campaign: Prisma.CampaignWhereInput): Promise<Bucket[]> {
  // Two buckets of eleven counts each at a time: the report page runs other figures alongside, so this keeps
  // the number of queries in flight well inside the connection pool (see src/lib/batches.ts).
  return inBatches(bucketRanges(period), 2, async (range) => ({ ...range, figures: await figuresFor(range, campaign) }));
}

/** Messages and replies only, per bucket of the period, oldest first: the same counts as figuresFor, for the trend chart, which shows nothing else. */
export async function messageTrendFor(period: { from: Date; to: Date }, campaign: Prisma.CampaignWhereInput): Promise<{ from: Date; messages: number; replies: number }[]> {
  // Two counts per bucket, four buckets at a time.
  return inBatches(bucketRanges(period), 4, async (range) => {
    const at = { gte: range.from, lt: range.to };
    const [messages, replies] = await Promise.all([
      db.message.count({ where: { direction: "outbound", sentAt: at, campaignCreator: { campaign } } }),
      db.message.count({ where: { direction: "inbound", sentAt: at, campaignCreator: { campaign } } }),
    ]);
    return { from: range.from, messages, replies };
  });
}
