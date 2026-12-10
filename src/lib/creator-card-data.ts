import type { CollaborationType, CreatorStatus, GiftOrderStatus, Platform, Prisma } from "@prisma/client";
import { attributionByCampaignCreator, attributionSalesRows } from "@/lib/amazon-stats";
import { amazonShown, brandName } from "@/lib/brands";
import type { BrandScope } from "@/lib/brand-scope";
import { isAmazonCreator, type MessageTarget } from "@/lib/channels";
import { type ConnectionsTotals, totalsByBrand } from "@/lib/creator-connections";
import { contentLinksOf } from "@/lib/creator-connections-data";
import { CONTENT_KIND_LABEL } from "@/lib/creator-connections-file";
import { campaignNumbers, contentCount, contentRate, engagementRate, linkSalesByMonth, monthlySeries, rachnaVerdict, reachMultiple, reachPerPost, seriesMonthKeys, type CampaignNumbers, type CreatorStats, type MonthPoint, type Verdict } from "@/lib/creator-card";
import { db } from "@/lib/db";
import { DAY_MS, latestDate } from "@/lib/format";
import { suggestedTemplate } from "@/lib/next-action";
import { CLOSED_STATUSES } from "@/lib/pipeline";
import { describeProduct } from "@/lib/product-list";
import { type GiftValue, giftsValue, giftValueUsd, giftWentOut } from "@/lib/gift-value";
import { giftItems } from "@/lib/gifts";
import { topFollowers } from "@/lib/profile-url";
import { DELIVERED_STATUSES, GIFT_IN_PROGRESS_STATUSES, SEND_BLOCKED_STATUSES } from "@/lib/status";

/**
 * Everything the creator card shows, gathered in one query inside the
 * person's brand scope. Decimals become numbers so the card (a client
 * component) can take the whole thing as props.
 */

export type CardPost = {
  id: string;
  url: string;
  format: string | null;
  at: Date;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  clicks: number | null;
  salesUsd: number | null;
  capturedAt: Date | null;
};

type CardGift = {
  id: string;
  product: string;
  /** The whole gift at Amazon price (saved at approval; see gift-value.ts), or null when no item has a price. */
  valueUsd: number | null;
  quantity: number;
  status: GiftOrderStatus;
  at: Date;
  delivered: boolean;
};

type CardCampaign = {
  id: string;
  campaignId: string;
  name: string;
  status: CreatorStatus;
  collaborationType: CollaborationType | null;
  requestedFee: number | null;
  approvedFee: number | null;
  replyWarmth: string | null;
  replyRead: string | null;
  fitScore: number | null;
  gifts: CardGift[];
  posts: CardPost[];
  /** This campaign's clicks and sales: Amazon Attribution's count when imported, else the numbers logged on its posts. */
  numbers: CampaignNumbers;
};

type CardMessageTarget = Required<MessageTarget>;

export type CreatorCard = {
  /** False in a view of a brand with no Amazon tools (Ridhi, 10 Dec 2026): no Amazon clicks or tier block. */
  amazon: boolean;
  influencer: {
    id: string;
    name: string;
    email: string | null;
    location: string | null;
    usSignal: number | null;
    amazonTier: string | null;
    amazonMonthlyGmvUsd: number | null;
    amazonGmvDetail: string | null;
    /** The day the tier and monthly sales were checked (a plain date). */
    amazonGmvAsOf: Date | null;
    affiliateQuote: string | null;
    createdAt: Date;
  };
  profiles: { id: string; platform: Platform; handle: string; followers: number | null; engagementRate: number | null }[];
  stats: CreatorStats;
  verdict: Verdict;
  figures: { content: number; contentRate: number | null; reachPerPost: number | null; reachMultiple: number | null; engagementRate: number | null };
  campaigns: CardCampaign[];
  months: MonthPoint[];
  message: CardMessageTarget | null;
  /** Every gift added up by the one rule in gift-value.ts (Amazon price, not our cost). */
  giftValue: GiftValue;
  /** What the creator's Amazon tracking links brought in, from imported Attribution reports; null when nothing is imported. */
  fromLinks: { clicks: number; detailPageViews: number; addToCarts: number; purchases: number; unitsSold: number; productSales: number } | null;
  /** Creator Connections months from Seller Central (uploaded or typed), brand by brand; never added to the sales above. */
  connections: { brandId: string; brandName: string; totals: ConnectionsTotals }[];
  /** Content links from the uploaded Creator Connections files for the Amazon names linked to this creator, newest first. */
  connectionLinks: { rows: { id: string; brandName: string; campaignName: string; url: string; host: string; kind: string }[]; total: number };
};

/** A post's most recent numbers: the latest Metric row. */
export const LATEST_METRICS = {
  orderBy: { capturedAt: "desc" },
  take: 1,
  select: { views: true, likes: true, comments: true, shares: true, clicks: true, salesUsd: true, capturedAt: true },
} as const satisfies Prisma.MetricFindManyArgs;

const num = (value: { toNumber(): number } | number | null | undefined): number | null => (value === null || value === undefined ? null : typeof value === "number" ? value : value.toNumber());

export async function loadCreatorCard(influencerId: string, scope: BrandScope, now = new Date()): Promise<CreatorCard | null> {
  const row = await db.influencer.findFirst({
    where: { id: influencerId, ...scope.influencers },
    select: {
      id: true,
      name: true,
      email: true,
      location: true,
      usSignal: true,
      amazonTier: true,
      amazonHandle: true,
      amazonMonthlyGmvUsd: true,
      amazonGmvDetail: true,
      amazonGmvAsOf: true,
      affiliateQuote: true,
      createdAt: true,
      profiles: { select: { id: true, platform: true, handle: true, followers: true, engagementRate: true }, orderBy: { platform: "asc" } },
      campaigns: {
        where: scope.creators,
        orderBy: { updatedAt: "desc" },
        select: {
          id: true,
          status: true,
          collaborationType: true,
          requestedFee: true,
          approvedFee: true,
          replyWarmth: true,
          replyRead: true,
          fitScore: true,
          nextAction: true,
          nextActionDueAt: true,
          campaign: { select: { id: true, name: true, creatorConnections: true } },
          giftOrders: {
            where: { status: { not: "cancelled" } },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              status: true,
              quantity: true,
              createdAt: true,
              shippedAt: true,
              deliveredAt: true,
              product: { select: { title: true, color: true, size: true, price: true } },
              lines: { orderBy: { position: "asc" }, select: { quantity: true, approved: true, unitPriceUsd: true, product: { select: { title: true, color: true, size: true, price: true } } } },
            },
          },
          posts: {
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              url: true,
              format: true,
              postedAt: true,
              createdAt: true,
              metrics: LATEST_METRICS,
            },
          },
        },
      },
    },
  });
  if (!row) return null;

  const linked = row.campaigns.map((link) => ({
    id: link.id,
    campaignId: link.campaign.id,
    name: link.campaign.name,
    status: link.status,
    collaborationType: link.collaborationType,
    requestedFee: link.requestedFee,
    approvedFee: link.approvedFee,
    replyWarmth: link.replyWarmth,
    replyRead: link.replyRead,
    fitScore: link.fitScore,
    gifts: link.giftOrders.map((gift) => {
      const items = giftItems(gift);
      // A gift of several products reads "Tablecloth, Napkins × 2" with the value of all of them.
      const several = items.length > 1;
      return {
      id: gift.id,
      product: several ? items.map((item) => `${describeProduct(item.product)}${item.quantity > 1 ? ` × ${item.quantity}` : ""}`).join(", ") : describeProduct(gift.product),
      valueUsd: giftValueUsd(gift),
      quantity: several ? 1 : (items[0]?.quantity ?? gift.quantity),
      status: gift.status,
      at: gift.deliveredAt ?? gift.shippedAt ?? gift.createdAt,
      delivered: gift.deliveredAt !== null,
      };
    }),
    posts: link.posts.map((post) => {
      const latest = post.metrics[0];
      return {
        id: post.id,
        url: post.url,
        format: post.format,
        at: post.postedAt ?? post.createdAt,
        views: latest?.views ?? null,
        likes: latest?.likes ?? null,
        comments: latest?.comments ?? null,
        shares: latest?.shares ?? null,
        clicks: latest?.clicks ?? null,
        salesUsd: num(latest?.salesUsd),
        capturedAt: latest?.capturedAt ?? null,
      };
    }),
  }));

  const sum = (values: (number | null)[]) => values.reduce<number>((total, value) => total + (value ?? 0), 0);
  const cents = (value: number) => Math.round(value * 100) / 100;

  const open = row.campaigns.find((link) => !CLOSED_STATUSES.includes(link.status)) ?? null;
  // Campaign by campaign, Amazon Attribution's own count takes over from numbers logged by hand on that
  // campaign's posts, so nothing is counted twice and other campaigns keep their hand-logged numbers.
  const monthKeys = seriesMonthKeys(6, now);
  const [byCampaign, linkRows, connectionRows, contentLinks] = await Promise.all([
    attributionByCampaignCreator({ ...scope.creators, influencerId: row.id }),
    attributionSalesRows({ ...scope.creators, influencerId: row.id }, new Date(`${monthKeys[0]}-01T00:00:00Z`)),
    // Creator Connections months matched to this creator, inside the brands this scope covers.
    db.creatorConnectionsMonth.findMany({ where: { influencerId: row.id, ...(scope.brandId ? { brandId: scope.brandId } : {}) }, select: { brandId: true, month: true, clicks: true, orders: true, salesUsd: true, commissionUsd: true } }),
    // Their Creator Connections content links, by the Amazon names linked to them, inside the same brands.
    contentLinksOf(row.id, scope.brandId, 10),
  ]);
  const measuredTotals = [...byCampaign].filter(([, totals]) => totals.clicks > 0 || totals.purchases > 0 || totals.productSales > 0);
  const measured = new Map(measuredTotals);
  const fromLinks =
    measuredTotals.length > 0
      ? measuredTotals.reduce(
          (all, [, totals]) => ({
            clicks: all.clicks + totals.clicks,
            detailPageViews: all.detailPageViews + totals.detailPageViews,
            addToCarts: all.addToCarts + totals.addToCarts,
            purchases: all.purchases + totals.purchases,
            unitsSold: all.unitsSold + totals.unitsSold,
            productSales: cents(all.productSales + totals.productSales),
          }),
          { clicks: 0, detailPageViews: 0, addToCarts: 0, purchases: 0, unitsSold: 0, productSales: 0 },
        )
      : null;
  const campaigns: CardCampaign[] = linked.map((link) => ({ ...link, numbers: campaignNumbers(measured.get(link.id), link.posts) }));
  const gifts = campaigns.flatMap((link) => link.gifts);
  const posts = campaigns.flatMap((link) => link.posts);
  const handLogged = campaigns.filter((link) => !measured.has(link.id)).flatMap((link) => link.posts);
  const handLoggedIds = new Set(handLogged.map((post) => post.id));
  // Gift value counts the gifts that went out; one still waiting for approval may lose items (gift-value.ts).
  const giftValue = giftsValue(row.campaigns.flatMap((link) => link.giftOrders).filter(giftWentOut));

  const stats: CreatorStats = {
    gifts: gifts.length,
    giftValueUsd: giftValue.usd ?? 0,
    posts: posts.length,
    delivered: campaigns.filter((link) => DELIVERED_STATUSES.has(link.status)).length,
    noContent: campaigns.filter((link) => link.status === "no_content").length,
    pending: campaigns.filter((link) => GIFT_IN_PROGRESS_STATUSES.has(link.status)).length,
    reach: sum(posts.map((post) => post.views)),
    engagements: sum(posts.map((post) => (post.likes ?? 0) + (post.comments ?? 0) + (post.shares ?? 0))),
    clicks: (fromLinks?.clicks ?? 0) + sum(handLogged.map((post) => post.clicks)),
    salesUsd: Math.round(((fromLinks?.productSales ?? 0) + sum(handLogged.map((post) => post.salesUsd))) * 100) / 100,
    followers: topFollowers(row.profiles),
    fitScore: campaigns.map((link) => link.fitScore).find((score): score is number => score !== null) ?? null,
    lastGiftAt: latestDate(gifts.map((gift) => gift.at)),
    amazonTier: row.amazonTier,
    stage: open?.status ?? null,
    dueDays: open?.nextActionDueAt && open.nextActionDueAt <= now ? Math.floor((now.getTime() - open.nextActionDueAt.getTime()) / DAY_MS) : null,
  };

  const message: CardMessageTarget | null = open
    ? {
        campaignCreatorId: open.id,
        influencerName: row.name,
        status: open.status,
        profiles: row.profiles.map(({ id, platform, handle }) => ({ id, platform, handle })),
        email: row.email,
        amazonCreator: isAmazonCreator(row),
        amazonHandle: row.amazonHandle,
        creatorConnections: open.campaign.creatorConnections,
        blockedReason: SEND_BLOCKED_STATUSES.has(open.status) ? "Do not contact." : null,
        purpose: suggestedTemplate(open.status, open.nextAction),
      }
    : null;

  return {
    amazon: amazonShown(scope.brandId),
    influencer: {
      id: row.id,
      name: row.name,
      email: row.email,
      location: row.location,
      usSignal: row.usSignal,
      amazonTier: row.amazonTier,
      amazonMonthlyGmvUsd: num(row.amazonMonthlyGmvUsd),
      amazonGmvDetail: row.amazonGmvDetail,
      amazonGmvAsOf: row.amazonGmvAsOf,
      affiliateQuote: row.affiliateQuote,
      createdAt: row.createdAt,
    },
    profiles: row.profiles,
    stats,
    verdict: rachnaVerdict(stats, now),
    figures: { content: contentCount(stats), contentRate: contentRate(stats), reachPerPost: reachPerPost(stats), reachMultiple: reachMultiple(stats), engagementRate: engagementRate(stats) },
    campaigns,
    months: monthlySeries(
      // Sales typed on posts count only where Attribution does not measure the campaign; Attribution's own sales sit beside them.
      [...gifts.map((gift) => ({ at: gift.at, kind: "gift" as const })), ...posts.map((post) => ({ at: post.at, kind: "post" as const, reach: post.views ?? 0, salesUsd: handLoggedIds.has(post.id) ? (post.salesUsd ?? 0) : 0 }))],
      6,
      now,
      linkSalesByMonth(linkRows, monthKeys),
    ),
    message,
    giftValue,
    fromLinks,
    connections: totalsByBrand(connectionRows.map((entry) => ({ ...entry, salesUsd: num(entry.salesUsd), commissionUsd: num(entry.commissionUsd) }))).map((entry) => ({ ...entry, brandName: brandName(entry.brandId) })),
    connectionLinks: {
      rows: contentLinks.rows.map((link) => ({ id: link.id, brandName: brandName(link.brandId), campaignName: link.campaignName, url: link.url, host: link.host, kind: CONTENT_KIND_LABEL[link.kind] })),
      total: contentLinks.total,
    },
  };
}
