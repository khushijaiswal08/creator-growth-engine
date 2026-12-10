import type { CollaborationType, CreatorStatus, GiftOrderStatus, Platform, Prisma } from "@prisma/client";
import { type AttributionTotals, attributionByInfluencer } from "@/lib/amazon-stats";
import { type BrandScope, brandsIn, withinBrand } from "@/lib/brand-scope";
import { amazonShown, BRANDS, NO_AMAZON_TOOLS_BRANDS } from "@/lib/brands";
import { contentCount, contentRate, type Grade, GRADES, gradeFromRecord } from "@/lib/creator-card";
import { db } from "@/lib/db";
import { DAY_MS, dayValueInZone, latestDate, parseDayInZone } from "@/lib/format";
import { GIFT_VALUE_SELECT, giftsValue, giftWentOut, salesPerGiftDollar, type ValuedGift } from "@/lib/gift-value";
import { topFollowers } from "@/lib/profile-url";
import { resolvePeriod } from "@/lib/report-period";
import { CREATOR_STATUS_LABELS } from "@/lib/status";
import { loadSuppressions } from "@/lib/suppression";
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
 * Money is kept brand by brand: a creator who worked with more than one
 * brand gets one money figure per brand, never one added figure.
 */

/** Every sort, in neutral words: the "Order" choice says which end comes first. */
export const SORTS = {
  posts: "Content delivered",
  gifts: "Gifts given",
  rate: "Content rate",
  grade: "Rachna says",
  links: "Sales from our links",
  perDollar: "Sales per $ gifted",
  giftValue: "Gift value",
  gmv: "Creator's own Amazon sales per month",
  tier: "Amazon tier",
  followers: "Followers",
  engagement: "Engagement",
  recent: "Last worked with",
  added: "Date added",
  name: "Name",
} as const;
export type SortKey = keyof typeof SORTS;
export const SORT_KEYS = Object.keys(SORTS) as SortKey[];

/** The Sort by menu's sections. Every sort is in exactly one. */
export const SORT_GROUPS: { label: string; keys: SortKey[] }[] = [
  { label: "Our track record", keys: ["posts", "gifts", "rate", "grade"] },
  { label: "Amazon and sales", keys: ["links", "perDollar", "giftValue", "gmv", "tier"] },
  { label: "Size", keys: ["followers", "engagement"] },
  { label: "Dates and name", keys: ["recent", "added", "name"] },
];

/** The words for the two orders of a sort: dates read newest/oldest, the name reads A to Z. */
export function sortOrderWords(sort: string): { normal: string; reversed: string; normalShort: string; reversedShort: string } {
  if (sort === "recent" || sort === "added") return { normal: "Newest first", reversed: "Oldest first", normalShort: "newest first", reversedShort: "oldest first" };
  if (sort === "name") return { normal: "A to Z", reversed: "Z to A", normalShort: "A to Z", reversedShort: "Z to A" };
  return { normal: "High to low (top to bottom)", reversed: "Low to high (bottom to top)", normalShort: "high to low", reversedShort: "low to high" };
}

/** "Rachna says" best first. Took the gift, no post comes after New face: a known risk is below an unknown. */
export const GRADE_SORT_ORDER: Grade[] = ["star", "good", "mixed", "waiting", "new", "risky"];
export const GRADE_KEYS = Object.keys(GRADES) as Grade[];

export const WORKED = { any: "Everyone", yes: "Worked with before", no: "Never gifted" } as const;
export type WorkedKey = keyof typeof WORKED;
export const WORKED_KEYS = Object.keys(WORKED) as WorkedKey[];

/** The period the link figures, posts and gifts are counted over. Content rate and the verdict stay all time. */
export const RANKING_PERIODS = { all: "All time", "90-days": "Last 90 days", "this-quarter": "This quarter" } as const;
export type RankingPeriodKey = keyof typeof RANKING_PERIODS;
export const RANKING_PERIOD_KEYS = Object.keys(RANKING_PERIODS) as RankingPeriodKey[];

export const TIER_ORDER = ["platinum", "gold", "silver", "bronze", "entry"];

type Range = { from: Date; to: Date };

/**
 * The start (midnight on the team's clock) of the day `offset` days from today: -29 is the first day of "the last
 * 30 days", 1 is tomorrow. Counted in calendar days (not 24-hour steps), so the edges stay on midnight across a
 * clock change. A date on or after zoneDayStart(-(n - 1)) is less than n whole days ago by daysAgo.
 */
export function zoneDayStart(offset: number, now = new Date()): Date {
  const today = new Date(`${dayValueInZone(now)}T12:00:00Z`);
  return parseDayInZone(new Date(today.getTime() + offset * DAY_MS).toISOString().slice(0, 10))!;
}

/** A period choice as exact boundaries in the app time zone; null for all time. Unknown input means all time. */
export function rankingRange(key: string | undefined, now = new Date()): { key: RankingPeriodKey; label: string; range: Range | null } {
  if (key === "this-quarter") {
    const quarter = resolvePeriod("this-quarter", undefined, undefined, now);
    return { key, label: RANKING_PERIODS[key], range: { from: quarter.from, to: quarter.to } };
  }
  if (key === "90-days") {
    // Today and the 89 days before it, as whole days on the team's clock.
    return { key, label: RANKING_PERIODS[key], range: { from: zoneDayStart(-89, now), to: zoneDayStart(1, now) } };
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

/**
 * A creator's gifts as the ranking counts them: only gifts that went out (shipped or delivered), so a gift
 * still waiting for approval or ordering never makes someone "worked with". `counted` is the ones in the
 * period, `ever` every one that went out, `lastSent` the newest day one went out (shipped, else delivered,
 * else the day it was added when its status says it left without a date).
 */
export function rankingGifts<G extends { status: GiftOrderStatus; shippedAt: Date | null; deliveredAt: Date | null; createdAt: Date }>(gifts: readonly G[], range: Range | null): { counted: G[]; ever: number; lastSent: Date | null } {
  const out = gifts.filter((gift) => giftWentOut(gift));
  return {
    counted: out.filter((gift) => giftInPeriod(gift, range)),
    ever: out.length,
    lastSent: latestDate(out.map((gift) => gift.shippedAt ?? gift.deliveredAt ?? gift.createdAt)),
  };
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

/** One of the creator's campaigns inside the brand scope, for the "where they stand" filters. */
export type RankingCampaignLink = { campaignId: string; status: CreatorStatus; ownerId: string | null; deal: CollaborationType | null; warmth: string | null };

export type RankingRow = {
  id: string;
  name: string;
  location: string | null;
  profiles: RankingProfile[];
  followers: number;
  engagement: number;
  /** Gifts that went out (shipped or delivered) counted in the period; for all time, every one that went out. */
  gifts: number;
  /** Gifts that went out ever (any period), inside the scope: what "Worked with before" goes by. A gift still waiting for approval is not counted, as in `gifts`. */
  giftsEver: number;
  /** All time: posts or delivered collaborations, whichever is more. In a period: posts that went up in it. */
  content: number;
  /** All time content (posts or delivered collaborations, whichever is more), whatever the period: what "Posted for us" goes by. */
  contentEver: number;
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
  /** Whether an email is on file. The address itself is never carried on the row. */
  hasEmail: boolean;
  /** On the suppression list (email or handle), or unsubscribed or blacklisted in a campaign in view. */
  doNotContact: boolean;
  campaigns: RankingCampaignLink[];
};

/** Lower is better. A tier the portal does not know goes after the known ones; no tier goes last. */
const tierRank = (value: string | null) => {
  if (!value) return TIER_ORDER.length + 1;
  const index = TIER_ORDER.indexOf(value.toLowerCase());
  return index < 0 ? TIER_ORDER.length : index;
};

type SortableRow = Pick<RankingRow, "content" | "rate" | "followers" | "engagement" | "gifts" | "gmv" | "tier" | "money" | "lastCollaboration" | "added"> & Partial<Pick<RankingRow, "giftsEver" | "grade" | "name">>;

/** Whether a row has no figure for the sort: such rows go last in both orders. */
export function missingForSort(row: SortableRow, sort: SortKey): boolean {
  switch (sort) {
    case "posts":
      // Never gifted and nothing posted: no track record to rank. Gifted with nothing posted is a real 0.
      return row.giftsEver === 0 && row.content === 0;
    case "gifts":
      return row.giftsEver === 0;
    case "rate":
      return row.rate === null;
    case "gmv":
      return row.gmv === null;
    case "tier":
      return !row.tier;
    case "links":
      return topOf(row.money, (entry) => (entry.tracked ? entry.salesUsd : null)) === null;
    case "perDollar":
      return topOf(row.money, (entry) => entry.perDollar) === null;
    case "giftValue":
      return topOf(row.money, (entry) => entry.giftUsd) === null;
    case "followers":
      return !row.followers;
    case "engagement":
      return !row.engagement;
    case "recent":
      return row.lastCollaboration === null;
    default:
      return false;
  }
}

/**
 * Sorts rows biggest or newest first (A to Z for the name) by the chosen sort (in place). The reversed order
 * reverses only the creators who have the sorted figure: creators with no figure (see missingForSort) always
 * stay at the end, so the weakest real figures come first, not blank rows.
 */
export function sortRanking<T extends SortableRow>(rows: T[], sort: SortKey, reversed = false): T[] {
  const sales = (row: T) => topOf(row.money, (entry) => (entry.tracked ? entry.salesUsd : null)) ?? -1;
  const orders = (row: T) => topOf(row.money, (entry) => (entry.tracked ? entry.orders : null)) ?? -1;
  const perDollar = (row: T) => topOf(row.money, (entry) => entry.perDollar) ?? -1;
  const giftValue = (row: T) => topOf(row.money, (entry) => entry.giftUsd) ?? -1;
  const gradeRank = (row: T) => GRADE_SORT_ORDER.indexOf(row.grade ?? "new");
  const compare = (a: T, b: T): number => {
    switch (sort) {
      case "rate":
        return (b.rate ?? -1) - (a.rate ?? -1) || b.content - a.content;
      case "gmv":
        return (b.gmv ?? -1) - (a.gmv ?? -1) || tierRank(a.tier) - tierRank(b.tier);
      case "tier":
        return tierRank(a.tier) - tierRank(b.tier) || (b.gmv ?? -1) - (a.gmv ?? -1);
      case "links":
        return sales(b) - sales(a) || orders(b) - orders(a) || b.content - a.content;
      case "perDollar":
        return perDollar(b) - perDollar(a) || sales(b) - sales(a) || b.content - a.content;
      case "giftValue":
        return giftValue(b) - giftValue(a) || b.content - a.content;
      case "followers":
        return b.followers - a.followers;
      case "engagement":
        return b.engagement - a.engagement;
      case "grade":
        return gradeRank(a) - gradeRank(b) || b.content - a.content;
      case "recent":
        return (b.lastCollaboration?.getTime() ?? 0) - (a.lastCollaboration?.getTime() ?? 0);
      case "gifts":
        return b.gifts - a.gifts || b.content - a.content || b.followers - a.followers;
      case "added":
        return b.added.getTime() - a.added.getTime();
      case "name":
        return (a.name ?? "").localeCompare(b.name ?? "", "en", { sensitivity: "base" });
      default:
        return b.content - a.content || (b.rate ?? -1) - (a.rate ?? -1) || b.followers - a.followers;
    }
  };
  return sortBlanksLast(rows, compare, (row) => missingForSort(row, sort), reversed);
}

/**
 * Sorts rows in place by `compare` (the normal order: biggest, newest or A first). Rows `missing` a figure go
 * last in both orders: the reversed order reverses only the rows that have one. Shared by the ranking and the
 * Creators list, so blanks behave the same on both.
 */
export function sortBlanksLast<T>(rows: T[], compare: (a: T, b: T) => number, missing: (row: T) => boolean, reversed = false): T[] {
  const withFigure = rows.filter((row) => !missing(row)).sort(compare);
  const without = rows.filter((row) => missing(row)).sort(compare);
  if (reversed) withFigure.reverse();
  rows.splice(0, rows.length, ...withFigure, ...without);
  return rows;
}

/* ---------- Filters ---------- */

// Every filter's choices. "any" is the default and never goes in the address.
export const POSTED = { any: "Any", yes: "Yes, posted at least once", no: "Gifted, no content yet" } as const;
export const RATE_BANDS = { any: "Any", full: "100%", half: "50% or more", low: "Under 50%", none: "No rate yet" } as const;
export const GIFT_COUNTS = { any: "Any", one: "1 or more", two: "2 or more", none: "None" } as const;
export const LAST_WORKED = { any: "Any time", "30-days": "In the last 30 days", "90-days": "In the last 90 days", "6-months": "In the last 6 months", older: "More than 6 months ago", never: "Never" } as const;
export const ADDED = { any: "Any time", "30-days": "In the last 30 days", "90-days": "In the last 90 days" } as const;
export const PLATFORMS: Record<Platform, string> = { instagram: "Instagram", youtube: "YouTube", tiktok: "TikTok", facebook: "Facebook" };
// Facebook profiles exist only for post links (10 Dec 2026), so it is not one of the ranking filters.
export const PLATFORM_KEYS: Platform[] = ["instagram", "youtube", "tiktok"];
export const TIER_EXTRAS = { any: "Any tier on file", none: "No tier on file" } as const;
export const GMV = { any: "Any", yes: "Figure on file", recent: "Checked in the last 90 days", none: "No figure" } as const;
export const LINKS = { any: "Any", tracked: "Has a tracking link with figures", sold: "Made at least one sale", none: "No tracking figures" } as const;
export const US = { any: "Anywhere", yes: "In the US (best guess)", no: "Not in the US or not sure" } as const;
export const EMAIL = { any: "Any", yes: "Has email", no: "No email" } as const;
export const DNC = { any: "Show everyone", hide: "Hide do-not-contact", only: "Only do-not-contact" } as const;
export const DEALS = { any: "Any", gifted: "Gifted", affiliate: "Affiliate", paid: "Paid", none: "Not recorded" } as const;
export const WARMTHS = { any: "Any", hot: "Hot", warm: "Warm", cold: "Cold", none: "No reply logged" } as const;

/**
 * Follower bands: they only fill From and To. The cut-offs are the team's choice, not a platform rule. Both
 * ends count, so each band stops one short of the next one's start: 50,000 is in one band only.
 */
export const FOLLOWER_BANDS = {
  "under-10k": { label: "Under 10K", min: 0, max: 9_999 },
  "10k-50k": { label: "10K to 50K", min: 10_000, max: 49_999 },
  "50k-100k": { label: "50K to 100K", min: 50_000, max: 99_999 },
  "100k-plus": { label: "100K and over", min: 100_000, max: null },
} as const;
export type FollowerBand = keyof typeof FOLLOWER_BANDS;

/** Campaign stages in plain groups. Every creator status sits in exactly one group. */
export const STAGES = {
  "not-contacted": { label: "Not contacted yet", statuses: ["discovered", "scored", "approved", "review_later", "outreach_scheduled"] },
  waiting: { label: "Waiting for a reply", statuses: ["contacted", "follow_up_due"] },
  "no-reply": { label: "No reply", statuses: ["no_reply"] },
  talking: { label: "Talking", statuses: ["replied", "interested", "negotiating"] },
  agreed: { label: "Agreed", statuses: ["agreed", "address_collected"] },
  "on-the-way": { label: "Gift on its way", statuses: ["product_shipped", "content_expected"] },
  "content-in": { label: "Content in", statuses: ["content_received", "content_posted", "completed"] },
  "no-content": { label: "No content", statuses: ["no_content"] },
  "said-no": { label: "Said no", statuses: ["not_interested", "rejected"] },
  "cannot-reach": { label: "Cannot reach", statuses: ["invalid_contact", "bounced", "unsubscribed", "blacklisted", "duplicate"] },
  "on-hold": { label: "On hold", statuses: ["on_hold"] },
} as const satisfies Record<string, { label: string; statuses: readonly CreatorStatus[] }>;
export type StageKey = keyof typeof STAGES;
export const STAGE_KEYS = Object.keys(STAGES) as StageKey[];

/** The statuses in a stage group, with their portal labels, for the small print under the Stage filter. */
export function stageStatusLabels(stage: StageKey): string[] {
  return STAGES[stage].statuses.map((status) => CREATOR_STATUS_LABELS[status]);
}

const keysOf = <T extends object>(record: T) => Object.keys(record) as (keyof T & string)[];

export type RankingParams = {
  sort: SortKey;
  reversed: boolean;
  worked: WorkedKey;
  grade: Grade[];
  posted: keyof typeof POSTED;
  rate: keyof typeof RATE_BANDS;
  gifts: keyof typeof GIFT_COUNTS;
  last: keyof typeof LAST_WORKED;
  added: keyof typeof ADDED;
  minFollowers: number;
  /** null: no upper limit. */
  maxFollowers: number | null;
  platform: Platform[];
  /** Tier names (lowercase), plus "any" (a tier on file) and "none" (no tier on file). */
  tier: string[];
  gmv: keyof typeof GMV;
  links: keyof typeof LINKS;
  us: keyof typeof US;
  email: keyof typeof EMAIL;
  dnc: keyof typeof DNC;
  stage: StageKey[];
  /** A person's id, "none" for nobody assigned, or "" for anyone. */
  owner: string;
  /** A campaign id, or "" for all campaigns. */
  campaign: string;
  deal: keyof typeof DEALS;
  warmth: keyof typeof WARMTHS;
  q: string;
  period: RankingPeriodKey;
  page: number;
};

/** What the address bar (or a form) gives: one value, or several for a repeated key. */
export type RawRankingParams = Record<string, string | string[] | undefined>;

const firstOf = (raw: RawRankingParams, key: string): string | undefined => {
  const value = raw[key];
  return Array.isArray(value) ? value[0] : value;
};
/** A list choice: repeated keys and comma lists both work, lowercased, trimmed. */
const listOf = (raw: RawRankingParams, key: string): string[] => {
  const value = raw[key];
  const parts = Array.isArray(value) ? value : value ? [value] : [];
  return parts.flatMap((part) => part.split(",")).map((part) => part.trim().toLowerCase()).filter(Boolean);
};
function oneOf<K extends string>(keys: readonly K[], value: string | undefined, fallback: K): K {
  return keys.includes(value as K) ? (value as K) : fallback;
}
/** Known values only, in the fixed order of the keys, so the same choice always gives the same address. */
function someOf<K extends string>(keys: readonly K[], values: string[]): K[] {
  return keys.filter((key) => values.includes(key));
}
const whole = (text: string | undefined) => {
  const value = Number.parseInt(text ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
};
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TIER_NAME = /^[a-z][a-z ]{0,29}$/;

/** Tiers in the portal's order (unknown names after, A to Z), then "any" and "none". */
function orderTiers(values: string[]): string[] {
  const names = [...new Set(values.filter((value) => value !== "any" && value !== "none" && TIER_NAME.test(value)))].sort((a, b) => tierRank(a) - tierRank(b) || a.localeCompare(b));
  return [...names, ...(["any", "none"] as const).filter((extra) => values.includes(extra))];
}

/** The page's address bar choices, cleaned; anything unknown falls back to the default. */
export function rankingParams(params: RawRankingParams): RankingParams {
  const us = firstOf(params, "us");
  // The Filter panel sent without JavaScript names a size band instead of From and To; typed numbers win.
  const bandKey = firstOf(params, "band");
  const band = bandKey && !firstOf(params, "min") && !firstOf(params, "max") && bandKey in FOLLOWER_BANDS ? FOLLOWER_BANDS[bandKey as FollowerBand] : null;
  const max = band ? (band.max ?? 0) : whole(firstOf(params, "max"));
  const owner = firstOf(params, "owner") ?? "";
  const campaign = firstOf(params, "campaign") ?? "";
  return {
    sort: oneOf(SORT_KEYS, firstOf(params, "sort"), "posts"),
    reversed: firstOf(params, "dir") === "asc",
    worked: oneOf(WORKED_KEYS, firstOf(params, "worked"), "any"),
    grade: someOf(GRADE_KEYS, listOf(params, "grade")),
    posted: oneOf(keysOf(POSTED), firstOf(params, "posted"), "any"),
    rate: oneOf(keysOf(RATE_BANDS), firstOf(params, "rate"), "any"),
    gifts: oneOf(keysOf(GIFT_COUNTS), firstOf(params, "gifts"), "any"),
    last: oneOf(keysOf(LAST_WORKED), firstOf(params, "last"), "any"),
    added: oneOf(keysOf(ADDED), firstOf(params, "added"), "any"),
    minFollowers: band ? band.min : whole(firstOf(params, "min")),
    maxFollowers: max > 0 ? max : null,
    platform: someOf(PLATFORM_KEYS, listOf(params, "platform")),
    tier: orderTiers(listOf(params, "tier")),
    gmv: oneOf(keysOf(GMV), firstOf(params, "gmv"), "any"),
    links: oneOf(keysOf(LINKS), firstOf(params, "links"), "any"),
    us: us === "1" ? "yes" : us === "0" ? "no" : "any",
    email: oneOf(keysOf(EMAIL), firstOf(params, "email"), "any"),
    dnc: oneOf(keysOf(DNC), firstOf(params, "dnc"), "any"),
    stage: someOf(STAGE_KEYS, listOf(params, "stage")),
    owner: owner === "none" || ID.test(owner) ? owner : "",
    campaign: ID.test(campaign) ? campaign : "",
    deal: oneOf(keysOf(DEALS), firstOf(params, "deal"), "any"),
    warmth: oneOf(keysOf(WARMTHS), firstOf(params, "warmth"), "any"),
    q: (firstOf(params, "q") ?? "").trim().toLowerCase(),
    period: oneOf(RANKING_PERIOD_KEYS, firstOf(params, "period"), "all"),
    page: Math.max(1, Number.parseInt(firstOf(params, "page") ?? "1", 10) || 1),
  };
}

const notAny = (value: string) => (value === "any" ? undefined : value);
const joined = (values: readonly string[]) => (values.length > 0 ? values.join(",") : undefined);

/** The choices back as an address bar query (defaults left out, lists comma-joined), for links and the CSV. */
export function rankingQuery(params: RankingParams): Record<string, string | undefined> {
  return {
    sort: params.sort === "posts" ? undefined : params.sort,
    dir: params.reversed ? "asc" : undefined,
    worked: notAny(params.worked),
    grade: joined(params.grade),
    posted: notAny(params.posted),
    rate: notAny(params.rate),
    gifts: notAny(params.gifts),
    last: notAny(params.last),
    added: notAny(params.added),
    min: params.minFollowers ? String(params.minFollowers) : undefined,
    max: params.maxFollowers !== null ? String(params.maxFollowers) : undefined,
    platform: joined(params.platform),
    tier: joined(params.tier),
    gmv: notAny(params.gmv),
    links: notAny(params.links),
    us: params.us === "yes" ? "1" : params.us === "no" ? "0" : undefined,
    email: notAny(params.email),
    dnc: notAny(params.dnc),
    stage: joined(params.stage),
    owner: params.owner || undefined,
    campaign: params.campaign || undefined,
    deal: notAny(params.deal),
    warmth: notAny(params.warmth),
    q: params.q || undefined,
    period: params.period === "all" ? undefined : params.period,
    page: params.page > 1 ? String(params.page) : undefined,
  };
}

/** The defaults with the sort and its order kept: what "Clear all" goes to. */
export function clearedParams(params: RankingParams): RankingParams {
  return { ...rankingParams({}), sort: params.sort, reversed: params.reversed };
}

/** Brands whose team does not use the Amazon filters (Yahika's Ridhi): the panel leaves them out and the address bar's Amazon choices are ignored. */
export const NO_AMAZON_FILTER_BRANDS: readonly string[] = NO_AMAZON_TOOLS_BRANDS;

/** Whether the Amazon filters show in this view. All brands at once (an admin) keeps them. */
export function amazonFiltersShown(view: { brandId: string | null }): boolean {
  return amazonShown(view.brandId);
}

/** The Amazon sorts (tracking-link sales and the creator's own Amazon figures): left out of Ridhi's Sort menu. */
export const AMAZON_SORTS: readonly SortKey[] = ["links", "perDollar", "gmv", "tier"];

/** The Sort menu's sections for a view: without the Amazon sorts where the Amazon filters are off (gift value moves to "Our track record"). */
export function sortGroupsFor(amazon: boolean): { label: string; keys: SortKey[] }[] {
  if (amazon) return SORT_GROUPS;
  return SORT_GROUPS.filter((group) => group.label !== "Amazon and sales").map((group) => (group.label === "Our track record" ? { ...group, keys: [...group.keys, "giftValue"] } : group));
}

/** The choices with the Amazon filters (tier, own sales, our links) back at their defaults, and an Amazon sort back to the default sort. */
export function withoutAmazonFilters(params: RankingParams): RankingParams {
  const sort = AMAZON_SORTS.includes(params.sort) ? rankingParams({}).sort : params.sort;
  return { ...params, tier: [], gmv: "any", links: "any", sort };
}

/** The band the From and To boxes make, "custom" for any other pair, or "" for any size. */
export function followerBand(min: number, max: number | null): FollowerBand | "custom" | "" {
  if (!min && max === null) return "";
  for (const key of keysOf(FOLLOWER_BANDS)) {
    const band = FOLLOWER_BANDS[key];
    if (band.min === min && band.max === max) return key;
  }
  return "custom";
}

/** Whole days from the day of `day` to today, on the team's clock. */
export function daysAgo(day: Date, now = new Date()): number {
  return Math.round((Date.parse(`${dayValueInZone(now)}T00:00:00Z`) - Date.parse(`${dayValueInZone(day)}T00:00:00Z`)) / DAY_MS);
}

/** Six months, in days, for the "Last worked with" choices. */
const HALF_YEAR_DAYS = 182;

/** Whether any of the per-campaign filters (stage, owner, campaign, deal, reply mood) is on. */
function campaignFiltersOn(p: RankingParams): boolean {
  return p.stage.length > 0 || Boolean(p.owner) || Boolean(p.campaign) || p.deal !== "any" || p.warmth !== "any";
}

/**
 * Whether one campaign place meets every per-campaign filter chosen. They are judged on the same place, so
 * "Campaign B + Talking + Owner Yahika" needs a campaign where all three are true, not three different ones.
 */
export function linkMatches(link: RankingCampaignLink, p: RankingParams): boolean {
  if (p.stage.length > 0 && !p.stage.some((stage) => (STAGES[stage].statuses as readonly CreatorStatus[]).includes(link.status))) return false;
  if (p.owner === "none" ? link.ownerId !== null : p.owner && link.ownerId !== p.owner) return false;
  if (p.campaign && link.campaignId !== p.campaign) return false;
  if (p.deal === "none" ? link.deal !== null : p.deal !== "any" && link.deal !== p.deal) return false;
  if (p.warmth === "none" ? Boolean(link.warmth) : p.warmth !== "any" && link.warmth !== p.warmth) return false;
  return true;
}

/**
 * Whether a creator passes every filter chosen (AND between filters, OR inside a ticked list).
 * Rows are already inside the brand scope, so the campaign checks only see campaigns in view.
 */
export function matchesFilters(row: RankingRow, params: RankingParams, now = new Date()): boolean {
  const p = params;
  if (p.worked !== "any" && (p.worked === "yes" ? row.giftsEver === 0 : row.giftsEver > 0)) return false;
  if (p.grade.length > 0 && !p.grade.includes(row.grade)) return false;
  if (p.posted === "yes" && row.contentEver === 0) return false;
  if (p.posted === "no" && !(row.giftsEver > 0 && row.contentEver === 0)) return false;
  if (p.rate === "full" && row.rate !== 100) return false;
  if (p.rate === "half" && (row.rate === null || row.rate < 50)) return false;
  if (p.rate === "low" && (row.rate === null || row.rate >= 50)) return false;
  if (p.rate === "none" && row.rate !== null) return false;
  if (p.gifts === "one" && row.gifts < 1) return false;
  if (p.gifts === "two" && row.gifts < 2) return false;
  if (p.gifts === "none" && row.gifts !== 0) return false;
  if (p.last !== "any") {
    if (p.last === "never") {
      if (row.lastCollaboration !== null) return false;
    } else {
      if (row.lastCollaboration === null) return false;
      const days = daysAgo(row.lastCollaboration, now);
      const limit = p.last === "30-days" ? 30 : p.last === "90-days" ? 90 : HALF_YEAR_DAYS;
      if (p.last === "older" ? days < HALF_YEAR_DAYS : days >= limit) return false;
    }
  }
  if (p.added !== "any" && daysAgo(row.added, now) >= (p.added === "30-days" ? 30 : 90)) return false;
  if (p.minFollowers > 0 || p.maxFollowers !== null) {
    // A creator with no follower figure is left out once a size is chosen.
    if (!row.followers || row.followers < p.minFollowers || (p.maxFollowers !== null && row.followers > p.maxFollowers)) return false;
  }
  if (p.platform.length > 0 && !row.profiles.some((profile) => p.platform.includes(profile.platform))) return false;
  if (p.tier.length > 0) {
    const tier = row.tier ? row.tier.toLowerCase() : null;
    const ok = tier === null ? p.tier.includes("none") : p.tier.includes("any") || p.tier.includes(tier);
    if (!ok) return false;
  }
  if (p.gmv === "yes" && row.gmv === null) return false;
  if (p.gmv === "recent" && (row.gmv === null || row.gmvAsOf === null || daysAgo(row.gmvAsOf, now) >= 90)) return false;
  if (p.gmv === "none" && row.gmv !== null) return false;
  // Link sales are judged brand by brand, never added across the two seller accounts.
  if (p.links === "tracked" && !row.money.some((entry) => entry.tracked)) return false;
  if (p.links === "sold" && !row.money.some((entry) => entry.tracked && (entry.salesUsd > 0 || entry.orders > 0))) return false;
  if (p.links === "none" && row.money.some((entry) => entry.tracked)) return false;
  if (p.us === "yes" && !row.us) return false;
  if (p.us === "no" && row.us) return false;
  if (p.email === "yes" && !row.hasEmail) return false;
  if (p.email === "no" && row.hasEmail) return false;
  if (p.dnc === "hide" && row.doNotContact) return false;
  if (p.dnc === "only" && !row.doNotContact) return false;
  if (campaignFiltersOn(p) && !row.campaigns.some((link) => linkMatches(link, p))) return false;
  if (p.q && !(row.name.toLowerCase().includes(p.q) || row.profiles.some((profile) => profile.handle.toLowerCase().includes(p.q) || (profile.bio ?? "").toLowerCase().includes(p.q)))) return false;
  return true;
}

/** How many filters are on, for the "Filter (3)" button. The search and the period have their own chips and are not counted. */
export function activeFilterCount(params: RankingParams): number {
  const query = rankingQuery(params);
  const counted = ["worked", "grade", "posted", "rate", "gifts", "last", "added", "platform", "tier", "gmv", "links", "us", "email", "dnc", "stage", "owner", "campaign", "deal", "warmth"];
  return counted.filter((key) => query[key] !== undefined).length + (query.min !== undefined || query.max !== undefined ? 1 : 0);
}

/** Names for the people and campaigns in view, so chips read "Owner: Aditi", not an id. */
export type RankingNames = { owners: { id: string; name: string }[]; campaigns: { id: string; name: string }[] };

const count = (value: number) => value.toLocaleString("en-US");
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** The followers choice in words: "10K to 50K followers", or the custom numbers. */
export function followersWords(min: number, max: number | null): string | null {
  const band = followerBand(min, max);
  if (band === "") return null;
  if (band !== "custom") return `${FOLLOWER_BANDS[band].label} followers`;
  if (max === null) return `Followers: ${count(min)} and over`;
  if (!min) return `Followers: up to ${count(max)}`;
  return `Followers: ${count(min)} to ${count(max)}`;
}

/**
 * One chip per active choice in plain words, each with the choices that remain when it is removed.
 * The page draws them as links; the CSV lists the same words on its second line.
 */
export function filterChips(params: RankingParams, names: RankingNames): { label: string; without: RankingParams }[] {
  const p = params;
  const chips: { label: string; without: RankingParams }[] = [];
  const add = (label: string, change: Partial<RankingParams>) => chips.push({ label, without: { ...p, ...change, page: 1 } });
  if (p.period !== "all") add(RANKING_PERIODS[p.period], { period: "all" });
  if (p.worked !== "any") add(WORKED[p.worked], { worked: "any" });
  for (const grade of p.grade) add(`Rachna says: ${GRADES[grade].label}`, { grade: p.grade.filter((value) => value !== grade) });
  if (p.posted !== "any") add(p.posted === "yes" ? "Posted for us" : "Gifted, no content yet", { posted: "any" });
  if (p.rate !== "any") add(p.rate === "none" ? "No content rate yet" : `Content rate: ${lower(RATE_BANDS[p.rate])}`, { rate: "any" });
  if (p.gifts !== "any") add(`Gifts${p.period === "all" ? "" : " in period"}: ${lower(GIFT_COUNTS[p.gifts])}`, { gifts: "any" });
  if (p.last !== "any") add(p.last === "never" ? "Never worked with" : `Last worked with: ${lower(LAST_WORKED[p.last])}`, { last: "any" });
  if (p.added !== "any") add(`Added ${lower(ADDED[p.added])}`, { added: "any" });
  const followers = followersWords(p.minFollowers, p.maxFollowers);
  if (followers) add(followers, { minFollowers: 0, maxFollowers: null });
  for (const platform of p.platform) add(PLATFORMS[platform], { platform: p.platform.filter((value) => value !== platform) });
  for (const tier of p.tier) add(tier === "any" || tier === "none" ? `Amazon: ${lower(TIER_EXTRAS[tier])}` : `Amazon: ${capital(tier)}`, { tier: p.tier.filter((value) => value !== tier) });
  if (p.gmv !== "any") add(`Own Amazon sales: ${lower(GMV[p.gmv])}`, { gmv: "any" });
  if (p.links !== "any") add(`Our links: ${lower(LINKS[p.links])}`, { links: "any" });
  if (p.us !== "any") add(p.us === "yes" ? "In the US" : "Not in the US or not sure", { us: "any" });
  if (p.email !== "any") add(EMAIL[p.email], { email: "any" });
  if (p.dnc !== "any") add(p.dnc === "hide" ? "Do-not-contact hidden" : "Only do-not-contact", { dnc: "any" });
  for (const stage of p.stage) add(`Stage: ${STAGES[stage].label}`, { stage: p.stage.filter((value) => value !== stage) });
  if (p.owner) add(p.owner === "none" ? "Owner: nobody assigned" : `Owner: ${names.owners.find((owner) => owner.id === p.owner)?.name ?? "not in this view"}`, { owner: "" });
  if (p.campaign) add(`Campaign: ${names.campaigns.find((campaign) => campaign.id === p.campaign)?.name ?? "not in this view"}`, { campaign: "" });
  if (p.deal !== "any") add(p.deal === "none" ? "Deal: not recorded" : `Deal: ${DEALS[p.deal]}`, { deal: "any" });
  if (p.warmth !== "any") add(p.warmth === "none" ? "Reply mood: none logged" : `Reply mood: ${WARMTHS[p.warmth]}`, { warmth: "any" });
  if (p.q) add(`Search: ${p.q}`, { q: "" });
  return chips;
}

/* ---------- The Filter panel, described for the client component ---------- */

export type PanelOption = { value: string; label: string };
export type PanelControl =
  | { kind: "select"; param: string; label: string; help?: string; value: string; options: PanelOption[]; disabledNote?: string }
  | { kind: "checks"; param: string; label: string; help?: string; values: string[]; options: PanelOption[] }
  | { kind: "followers"; label: string; help?: string; min: string; max: string; bands: { value: string; label: string; min: string; max: string }[] };
export type PanelGroup = { title: string; controls: PanelControl[] };

/** What the panel can offer in this view: only choices with something behind them. */
export type PanelContext = RankingNames & { tiers: string[]; platforms: Platform[]; linksAvailable: boolean };

const options = <T extends Record<string, string>>(record: T, defaultLabel?: string): PanelOption[] =>
  keysOf(record).map((key) => ({ value: key === "any" ? "" : key, label: key === "any" ? `${defaultLabel ?? record[key]} (default)` : record[key] }));
const selected = (value: string) => (value === "any" ? "" : value);
/** The Filter panel group with the Amazon filters. */
const AMAZON_GROUP = "Amazon and sales";

/**
 * The Filter panel's groups and controls, with the current choices filled in. The client component only draws
 * this and turns the choices back into the address; every value it can send is one rankingParams reads.
 */
export function filterPanel(params: RankingParams, context: PanelContext, { period = true, amazon = true }: { period?: boolean; amazon?: boolean } = {}): PanelGroup[] {
  const p = params;
  const tierNames = orderTiers([...context.tiers, ...p.tier.filter((tier) => tier !== "any" && tier !== "none")]);
  const platforms = PLATFORM_KEYS.filter((platform) => context.platforms.includes(platform) || p.platform.includes(platform));
  const ownerKnown = !p.owner || p.owner === "none" || context.owners.some((owner) => owner.id === p.owner);
  const campaignKnown = !p.campaign || context.campaigns.some((campaign) => campaign.id === p.campaign);
  const usValue = p.us === "yes" ? "1" : p.us === "no" ? "0" : "";

  const groups: PanelGroup[] = [
    {
      title: "Period",
      controls: [
        {
          kind: "select",
          param: "period",
          label: "Count figures over",
          help: "Changes the gifts, content and link-sales figures, not who is listed. Content rate and Rachna's verdict stay all time.",
          value: p.period === "all" ? "" : p.period,
          options: RANKING_PERIOD_KEYS.map((key) => ({ value: key === "all" ? "" : key, label: key === "all" ? `${RANKING_PERIODS[key]} (default)` : RANKING_PERIODS[key] })),
        },
      ],
    },
    {
      title: "Track record with us",
      controls: [
        { kind: "select", param: "worked", label: "Worked with us", value: selected(p.worked), options: options(WORKED) },
        { kind: "checks", param: "grade", label: "Rachna says", help: "Tick one or more.", values: p.grade, options: GRADE_KEYS.map((grade) => ({ value: grade, label: GRADES[grade].label })) },
        { kind: "select", param: "posted", label: "Posted for us", value: selected(p.posted), options: options(POSTED) },
        { kind: "select", param: "rate", label: "Content rate", help: "All time. The bands are our choice.", value: selected(p.rate), options: options(RATE_BANDS) },
        { kind: "select", param: "gifts", label: p.period === "all" ? "Gifts (all time)" : "Gifts in this period", value: selected(p.gifts), options: options(GIFT_COUNTS) },
        { kind: "select", param: "last", label: "Last worked with", help: "History from the old sheet has no date, so it shows as Never.", value: selected(p.last), options: options(LAST_WORKED) },
        { kind: "select", param: "added", label: "Added to Setu", help: "Everyone imported from the sheets shares the import day.", value: selected(p.added), options: options(ADDED) },
      ],
    },
    {
      title: "Size",
      controls: [
        {
          kind: "followers",
          label: "Followers",
          help: "Creators with no follower figure are left out once a size is chosen. The bands are our choice, not a platform rule.",
          min: p.minFollowers ? String(p.minFollowers) : "",
          max: p.maxFollowers !== null ? String(p.maxFollowers) : "",
          bands: keysOf(FOLLOWER_BANDS).map((key) => ({ value: key, label: FOLLOWER_BANDS[key].label, min: FOLLOWER_BANDS[key].min ? String(FOLLOWER_BANDS[key].min) : "", max: FOLLOWER_BANDS[key].max !== null ? String(FOLLOWER_BANDS[key].max) : "" })),
        },
        // Only worth a choice when more than one platform is in view.
        ...(platforms.length > 1 ? [{ kind: "checks" as const, param: "platform", label: "Platform", values: p.platform, options: platforms.map((platform) => ({ value: platform, label: PLATFORMS[platform] })) }] : []),
      ],
    },
    {
      title: AMAZON_GROUP,
      controls: [
        {
          kind: "checks",
          param: "tier",
          label: "Amazon tier",
          values: p.tier,
          options: [...tierNames.map((tier) => ({ value: tier, label: capital(tier) })), { value: "any", label: TIER_EXTRAS.any }, { value: "none", label: TIER_EXTRAS.none }],
        },
        { kind: "select", param: "gmv", label: "Creator's own Amazon sales", help: "Figures from the old sheet have no date, so they do not count as checked lately.", value: selected(p.gmv), options: options(GMV) },
        {
          kind: "select",
          param: "links",
          label: "Sales from our links",
          help: "Judged brand by brand, in the period chosen.",
          value: selected(p.links),
          options: options(LINKS),
          disabledNote: context.linksAvailable || p.links !== "any" ? undefined : "Needs an Amazon Attribution file",
        },
      ],
    },
    {
      title: "Where they are and how to reach them",
      controls: [
        { kind: "select", param: "us", label: "In the US", help: "A best guess from the location text.", value: usValue, options: [{ value: "", label: `${US.any} (default)` }, { value: "1", label: US.yes }, { value: "0", label: US.no }] },
        { kind: "select", param: "email", label: "Email on file", value: selected(p.email), options: options(EMAIL) },
        { kind: "select", param: "dnc", label: "Do not contact", help: "Unsubscribed, blacklisted or on the do-not-contact list.", value: selected(p.dnc), options: options(DNC) },
      ],
    },
    {
      title: "Where they stand in our campaigns",
      controls: [
        { kind: "checks", param: "stage", label: "Stage", help: "Stage, owner, campaign, deal and reply mood are checked together: one of the creator's campaigns has to match them all.", values: p.stage, options: STAGE_KEYS.map((stage) => ({ value: stage, label: STAGES[stage].label })) },
        {
          kind: "select",
          param: "owner",
          label: "Owner",
          value: p.owner,
          options: [
            { value: "", label: "Anyone (default)" },
            ...context.owners.map((owner) => ({ value: owner.id, label: owner.name })),
            ...(ownerKnown ? [] : [{ value: p.owner, label: "Not in this view" }]),
            { value: "none", label: "Nobody assigned" },
          ],
        },
        {
          kind: "select",
          param: "campaign",
          label: "Campaign",
          value: p.campaign,
          options: [{ value: "", label: "All campaigns (default)" }, ...context.campaigns.map((campaign) => ({ value: campaign.id, label: campaign.name })), ...(campaignKnown ? [] : [{ value: p.campaign, label: "Not in this view" }])],
        },
        { kind: "select", param: "deal", label: "Deal type", help: "Only filled when someone records the deal.", value: selected(p.deal), options: options(DEALS) },
        { kind: "select", param: "warmth", label: "Reply mood (Rachna's suggestion)", help: "Rachna's reading of the last reply, never a decision.", value: selected(p.warmth), options: options(WARMTHS) },
      ],
    },
  ];
  // The Creators list shows all-time figures only, so it has no Period choice. Ridhi's ranking has no Amazon group.
  return groups.filter((group) => (period || group.title !== "Period") && (amazon || group.title !== AMAZON_GROUP));
}

/* ---------- Loading ---------- */

export type RankingResult = {
  rows: RankingRow[];
  /** Creators in view before any filter, for "Showing 37 of 1,355". */
  total: number;
  tiers: string[];
  platforms: Platform[];
  period: ReturnType<typeof rankingRange>;
} & RankingNames;

/** Every creator in view, filtered and sorted as chosen (all pages), plus what the Filter panel can offer in this view. */
export async function loadRanking(view: BrandScope, params: RankingParams, now = new Date()): Promise<RankingResult> {
  const period = rankingRange(params.period, now);
  const [loaded, campaigns] = await Promise.all([
    loadRankingRows(view, { archived: false }, period.range),
    db.campaign.findMany({ where: view.campaigns, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const { rows: all, tiers, platforms, owners } = loaded;
  const rows = all.filter((row) => matchesFilters(row, params, now));
  sortRanking(rows, params.sort, params.reversed);
  return { rows, total: all.length, tiers, platforms, period, owners, campaigns };
}

export type RankingRowsResult = {
  rows: RankingRow[];
  /** Tier names on file (lowercase, in the portal's order) and platforms among these creators. */
  tiers: string[];
  platforms: Platform[];
  /** The owners of these creators' campaigns in view, A to Z. */
  owners: { id: string; name: string }[];
};

/**
 * A ranking row for every creator in view that `where` picks (always inside the brand scope), unfiltered and
 * unsorted, with the figures counted over `range` (null: all time). The ranking reads every live creator; the
 * Creators list reads the ones its database filters left, when a filter or sort needs a ranking figure.
 */
export async function loadRankingRows(view: BrandScope, where: Prisma.InfluencerWhereInput, range: Range | null): Promise<RankingRowsResult> {
  const live = { AND: [view.influencers, where] } satisfies Prisma.InfluencerWhereInput;
  const creators: Prisma.CampaignCreatorWhereInput = { AND: [view.creators, { influencer: live }] };
  const brands = brandsIn(view);

  // Posts, gifts and campaign places are read flat (a few fields each) beside the roster, not nested under it.
  const [influencers, records, posts, gifts, places, linksByBrand] = await Promise.all([
    db.influencer.findMany({
      where: live,
      select: {
        id: true,
        name: true,
        // email is read for the yes/no filter and the do-not-contact check only; it never leaves this function.
        email: true,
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
    // Only campaign rows inside the scope, so the stage, owner, campaign, deal and mood filters never see another brand.
    db.campaignCreator.findMany({ where: creators, select: { influencerId: true, campaignId: true, status: true, ownerId: true, collaborationType: true, replyWarmth: true, owner: { select: { id: true, name: true } } } }),
    // One query per brand, so a creator's sales are never added across the two seller accounts.
    Promise.all(brands.map(async (brand) => [brand.id, await attributionByInfluencer(withinBrand(view, brand.id)?.creators ?? { id: { in: [] } }, range ?? undefined)] as const)),
  ]);

  const suppressions = await loadSuppressions(influencers.map((row) => ({ email: row.email, profiles: row.profiles })));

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
  const placesOf = new Map<string, RankingCampaignLink[]>();
  const owners = new Map<string, string>();
  for (const place of places) {
    const list = placesOf.get(place.influencerId) ?? [];
    list.push({ campaignId: place.campaignId, status: place.status, ownerId: place.ownerId, deal: place.collaborationType, warmth: place.replyWarmth });
    placesOf.set(place.influencerId, list);
    if (place.owner) owners.set(place.owner.id, place.owner.name);
  }

  const all = influencers.map((row): RankingRow => {
    const record = records.get(row.id);
    const followers = topFollowers(row.profiles);
    const engagement = Math.max(0, ...row.profiles.map((profile) => profile.engagementRate ?? 0));
    const ownPosts = postsOf.get(row.id) ?? [];
    const ownGifts = giftsOf.get(row.id) ?? [];
    const ownPlaces = placesOf.get(row.id) ?? [];
    const lastPost = lastPostDay(ownPosts);
    // Rachna's verdict reads every live gift, as on the creator card.
    const lastGift = latestDate(ownGifts.map((gift) => gift.shippedAt ?? gift.createdAt));
    // Only gifts that went out count, for every period and every gift filter: a gift waiting for approval may still lose items.
    const sent = rankingGifts(ownGifts, range);
    const counted = sent.counted;
    const links = new Map<string, AttributionTotals>();
    for (const [brandId, totals] of linksByBrand) {
      const found = totals.get(row.id);
      if (found) links.set(brandId, found);
    }
    const us = row.usSignal !== null ? row.usSignal >= 60 : row.profiles.some((profile) => profile.country === "US") || /united states|\bUS\b|USA/i.test(row.location ?? "");
    const contentEver = contentCount({ posts: record?.posts ?? 0, delivered: record?.delivered ?? 0 });
    return {
      id: row.id,
      name: row.name,
      location: row.location,
      profiles: row.profiles,
      followers,
      engagement,
      gifts: counted.length,
      giftsEver: sent.ever,
      content: range ? ownPosts.filter((post) => postInPeriod(post, range)).length : contentEver,
      contentEver,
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
      lastCollaboration: latestDate([lastPost, sent.lastSent]),
      added: row.createdAt,
      us,
      hasEmail: Boolean(row.email?.trim()),
      doNotContact: suppressions.reasonFor({ email: row.email, profiles: row.profiles }) !== null || ownPlaces.some((place) => place.status === "unsubscribed" || place.status === "blacklisted"),
      campaigns: ownPlaces,
    };
  });

  const tiers = [...new Set(influencers.map((row) => row.amazonTier?.toLowerCase()).filter((value): value is string => Boolean(value)))].sort((a, b) => tierRank(a) - tierRank(b));
  const platforms = PLATFORM_KEYS.filter((platform) => influencers.some((row) => row.profiles.some((profile) => profile.platform === platform)));
  return { rows: all, tiers, platforms, owners: [...owners].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)) };
}
