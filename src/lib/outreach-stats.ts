import type { Prisma } from "@prisma/client";
import { cache } from "react";
import { inBatches } from "@/lib/batches";
import { allowed } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import { DAY_MS, startOfDayInZone, startOfWeekInZone, wholePercent } from "@/lib/format";
import { kindLabel } from "@/lib/product-kind";
import { TIDY_NOTE } from "@/lib/tidy-up-rules";

/**
 * One definition of every outreach figure, used by Today, the outreach
 * report and the weekly email, so the same number means the same thing
 * everywhere:
 *
 *   messages        outbound messages the person logged with the Message button
 *   creators        distinct creators those messages went to
 *   replies         replies the person logged (inbound messages)
 *   reply rate      replies ÷ creators messaged (null when nobody was messaged)
 *   follow-ups      outbound messages sent with a follow-up template
 *   agreed          creators the person moved to Agreed
 *   shipped         gift orders shipped to creators the person owns
 *   posted          posts recorded for creators the person owns
 */

type Targets = {
  daily: number;
  weekly: number;
  /** Gift orders the whole brand team aims for each week. */
  weeklyGifts: number;
  /** The brand's Creator Connections page in the Amazon Ads console, which the Message button opens. */
  creatorConnectionsUrl: string | null;
};
const DEFAULT_TARGETS: Targets = { daily: 20, weekly: 100, weeklyGifts: 100, creatorConnectionsUrl: null };

export async function brandTargets(brandIds: string[]): Promise<Map<string, Targets>> {
  const rows = await db.brandSettings.findMany({ where: { brandId: { in: brandIds } } });
  const map = new Map<string, Targets>();
  for (const brandId of brandIds) {
    const row = rows.find((item) => item.brandId === brandId);
    map.set(brandId, row ? { daily: row.dailyMessageTarget, weekly: row.weeklyMessageTarget, weeklyGifts: row.weeklyGiftTarget, creatorConnectionsUrl: row.creatorConnectionsUrl } : { ...DEFAULT_TARGETS });
  }
  return map;
}

// The frame and Home both show these within one request; React's cache runs each query once per request.
// Automation runs never change brand settings or gifts waiting for approval, so sharing them cannot show a stale figure.
// Keyed by plain values, since the cache compares arguments by identity.
const targetsByKey = cache((key: string) => brandTargets(key ? key.split(",") : []));

/** brandTargets, shared by the frame and Home within one request. */
export function sharedBrandTargets(brandIds: string[]): Promise<Map<string, Targets>> {
  return targetsByKey(brandIds.join(","));
}

/** Gift orders waiting for approval in a viewed brand (null: both), shared by the frame and Home within one request. */
export const giftsToApprove = cache(async (brandId: string | null) =>
  // A viewed scope depends on its brand alone, so it is rebuilt from it here.
  db.giftOrder.count({ where: { ...allowed({ id: "", brandId, viewBrand: null }).gifts, status: "needs_approval" } }),
);

type PersonStats = {
  userId: string;
  name: string;
  messages: number;
  creators: number;
  replies: number;
  followUps: number;
  agreed: number;
  shipped: number;
  posted: number;
};

export function replyRate(stats: { replies: number; creators: number }): number | null {
  return wholePercent(stats.replies, stats.creators);
}

type Period = { from: Date; to: Date };

/** Every figure per person for one period, within the campaigns given (a brand's, or one campaign). */
export async function personStats(period: Period, campaign: Prisma.CampaignWhereInput): Promise<PersonStats[]> {
  const at = { gte: period.from, lt: period.to };
  const inCampaign = { campaignCreator: { campaign } };
  const [sent, perCreator, replies, followUps, agreed, shipped, posted] = await Promise.all([
    db.message.groupBy({ by: ["userId"], where: { direction: "outbound", sentAt: at, ...inCampaign }, _count: { _all: true } }),
    db.message.groupBy({ by: ["userId", "campaignCreatorId"], where: { direction: "outbound", sentAt: at, ...inCampaign } }),
    db.message.groupBy({ by: ["userId"], where: { direction: "inbound", sentAt: at, ...inCampaign }, _count: { _all: true } }),
    db.message.groupBy({ by: ["userId"], where: { direction: "outbound", sentAt: at, template: { purpose: "followup" }, ...inCampaign }, _count: { _all: true } }),
    db.activity.groupBy({ by: ["userId"], where: { kind: "status_change", createdAt: at, body: { contains: " to Agreed" }, NOT: { body: { startsWith: TIDY_NOTE } }, automated: false, ...inCampaign }, _count: { _all: true } }),
    db.giftOrder.findMany({ where: { shippedAt: at, campaignCreator: { campaign, ownerId: { not: null } } }, select: { campaignCreator: { select: { ownerId: true } } } }),
    db.post.findMany({ where: { createdAt: at, campaignCreator: { campaign, ownerId: { not: null } } }, select: { campaignCreator: { select: { ownerId: true } } } }),
  ]);

  const ids = new Set<string>();
  for (const row of [...sent, ...replies, ...followUps, ...agreed]) ids.add(row.userId);
  for (const row of [...shipped, ...posted]) if (row.campaignCreator.ownerId) ids.add(row.campaignCreator.ownerId);
  if (ids.size === 0) return [];

  const people = await db.user.findMany({ where: { id: { in: [...ids] }, isSystem: false }, select: { id: true, name: true } });
  const count = (rows: { userId: string; _count: { _all: number } }[], userId: string) => rows.find((row) => row.userId === userId)?._count._all ?? 0;
  const owned = (rows: { campaignCreator: { ownerId: string | null } }[], userId: string) => rows.filter((row) => row.campaignCreator.ownerId === userId).length;

  return people
    .map((person) => ({
      userId: person.id,
      name: person.name,
      messages: count(sent, person.id),
      creators: perCreator.filter((row) => row.userId === person.id).length,
      replies: count(replies, person.id),
      followUps: count(followUps, person.id),
      agreed: count(agreed, person.id),
      shipped: owned(shipped, person.id),
      posted: owned(posted, person.id),
    }))
    .sort((a, b) => b.messages - a.messages || a.name.localeCompare(b.name));
}

/**
 * One person's own figures for Home: messages this week and today, replies this week and last week.
 * The same filters as personStats, narrowed to the one person, so Home skips everyone else's figures.
 */
export async function ownOutreach(userId: string, campaign: Prisma.CampaignWhereInput, lastWeek: Period, now = new Date()) {
  const inCampaign = { campaignCreator: { campaign } };
  const count = (direction: "outbound" | "inbound", from: Date, to: Date) => db.message.count({ where: { userId, direction, sentAt: { gte: from, lt: to }, ...inCampaign } });
  const weekStart = startOfWeekInZone(now);
  const [weekMessages, todayMessages, weekReplies, lastWeekReplies] = await Promise.all([
    count("outbound", weekStart, now),
    count("outbound", startOfDayInZone(now), now),
    count("inbound", weekStart, now),
    count("inbound", lastWeek.from, lastWeek.to),
  ]);
  return { weekMessages, todayMessages, weekReplies, lastWeekReplies };
}

/** How many weeks the outreach report and its CSV look back. */
export const OUTREACH_WEEKS = 8;

type WeekRow = { weekStart: Date; weekEnd: Date; people: PersonStats[] };

/** The current week and the weeks before it, `weeks` in all, newest first. */
export async function weeklyStats(campaign: Prisma.CampaignWhereInput, weeks = OUTREACH_WEEKS, now = new Date()): Promise<WeekRow[]> {
  const thisWeek = startOfWeekInZone(now);
  const pairs = Array.from({ length: weeks }, (_, index) => {
    const weekStart = new Date(thisWeek.getTime() - index * 7 * DAY_MS);
    return { weekStart, weekEnd: new Date(weekStart.getTime() + 7 * DAY_MS) };
  });
  // The weeks do not depend on each other: two at a time (seven counts each) rather than one after another,
  // and never all eight at once, which would queue past the connection pool's wait limit.
  const people = await inBatches(pairs, 2, ({ weekStart, weekEnd }) => personStats({ from: weekStart, to: weekEnd }, campaign));
  return pairs.map((pair, index) => ({ ...pair, people: people[index] }));
}

/** Where a creator's content-upload link stands, for the Waiting for content list. */
export type UploadLinkState = "not sent" | "sent, not opened" | "opened, nothing sent" | "files received, no post link";

export function uploadLinkState(creator: { uploadSentAt: Date | null; uploadOpenedAt: Date | null; files: number }): UploadLinkState {
  if (creator.files > 0) return "files received, no post link";
  if (creator.uploadOpenedAt) return "opened, nothing sent";
  return creator.uploadSentAt ? "sent, not opened" : "not sent";
}

/** One creator who has the gift and has not posted yet. No address is ever read for this list. */
export type WaitingRow = {
  campaignCreatorId: string;
  influencerId: string;
  name: string;
  campaignName: string;
  ownerId: string | null;
  /** True when the team already closed this creator as No content: still listed, since the gift went out and nothing came back. */
  closedNoContent: boolean;
  /** When the gift arrived (the latest delivered gift), or, when no delivery is confirmed, when it shipped. */
  arrivedAt: Date;
  deliveryConfirmed: boolean;
  daysSince: number;
  contentDueAt: Date | null;
  overdue: boolean;
  followUpsSent: number;
  linkState: UploadLinkState;
  /** The gifted product titles: approved or undecided items, or the one product of a gift with no item rows. */
  products: string[];
};

type WaitingGift = {
  shippedAt: Date | null;
  deliveredAt: Date | null;
  product: { title: string };
  lines: { approved: boolean | null; product: { title: string } }[];
};

type WaitingSource = {
  id: string;
  status: string;
  ownerId: string | null;
  followUpsSent: number;
  contentDueAt: Date | null;
  uploadSentAt: Date | null;
  uploadOpenedAt: Date | null;
  influencer: { id: string; name: string };
  campaign: { name: string };
  giftOrders: WaitingGift[];
  _count: { contentAssets: number };
};

/**
 * The rows of the Waiting for content list from what the database returned, oldest arrival first.
 * Gifts passed in are already the non-cancelled ones that shipped or arrived.
 */
/** The day a creator's gift arrived, for the list: the latest delivery, or the latest ship date when none was delivered. */
export function waitingArrival(gifts: { shippedAt: Date | null; deliveredAt: Date | null }[]): Date | null {
  const latest = (dates: Date[]) => dates.reduce<Date | null>((best, date) => (!best || date > best ? date : best), null);
  return latest(gifts.flatMap((gift) => (gift.deliveredAt ? [gift.deliveredAt] : []))) ?? latest(gifts.flatMap((gift) => (gift.shippedAt ? [gift.shippedAt] : [])));
}

/**
 * The ids of the `limit` creators who have waited longest, by the arrival rule of the list (waitingArrival), so a
 * cap never drops a long-waiting creator whose record was touched recently.
 */
export function longestWaitingIds(creators: { id: string; giftOrders: { shippedAt: Date | null; deliveredAt: Date | null }[] }[], limit: number): string[] {
  return creators
    .flatMap((creator) => {
      const arrived = waitingArrival(creator.giftOrders);
      return arrived ? [{ id: creator.id, arrived }] : [];
    })
    .sort((a, b) => a.arrived.getTime() - b.arrived.getTime() || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((entry) => entry.id);
}

export function waitingRows(creators: WaitingSource[], now = new Date()): WaitingRow[] {
  const rows: WaitingRow[] = [];
  for (const creator of creators) {
    const delivered = creator.giftOrders.flatMap((gift) => (gift.deliveredAt ? [gift.deliveredAt] : []));
    const arrivedAt = waitingArrival(creator.giftOrders);
    if (!arrivedAt) continue;
    const products: string[] = [];
    for (const gift of creator.giftOrders) {
      const titles = gift.lines.length > 0 ? gift.lines.filter((line) => line.approved !== false).map((line) => kindLabel(line.product.title)) : [kindLabel(gift.product.title)];
      for (const title of titles) if (!products.includes(title)) products.push(title);
    }
    rows.push({
      campaignCreatorId: creator.id,
      influencerId: creator.influencer.id,
      name: creator.influencer.name,
      campaignName: creator.campaign.name,
      ownerId: creator.ownerId,
      closedNoContent: creator.status === "no_content",
      arrivedAt,
      deliveryConfirmed: delivered.length > 0,
      daysSince: Math.max(0, Math.floor((now.getTime() - arrivedAt.getTime()) / DAY_MS)),
      contentDueAt: creator.contentDueAt,
      overdue: creator.contentDueAt !== null && creator.contentDueAt < now,
      followUpsSent: creator.followUpsSent,
      linkState: uploadLinkState({ uploadSentAt: creator.uploadSentAt, uploadOpenedAt: creator.uploadOpenedAt, files: creator._count.contentAssets }),
      products,
    });
  }
  return rows.sort((a, b) => a.arrivedAt.getTime() - b.arrivedAt.getTime() || a.name.localeCompare(b.name));
}

/** Rows grouped by the person who owns them, people by name, and the unowned ones last. */
export function waitingByPerson(rows: WaitingRow[], people: { id: string; name: string }[]): { ownerId: string | null; name: string; rows: WaitingRow[] }[] {
  const groups = new Map<string | null, WaitingRow[]>();
  for (const row of rows) {
    const key = row.ownerId && people.some((person) => person.id === row.ownerId) ? row.ownerId : null;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const named = people
    .filter((person) => groups.has(person.id))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((person) => ({ ownerId: person.id as string | null, name: person.name, rows: groups.get(person.id) ?? [] }));
  const nobody = groups.get(null);
  return nobody ? [...named, { ownerId: null, name: "Nobody owns these", rows: nobody }] : named;
}

/** How many creators the Waiting for content list shows at most. */
export const WAITING_LIMIT = 300;

/**
 * Creators in these campaigns who were sent a gift (delivered, or shipped with no delivery confirmed yet)
 * and have no post: the list each person chases. Reads names, dates and product titles only, never an address.
 * Nothing here sends anything.
 */
export async function waitingForContent(campaign: Prisma.CampaignWhereInput, now = new Date()) {
  const sentGift: Prisma.GiftOrderWhereInput = { status: { not: "cancelled" }, OR: [{ deliveredAt: { not: null } }, { shippedAt: { not: null } }] };
  // First every waiting creator's gift dates only (a few fields each), so the cap keeps the longest waiting by
  // gift arrival, the order the list is shown in; then the details of those creators.
  const everyone = await db.campaignCreator.findMany({
    where: { campaign, influencer: { archived: false }, posts: { none: {} }, giftOrders: { some: sentGift } },
    select: { id: true, giftOrders: { where: sentGift, select: { shippedAt: true, deliveredAt: true } } },
  });
  const kept = longestWaitingIds(everyone, WAITING_LIMIT);
  const creators = await db.campaignCreator.findMany({
    where: { id: { in: kept } },
    select: {
      id: true,
      status: true,
      ownerId: true,
      followUpsSent: true,
      contentDueAt: true,
      uploadSentAt: true,
      uploadOpenedAt: true,
      influencer: { select: { id: true, name: true } },
      campaign: { select: { name: true } },
      giftOrders: {
        where: sentGift,
        select: {
          shippedAt: true,
          deliveredAt: true,
          product: { select: { title: true } },
          lines: { orderBy: { position: "asc" }, select: { approved: true, product: { select: { title: true } } } },
        },
      },
      _count: { select: { contentAssets: true } },
    },
  });
  const rows = waitingRows(creators, now);
  const ownerIds = [...new Set(rows.flatMap((row) => (row.ownerId ? [row.ownerId] : [])))];
  const people = ownerIds.length > 0 ? await db.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, name: true } }) : [];
  return { groups: waitingByPerson(rows, people), total: rows.length, capped: everyone.length > WAITING_LIMIT };
}
