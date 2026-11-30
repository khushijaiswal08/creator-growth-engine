import type { Platform, Prisma } from "@prisma/client";
import { type AttributionTotals, attributionByInfluencer } from "@/lib/amazon-stats";
import { type BrandScope, brandsIn, withinBrand } from "@/lib/brand-scope";
import { BRANDS } from "@/lib/brands";
import { contentCount, contentRate, type Grade, gradeFromRecord } from "@/lib/creator-card";
import { db } from "@/lib/db";
import { DAY_MS, dayValueInZone, latestDate, parseDayInZone } from "@/lib/format";
import { GIFT_VALUE_SELECT, giftsValue, giftWentOut, salesPerGiftDollar, type ValuedGift } from "@/lib/gift-value";
import { topFollowers } from "@/lib/profile-url";
import { resolvePeriod } from "@/lib/report-period";
import { describeTrackRecord, lastPostDay, trackRecordWhere } from "@/lib/track-record";

/**
 * The Creator ranking: every creator in view with what the portal recorded
 * (gifts, posts, follow-ups), what their Amazon tracking links sold (imported
 * Amazon Attribution files), and the creator's own Amazon tier and monthly sales
 * (typed in on the creator page with an "as of" date, or from the old sheet).
 *
 * The page and its CSV both come from loadRanking, so the file always matches
 * the screen. Sorting and filtering happen in memory, which is fine for the
 * roster today; move them into the database if the page gets slow.
 *
 * Money is kept brand by brand (two seller accounts): a creator who worked
 * with both brands gets one money figure per brand, never one added figure.
 */

export const SORTS = {
  posts: "Most content delivered",
  gifts: "Most gifts given",
  rate: "Best content rate",
  links: "Most sales from our links",
  perDollar: "Most sales per $ gifted",
  gmv: "Creator's own Amazon sales per month",
  followers: "Most followers",
  engagement: "Highest engagement",
  recent: "Most recent collaboration",
  added: "Newest added",
} as const;
export type SortKey = keyof typeof SORTS;
export const SORT_KEYS = Object.keys(SORTS) as SortKey[];

export const WORKED = { any: "Everyone", yes: "Worked with before", no: "Never gifted" } as const;
export type WorkedKey = keyof typeof WORKED;
export const WORKED_KEYS = Object.keys(WORKED) as WorkedKey[];

/** The period the link figures, posts and gifts are counted over. Content rate and the verdict stay all time. */
export const RANKING_PERIODS = { all: "All time", "90-days": "Last 90 days", "this-quarter": "This quarter" } as const;
export type RankingPeriodKey = keyof typeof RANKING_PERIODS;
export const RANKING_PERIOD_KEYS = Object.keys(RANKING_PERIODS) as RankingPeriodKey[];

export const TIER_ORDER = ["platinum", "gold", "silver", "bronze", "entry"];

type Range = { from: Date; to: Date };

/** A period choice as exact boundaries in the app time zone; null for all time. Unknown input means all time. */
export function rankingRange(key: string | undefined, now = new Date()): { key: RankingPeriodKey; label: string; range: Range | null } {
  if (key === "this-quarter") {
    const quarter = resolvePeriod("this-quarter", undefined, undefined, now);
    return { key, label: RANKING_PERIODS[key], range: { from: quarter.from, to: quarter.to } };
  }
  if (key === "90-days") {
    // Today and the 89 days before it, as whole days on the team's clock. Counting in calendar
    // days (not 90 x 24 hours) keeps the edges on midnight across a clock change.
    const today = new Date(`${dayValueInZone(now)}T12:00:00Z`);
    const day = (offset: number) => parseDayInZone(new Date(today.getTime() + offset * DAY_MS).toISOString().slice(0, 10))!;
    return { key, label: RANKING_PERIODS[key], range: { from: day(-89), to: day(1) } };
  }
  return { key: "all", label: RANKING_PERIODS.all, range: null };
}

/** The day a gift counts as sent: shipped, or delivered when no ship date is known (the rule Performance uses). */
export function giftSentDay(gift: { shippedAt: Date | null; deliveredAt: Date | null }): Date | null {
  return gift.shippedAt ?? gift.deliveredAt;
}

const inRange = (day: Date | null, range: Range | null) => range === null || (day !== null && day >= range.from && day < range.to);

/** Whether a (live) gift counts in the period: every live gift for all time, else by its sent day. */
export function giftInPeriod(gift: { shippedAt: Date | null; deliveredAt: Date | null }, range: Range | null): boolean {
  return inRange(range === null ? null : giftSentDay(gift), range);
}

/** Whether a post counts in the period, by the day it went up (or was added, when that is not known). */
export function postInPeriod(post: { postedAt: Date | null; createdAt: Date }, range: Range | null): boolean {
  return inRange(post.postedAt ?? post.createdAt, range);
}

/** One brand's money for one creator. */
export type BrandMoney = {
  brandId: string;
  /** Amazon price of the gifts counted (see gift-value.ts); null when none has a price. */
  giftUsd: number | null;
  /** Some gift had no price saved at approval and today's price was used. */
  currentPrice: boolean;
  orders: number;
  salesUsd: number;
  /** True when the creator's links in this brand have Amazon figures on file. */
  tracked: boolean;
  /** Sales from the links over the gift value; null without a tracking link or a priced gift. */
  perDollar: number | null;
};

/**
 * A creator's money brand by brand, in the portal's brand order. A brand shows up when the
 * creator had a gift counted there or their links there have figures; nothing is added across brands.
 */
export function moneyByBrand(gifts: readonly { brandId: string; gift: ValuedGift }[], links: ReadonlyMap<string, Pick<AttributionTotals, "purchases" | "productSales">>): BrandMoney[] {
  const money: BrandMoney[] = [];
  for (const brand of BRANDS) {
    const own = gifts.filter((entry) => entry.brandId === brand.id).map((entry) => entry.gift);
    const sold = links.get(brand.id);
    if (own.length === 0 && !sold) continue;
    const value = giftsValue(own);
    const salesUsd = sold?.productSales ?? 0;
    money.push({
      brandId: brand.id,
      giftUsd: value.usd,
      currentPrice: value.currentPrice,
      orders: sold?.purchases ?? 0,
      salesUsd,
      tracked: Boolean(sold),
      perDollar: sold ? salesPerGiftDollar(salesUsd, value.usd) : null,
    });
  }
  return money;
}

/** The biggest single-brand figure, for sorting (never a sum of the brands). */
export function topOf(money: readonly BrandMoney[], pick: (entry: BrandMoney) => number | null): number | null {
  let best: number | null = null;
  for (const entry of money) {
    const value = pick(entry);
    if (value !== null && (best === null || value > best)) best = value;
  }
  return best;
}

export type RankingProfile = { id: string; platform: Platform; handle: string; followers: number | null; engagementRate: number | null; country: string | null; bio: string | null };

export type RankingRow = {
  id: string;
  name: string;
  location: string | null;
  profiles: RankingProfile[];
  followers: number;
  engagement: number;
  /** Gifts that went out (shipped or delivered) counted in the period; for all time, every one that went out. */
  gifts: number;
  /** Live gifts ever, inside the scope: what "Worked with before" goes by. */
  giftsEver: number;
  /** All time: posts or delivered collaborations, whichever is more. In a period: posts that went up in it. */
  content: number;
  /** All time posts on file, for the hint when content is more than the posts. */
  postsEver: number;
  rate: number | null;
  record: { text: string } | null;
  grade: Grade;
  tier: string | null;
  gmv: number | null;
  /** The day the tier and monthly sales were checked, when one is on file. */
  gmvAsOf: Date | null;
  money: BrandMoney[];
  lastCollaboration: Date | null;
  added: Date;
  us: boolean;
};

const tierRank = (value: string | null) => (value ? TIER_ORDER.indexOf(value.toLowerCase()) : TIER_ORDER.length);

/**
 * Sorts rows biggest or newest first by the chosen sort (in place). "Reverse order" reverses only the creators
 * who have the sorted figure: creators with no figure (no tracking link, no per-$ figure, no content rate, no
 * own Amazon sales on file) always stay at the end, so the weakest real sellers come first, not blank rows.
 */
export function sortRanking<T extends Pick<RankingRow, "content" | "rate" | "followers" | "engagement" | "gifts" | "gmv" | "tier" | "money" | "lastCollaboration" | "added">>(rows: T[], sort: SortKey, reversed = false): T[] {
  const sales = (row: T) => topOf(row.money, (entry) => (entry.tracked ? entry.salesUsd : null)) ?? -1;
  const orders = (row: T) => topOf(row.money, (entry) => (entry.tracked ? entry.orders : null)) ?? -1;
  const perDollar = (row: T) => topOf(row.money, (entry) => entry.perDollar) ?? -1;
  const missing = (row: T): boolean => {
    switch (sort) {
      case "rate":
        return row.rate === null;
      case "gmv":
        return row.gmv === null;
      case "links":
        return topOf(row.money, (entry) => (entry.tracked ? entry.salesUsd : null)) === null;
      case "perDollar":
        return topOf(row.money, (entry) => entry.perDollar) === null;
      default:
        return false;
    }
  };
  const compare = (a: T, b: T): number => {
    switch (sort) {
      case "rate":
        return (b.rate ?? -1) - (a.rate ?? -1) || b.content - a.content;
      case "gmv":
        return (b.gmv ?? -1) - (a.gmv ?? -1) || tierRank(a.tier) - tierRank(b.tier);
      case "links":
        return sales(b) - sales(a) || orders(b) - orders(a) || b.content - a.content;
      case "perDollar":
        return perDollar(b) - perDollar(a) || sales(b) - sales(a) || b.content - a.content;
      case "followers":
        return b.followers - a.followers;
      case "engagement":
        return b.engagement - a.engagement;
      case "recent":
        return (b.lastCollaboration?.getTime() ?? 0) - (a.lastCollaboration?.getTime() ?? 0);
      case "gifts":
        return b.gifts - a.gifts || b.content - a.content || b.followers - a.followers;
      case "added":
        return b.added.getTime() - a.added.getTime();
      default:
        return b.content - a.content || (b.rate ?? -1) - (a.rate ?? -1) || b.followers - a.followers;
    }
  };
  const withFigure = rows.filter((row) => !missing(row)).sort(compare);
  const without = rows.filter(missing).sort(compare);
  if (reversed) withFigure.reverse();
  rows.splice(0, rows.length, ...withFigure, ...without);
  return rows;
}

export type RankingParams = {
  sort: SortKey;
  reversed: boolean;
  worked: WorkedKey;
  usOnly: boolean;
  tier: string;
  minFollowers: number;
  q: string;
  period: RankingPeriodKey;
  page: number;
};

/** The page's address bar choices, cleaned; anything unknown falls back to the default. */
export function rankingParams(params: Record<string, string | undefined>): RankingParams {
  return {
    sort: SORT_KEYS.includes(params.sort as SortKey) ? (params.sort as SortKey) : "posts",
    reversed: params.dir === "asc",
    worked: WORKED_KEYS.includes(params.worked as WorkedKey) ? (params.worked as WorkedKey) : "any",
    usOnly: params.us === "1",
    tier: (params.tier ?? "").toLowerCase(),
    minFollowers: Math.max(0, Number.parseInt(params.min ?? "0", 10) || 0),
    q: (params.q ?? "").trim().toLowerCase(),
    period: RANKING_PERIOD_KEYS.includes(params.period as RankingPeriodKey) ? (params.period as RankingPeriodKey) : "all",
    page: Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1),
  };
}

/** The choices back as an address bar query (defaults left out), for links and the CSV. */
export function rankingQuery(params: RankingParams): Record<string, string | undefined> {
  return {
    sort: params.sort,
    dir: params.reversed ? "asc" : undefined,
    worked: params.worked,
    us: params.usOnly ? "1" : undefined,
    tier: params.tier || undefined,
    min: params.minFollowers ? String(params.minFollowers) : undefined,
    q: params.q || undefined,
    period: params.period === "all" ? undefined : params.period,
    page: params.page > 1 ? String(params.page) : undefined,
  };
}

/** Every creator in view, filtered and sorted as chosen (all pages), plus the Amazon tiers seen for the tier chips. */
export async function loadRanking(view: BrandScope, params: RankingParams, now = new Date()): Promise<{ rows: RankingRow[]; tiers: string[]; period: ReturnType<typeof rankingRange> }> {
  const period = rankingRange(params.period, now);
  const live = { ...view.influencers, archived: false } satisfies Prisma.InfluencerWhereInput;
  const creators: Prisma.CampaignCreatorWhereInput = { AND: [view.creators, { influencer: live }] };
  const brands = brandsIn(view);

  // Posts and gifts are read flat (a few fields each) beside the roster, not nested under it.
  const [influencers, records, posts, gifts, linksByBrand] = await Promise.all([
    db.influencer.findMany({
      where: live,
      select: {
        id: true,
        name: true,
        location: true,
        createdAt: true,
        usSignal: true,
        amazonTier: true,
        amazonMonthlyGmvUsd: true,
        amazonGmvAsOf: true,
        // bio is read for the search box only.
        profiles: { select: { id: true, platform: true, handle: true, followers: true, engagementRate: true, country: true, bio: true }, orderBy: { platform: "asc" } },
      },
    }),
    trackRecordWhere({ influencer: live }, view),
    db.post.findMany({ where: { campaignCreator: creators }, select: { postedAt: true, createdAt: true, campaignCreator: { select: { influencerId: true } } } }),
    db.giftOrder.findMany({
      where: { status: { not: "cancelled" }, campaignCreator: creators },
      select: { shippedAt: true, deliveredAt: true, createdAt: true, ...GIFT_VALUE_SELECT, campaignCreator: { select: { influencerId: true, campaign: { select: { brandId: true } } } } },
    }),
    // One query per brand, so a creator's sales are never added across the two seller accounts.
    Promise.all(brands.map(async (brand) => [brand.id, await attributionByInfluencer(withinBrand(view, brand.id)?.creators ?? { id: { in: [] } }, period.range ?? undefined)] as const)),
  ]);

  const postsOf = new Map<string, { postedAt: Date | null; createdAt: Date }[]>();
  for (const post of posts) {
    const list = postsOf.get(post.campaignCreator.influencerId) ?? [];
    list.push(post);
    postsOf.set(post.campaignCreator.influencerId, list);
  }
  const giftsOf = new Map<string, typeof gifts>();
  for (const gift of gifts) {
    const list = giftsOf.get(gift.campaignCreator.influencerId) ?? [];
    list.push(gift);
    giftsOf.set(gift.campaignCreator.influencerId, list);
  }

  const rows = influencers
    .map((row): RankingRow => {
      const record = records.get(row.id);
      const followers = topFollowers(row.profiles);
      const engagement = Math.max(0, ...row.profiles.map((profile) => profile.engagementRate ?? 0));
      const ownPosts = postsOf.get(row.id) ?? [];
      const ownGifts = giftsOf.get(row.id) ?? [];
      const lastPost = lastPostDay(ownPosts);
      const lastGift = latestDate(ownGifts.map((gift) => gift.shippedAt ?? gift.createdAt));
      // Only gifts that went out count, for every period: a gift waiting for approval may still lose items.
      const counted = ownGifts.filter((gift) => giftWentOut(gift) && giftInPeriod(gift, period.range));
      const links = new Map<string, AttributionTotals>();
      for (const [brandId, totals] of linksByBrand) {
        const found = totals.get(row.id);
        if (found) links.set(brandId, found);
      }
      const us = row.usSignal !== null ? row.usSignal >= 60 : row.profiles.some((profile) => profile.country === "US") || /united states|\bUS\b|USA/i.test(row.location ?? "");
      return {
        id: row.id,
        name: row.name,
        location: row.location,
        profiles: row.profiles,
        followers,
        engagement,
        gifts: counted.length,
        giftsEver: record?.gifts ?? 0,
        content: period.range ? ownPosts.filter((post) => postInPeriod(post, period.range)).length : contentCount({ posts: record?.posts ?? 0, delivered: record?.delivered ?? 0 }),
        postsEver: record?.posts ?? 0,
        rate: contentRate({ delivered: record?.delivered ?? 0, noContent: record?.noContent ?? 0 }),
        record: describeTrackRecord(record),
        grade: gradeFromRecord(record, { followers, lastGiftAt: lastGift, amazonTier: row.amazonTier }),
        tier: row.amazonTier,
        gmv: row.amazonMonthlyGmvUsd === null ? null : Number(row.amazonMonthlyGmvUsd),
        gmvAsOf: row.amazonGmvAsOf,
        money: moneyByBrand(
          counted.map((gift) => ({ brandId: gift.campaignCreator.campaign.brandId, gift })),
          links,
        ),
        lastCollaboration: latestDate([lastPost, lastGift]),
        added: row.createdAt,
        us,
      };
    })
    .filter((row) => params.worked === "any" || (params.worked === "yes" ? row.giftsEver > 0 : row.giftsEver === 0))
    .filter((row) => !params.usOnly || row.us)
    .filter((row) => !params.tier || (row.tier ?? "").toLowerCase() === params.tier)
    .filter((row) => row.followers >= params.minFollowers)
    .filter((row) => !params.q || row.name.toLowerCase().includes(params.q) || row.profiles.some((profile) => profile.handle.includes(params.q) || (profile.bio ?? "").toLowerCase().includes(params.q)));

  sortRanking(rows, params.sort, params.reversed);
  const tiers = [...new Set(influencers.map((row) => row.amazonTier?.toLowerCase()).filter((value): value is string => Boolean(value)))].sort((a, b) => tierRank(a) - tierRank(b));
  return { rows, tiers, period };
}
