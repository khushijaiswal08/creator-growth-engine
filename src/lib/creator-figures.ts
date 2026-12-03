import type { Prisma } from "@prisma/client";
import { attributionByCampaignCreator } from "@/lib/amazon-stats";
import type { BrandScope } from "@/lib/brand-scope";
import { campaignNumbers, contentCount } from "@/lib/creator-card";
import { db } from "@/lib/db";
import { DELIVERED_STATUSES } from "@/lib/status";
import { GIFT_VALUE_SELECT, giftValueUsd, giftWentOut } from "@/lib/gift-value";

/**
 * The creator card's headline figures for a page of creators at once, for the
 * Creators table: gifts and their value, content, views, clicks, Amazon orders
 * and sales, counted inside the scope and by the same rules as the card, so a
 * row and the card it opens never disagree.
 */
export type CreatorFigures = {
  gifts: number;
  /** Amazon price of the gifted products (the price saved at approval; see gift-value.ts), summed over gifts that went out; null when none has a price on file. */
  giftValueUsd: number | null;
  content: number;
  /** Latest views logged on the posts, summed; null when none are logged. */
  views: number | null;
  /** Null when no campaign has clicks or sales on file, from Amazon or typed in. */
  clicks: number | null;
  /** Amazon Attribution's orders; null when no Amazon report has counted anything. */
  orders: number | null;
  salesUsd: number | null;
};

export async function creatorFiguresFor(influencerIds: string[], scope: BrandScope): Promise<Map<string, CreatorFigures>> {
  if (influencerIds.length === 0) return new Map();
  return figuresOf({ ...scope.creators, influencerId: { in: influencerIds } });
}

/**
 * The same figures for every creator `influencers` picks, in the same four queries however many there are:
 * for the Creators list when it sorts by one of these figures across all pages.
 */
export async function creatorFiguresWhere(influencers: Prisma.InfluencerWhereInput, scope: BrandScope): Promise<Map<string, CreatorFigures>> {
  return figuresOf({ AND: [scope.creators, { influencer: { AND: [scope.influencers, influencers] } }] });
}

/** The figures of the campaign places `where` picks (already inside the scope), added up per creator. */
async function figuresOf(where: Prisma.CampaignCreatorWhereInput): Promise<Map<string, CreatorFigures>> {
  const figures = new Map<string, CreatorFigures>();
  // Gifts and posts are read flat beside the links, each filtered by the same links, rather than
  // nested under them, so Prisma does not wait for one level before asking for the next.
  const [links, giftRows, postRows, amazon] = await Promise.all([
    db.campaignCreator.findMany({ where, select: { id: true, influencerId: true, status: true } }),
    db.giftOrder.findMany({ where: { status: { not: "cancelled" }, campaignCreator: where }, select: { campaignCreatorId: true, shippedAt: true, deliveredAt: true, ...GIFT_VALUE_SELECT } }),
    db.post.findMany({ where: { campaignCreator: where }, select: { campaignCreatorId: true, metrics: { orderBy: { capturedAt: "desc" }, take: 1, select: { views: true, clicks: true, salesUsd: true } } } }),
    attributionByCampaignCreator(where),
  ]);
  const giftsOf = groupByLink(giftRows);
  const postsOf = groupByLink(postRows);

  const tallies = new Map<string, { gifts: number; giftValue: number | null; posts: number; delivered: number; views: number | null; clicks: number | null; orders: number | null; sales: number | null }>();
  const add = (total: number | null, value: number | null) => (value === null ? total : (total ?? 0) + value);
  for (const { id, influencerId, status } of links) {
    const link = { influencerId, status, giftOrders: giftsOf.get(id) ?? [], posts: postsOf.get(id) ?? [] };
    const tally = tallies.get(link.influencerId) ?? { gifts: 0, giftValue: null, posts: 0, delivered: 0, views: null, clicks: null, orders: null, sales: null };
    tally.gifts += link.giftOrders.length;
    // Every product of the gift counts (several products per gift from 19 Nov 2026).
    // Only gifts that went out: one still waiting for approval may lose items (the card's rule too).
    for (const gift of link.giftOrders) if (giftWentOut(gift)) tally.giftValue = add(tally.giftValue, giftValueUsd(gift));
    tally.posts += link.posts.length;
    if (DELIVERED_STATUSES.has(link.status)) tally.delivered += 1;
    const latest = link.posts.map((post) => post.metrics[0]).filter((metric) => metric !== undefined);
    for (const metric of latest) tally.views = add(tally.views, metric.views);
    const numbers = campaignNumbers(
      amazon.get(id),
      latest.map((metric) => ({ clicks: metric.clicks, salesUsd: metric.salesUsd === null ? null : metric.salesUsd.toNumber() })),
    );
    if (numbers.source !== null) {
      tally.clicks = add(tally.clicks, numbers.clicks);
      tally.sales = add(tally.sales, numbers.salesUsd);
      tally.orders = add(tally.orders, numbers.orders);
    }
    tallies.set(link.influencerId, tally);
  }

  const cents = (value: number | null) => (value === null ? null : Math.round(value * 100) / 100);
  for (const [id, tally] of tallies) {
    figures.set(id, {
      gifts: tally.gifts,
      giftValueUsd: cents(tally.giftValue),
      content: contentCount({ posts: tally.posts, delivered: tally.delivered }),
      views: tally.views,
      clicks: tally.clicks,
      orders: tally.orders,
      salesUsd: cents(tally.sales),
    });
  }
  return figures;
}

function groupByLink<T extends { campaignCreatorId: string }>(rows: T[]): Map<string, T[]> {
  const byLink = new Map<string, T[]>();
  for (const row of rows) {
    const list = byLink.get(row.campaignCreatorId);
    if (list) list.push(row);
    else byLink.set(row.campaignCreatorId, [row]);
  }
  return byLink;
}
