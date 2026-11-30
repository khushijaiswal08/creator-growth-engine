import type { GiftOrderStatus, Prisma } from "@prisma/client";
import { attributionByAsin, monthsTouching } from "@/lib/amazon-stats";
import { db } from "@/lib/db";
import { DAY_MS, dayValueInZone, wholePercent } from "@/lib/format";
import { giftsSentWhere, postDay } from "@/lib/performance-stats";

/**
 * Which products earn content and sales: the "By product" table on Performance and its CSV section.
 *
 * One row per product (by SKU, with colour and size), for one brand at a time: a product belongs to one
 * brand, and money of the two seller accounts is never added together.
 *
 *   Units gifted        Items that went out in the period: gifts shipped in it (or delivered in it when no
 *                       ship date is on file), the same rule as the Gifts and money row. Item lines a person
 *                       did not approve are left out; undecided lines count (as in gift-value.ts). A gift
 *                       from before item lines (19 Nov 2026) counts its one product and quantity.
 *   Creators gifted     Campaign records (a creator in a campaign) that received the product.
 *   Creators who posted Of those, the ones with a post that went up on or after the day the gift arrived
 *                       (delivered, or shipped when no delivery date is on file), up to today. A post is
 *                       credited to every product in that creator's gift: posts do not say which product
 *                       they show, so the page says so in a note.
 *   Content rate        Creators who posted over creators gifted.
 *   Median days to post For each creator who posted, the days from the gift arriving to their first post after it.
 *   Gift value          At the Amazon price saved on the item when approved, else the product's current price
 *                       (the gift-value.ts rule), never our cost.
 *   Sales from links    Attribution sales in the period on this brand's creator links whose ASIN is this
 *                       product's ASIN. No such link at all: "no tagged links", never $0.
 *   Business Report     The brand's units ordered for this ASIN in the finished calendar months the period
 *                       touches that have a report (the report is monthly). A month still running cannot have
 *                       a report yet and is never asked for; a finished month without one is listed as missing,
 *                       so a partly uploaded period says which months its figure covers. Null when no month
 *                       of the period has a report.
 */

type PriceLike = { toNumber(): number } | number | null | undefined;

export type ProductInfo = { id: string; brandId: string; sku: string; title: string; color: string | null; size: string | null; asin: string | null; price: PriceLike };

/** One sent gift, as read for this table. */
export type ProductGift = {
  campaignCreatorId: string;
  status: GiftOrderStatus;
  quantity: number;
  shippedAt: Date | null;
  deliveredAt: Date | null;
  product: ProductInfo;
  lines: { quantity: number; approved: boolean | null; unitPriceUsd: PriceLike; product: ProductInfo }[];
};

export type ProductPost = { campaignCreatorId: string; postedAt: Date | null; createdAt: Date };

export type ProductRow = {
  product: Omit<ProductInfo, "price">;
  unitsGifted: number;
  creatorsGifted: number;
  creatorsPosted: number;
  /** Whole percent, or null when nobody was gifted. */
  contentRate: number | null;
  /** Whole days, or null when nobody posted after receiving it. */
  medianDaysToPost: number | null;
  /** US dollars to the cent, or null when no item has a price. */
  giftValueUsd: number | null;
  /** Some item had no saved price, so today's price was used. */
  currentPrice: boolean;
};

export type ProductStatsRow = ProductRow & {
  /** null: no creator link points at this product (or it has no ASIN). */
  linkSales: { salesUsd: number; orders: number; units: number } | null;
  /** null: no Business Report for any finished month of the period, or the product has no ASIN. */
  businessUnits: number | null;
};

export type ProductStats = {
  rows: ProductStatsRow[];
  /** The months the Business Report column adds up ("2026-10"): finished months of the period with a report. */
  businessMonths: string[];
  /** Finished months of the period with no Business Report uploaded yet. */
  businessMissing: string[];
  /** Months of the period not over yet: they cannot have a Business Report. */
  businessNotOver: string[];
  businessImported: boolean;
};

/**
 * Sorts the calendar months a period touches (plain dates, the first day at midnight UTC) into the ones with a
 * Business Report, the finished ones still missing one, and the ones not over yet (this month and later), on the
 * team's clock.
 */
export function businessMonthsFor(touched: Date[], reportedKeys: ReadonlySet<string>, now: Date): { reported: string[]; missing: string[]; notOver: string[] } {
  const current = dayValueInZone(now).slice(0, 7);
  const keys = touched.map((month) => month.toISOString().slice(0, 7));
  const finished = keys.filter((key) => key < current);
  return {
    reported: finished.filter((key) => reportedKeys.has(key)),
    missing: finished.filter((key) => !reportedKeys.has(key)),
    notOver: keys.filter((key) => key >= current),
  };
}

const cents = (price: PriceLike): number | null => {
  if (price === null || price === undefined) return null;
  const value = typeof price === "number" ? price : price.toNumber();
  return Number.isFinite(value) ? Math.round(value * 100) : null;
};

/** The items of a gift that count, with their price in cents (the gift-value.ts rule). Cancelled gifts count nothing. */
export function giftItems(gift: Pick<ProductGift, "status" | "quantity" | "product" | "lines">): { product: ProductInfo; quantity: number; savedCents: number | null; currentCents: number | null }[] {
  if (gift.status === "cancelled") return [];
  if (gift.lines.length === 0) return [{ product: gift.product, quantity: gift.quantity, savedCents: null, currentCents: cents(gift.product.price) }];
  return gift.lines.filter((line) => line.approved !== false).map((line) => ({ product: line.product, quantity: line.quantity, savedCents: cents(line.unitPriceUsd), currentCents: cents(line.product.price) }));
}

/** The day a gift reached the creator: delivered, or shipped when no delivery date is on file. */
export function receivedOn(gift: Pick<ProductGift, "shippedAt" | "deliveredAt">): Date | null {
  return gift.deliveredAt ?? gift.shippedAt;
}

/** Whole calendar days (app time zone) from one instant to a later one; negative when `to` is earlier. */
export function calendarDaysBetween(from: Date, to: Date): number {
  const day = (date: Date) => new Date(`${dayValueInZone(date)}T00:00:00Z`).getTime();
  return Math.round((day(to) - day(from)) / DAY_MS);
}

/** The middle value (the mean of the two middle values for an even count), rounded to a whole number; null for none. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Math.round(value);
}

/**
 * The per-product figures from the period's sent gifts and those creators' posts (pure, for tests).
 * Only products of `brandId` are counted. Sorted by units gifted, then SKU.
 */
export function productRows(gifts: ProductGift[], posts: ProductPost[], brandId: string): ProductRow[] {
  const postDays = new Map<string, Date[]>();
  for (const post of posts) postDays.set(post.campaignCreatorId, [...(postDays.get(post.campaignCreatorId) ?? []), postDay(post)]);

  type Working = { product: ProductInfo; units: number; valueCents: number | null; currentPrice: boolean; received: Map<string, Date | null> };
  const byProduct = new Map<string, Working>();
  for (const gift of gifts) {
    const arrived = receivedOn(gift);
    for (const item of giftItems(gift)) {
      if (item.product.brandId !== brandId) continue;
      const row = byProduct.get(item.product.id) ?? { product: item.product, units: 0, valueCents: null, currentPrice: false, received: new Map() };
      row.units += item.quantity;
      const price = item.savedCents ?? item.currentCents;
      if (price !== null) {
        row.valueCents = (row.valueCents ?? 0) + price * item.quantity;
        if (item.savedCents === null) row.currentPrice = true;
      }
      // The earliest arrival of this product for this creator in the period.
      const before = row.received.get(gift.campaignCreatorId);
      if (!row.received.has(gift.campaignCreatorId) || (arrived && (!before || arrived < before))) row.received.set(gift.campaignCreatorId, arrived ?? before ?? null);
      byProduct.set(item.product.id, row);
    }
  }

  const rows: ProductRow[] = [];
  for (const row of byProduct.values()) {
    const delays: number[] = [];
    for (const [creatorId, arrived] of row.received) {
      if (!arrived) continue;
      const after = (postDays.get(creatorId) ?? []).map((day) => calendarDaysBetween(arrived, day)).filter((days) => days >= 0);
      if (after.length > 0) delays.push(Math.min(...after));
    }
    const { id, brandId: rowBrand, sku, title, color, size, asin } = row.product;
    rows.push({
      product: { id, brandId: rowBrand, sku, title, color, size, asin },
      unitsGifted: row.units,
      creatorsGifted: row.received.size,
      creatorsPosted: delays.length,
      contentRate: wholePercent(delays.length, row.received.size),
      medianDaysToPost: median(delays),
      giftValueUsd: row.valueCents === null ? null : row.valueCents / 100,
      currentPrice: row.currentPrice,
    });
  }
  return rows.sort((a, b) => b.unitsGifted - a.unitsGifted || a.product.sku.localeCompare(b.product.sku));
}

const PRODUCT_SELECT = { id: true, brandId: true, sku: true, title: true, color: true, size: true, asin: true, price: true } as const;

/**
 * One brand's "By product" table for a period. `campaign` is the report's campaign filter (already inside the
 * viewer's scope, viewed(user).campaigns or one checked campaign); brandId must be a brand in that scope.
 */
export async function productStatsFor(range: { from: Date; to: Date }, campaign: Prisma.CampaignWhereInput, brandId: string, now = new Date()): Promise<ProductStats> {
  const scoped: Prisma.CampaignWhereInput = { AND: [campaign, { brandId }] };
  const gifts = await db.giftOrder.findMany({
    where: { ...giftsSentWhere(range), campaignCreator: { campaign: scoped } },
    select: {
      campaignCreatorId: true,
      status: true,
      quantity: true,
      shippedAt: true,
      deliveredAt: true,
      product: { select: PRODUCT_SELECT },
      lines: { orderBy: { position: "asc" }, select: { quantity: true, approved: true, unitPriceUsd: true, product: { select: PRODUCT_SELECT } } },
    },
  });
  const creatorIds = [...new Set(gifts.map((gift) => gift.campaignCreatorId))];
  const earliest = gifts.reduce<Date | null>((first, gift) => {
    const arrived = receivedOn(gift);
    return arrived && (!first || arrived < first) ? arrived : first;
  }, null);
  // Posts from a day before the earliest arrival (time zones), up to today.
  const posts = creatorIds.length && earliest
    ? await db.post.findMany({
        where: { campaignCreatorId: { in: creatorIds }, OR: [{ postedAt: { gte: new Date(earliest.getTime() - DAY_MS) } }, { postedAt: null, createdAt: { gte: new Date(earliest.getTime() - DAY_MS) } }] },
        select: { campaignCreatorId: true, postedAt: true, createdAt: true },
      })
    : [];
  const base = productRows(gifts, posts, brandId);

  const asins = [...new Set(base.map((row) => row.product.asin).filter((asin): asin is string => Boolean(asin)))];
  const months = monthsTouching(range);
  const current = dayValueInZone(now).slice(0, 7);
  // Only months that are over can have a Business Report.
  const finished = months.filter((month) => month.toISOString().slice(0, 7) < current);
  const spellings = [...new Set(asins.flatMap((asin) => [asin, asin.toUpperCase()]))];
  const [links, reportRows, uploadedMonths] = await Promise.all([
    attributionByAsin({ campaign: scoped }, asins, range),
    spellings.length && finished.length
      ? db.productMonthlySales.groupBy({ by: ["childAsin"], where: { brandId, month: { in: finished }, childAsin: { in: spellings } }, _sum: { unitsOrdered: true } })
      : Promise.resolve([]),
    finished.length ? db.productMonthlySales.groupBy({ by: ["month"], where: { brandId, month: { in: finished } } }) : Promise.resolve([]),
  ]);
  const business = businessMonthsFor(months, new Set(uploadedMonths.map((row) => row.month.toISOString().slice(0, 7))), now);
  const imported = business.reported.length;
  const unitsByAsin = new Map<string, number>();
  for (const row of reportRows) unitsByAsin.set(row.childAsin.toUpperCase(), (unitsByAsin.get(row.childAsin.toUpperCase()) ?? 0) + (row._sum.unitsOrdered ?? 0));

  return {
    rows: base.map((row) => {
      const asin = row.product.asin?.toUpperCase() ?? null;
      const totals = asin ? links.byAsin.get(asin) : undefined;
      return {
        ...row,
        linkSales: asin && links.tagged.has(asin) ? { salesUsd: totals?.productSales ?? 0, orders: totals?.purchases ?? 0, units: totals?.unitsSold ?? 0 } : null,
        businessUnits: asin && imported > 0 ? (unitsByAsin.get(asin) ?? 0) : null,
      };
    }),
    businessMonths: business.reported,
    businessMissing: business.missing,
    businessNotOver: business.notOver,
    businessImported: imported > 0,
  };
}

/** "Sage Green · 60 in" style detail under the SKU; empty when neither is known. */
export function variantLabel(product: { color: string | null; size: string | null }): string {
  return [product.color, product.size].filter(Boolean).join(" · ");
}
