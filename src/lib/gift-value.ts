import type { GiftOrderStatus } from "@prisma/client";

/**
 * What a gift is worth, the one rule every screen uses (creator card, Creators
 * table, Performance).
 *
 * The value is the Amazon selling price of the products, not what the products
 * cost us. Each item line keeps the price it had when a person approved it
 * (GiftOrderLine.unitPriceUsd, from 30 Nov 2026), so a later price change in
 * Admin > Products never changes a gift already given. A line from before then
 * has no saved price and is valued at the product's current price; the result
 * says so (`currentPrice`), so a page can mark the figure.
 *
 * Counted: the items that went out (approved, or undecided lines of gifts from
 * before items were approved one by one; the same rule as SENT_LINES in
 * gift-flow.ts). An item a person did not approve is left out. Screens that add up
 * gift value count only gifts that went out (giftWentOut below). A gift from
 * before 19 Nov 2026 has no item lines: its one product and quantity count,
 * once. A cancelled gift counts nothing.
 */

/** The words shown beside every gift value. */
export const GIFT_VALUE_LABEL = "Amazon price, not our cost";

type PriceLike = { toNumber(): number } | number | null | undefined;

export type ValuedGift = {
  status?: GiftOrderStatus;
  quantity: number;
  product: { price: PriceLike };
  lines?: { quantity: number; approved?: boolean | null; unitPriceUsd?: PriceLike; product: { price: PriceLike } }[];
};

export type GiftValue = {
  /** US dollars, to the cent; null when nothing counted has a price. */
  usd: number | null;
  /** True when some counted item had no saved price and the product's current price was used. */
  currentPrice: boolean;
  /** Counted items with no price at all (neither saved nor current). */
  unpriced: number;
};

/** The Prisma select that gives giftValue everything it needs. */
export const GIFT_VALUE_SELECT = {
  status: true,
  quantity: true,
  product: { select: { price: true } },
  lines: { select: { quantity: true, approved: true, unitPriceUsd: true, product: { select: { price: true } } } },
} as const;

const cents = (price: PriceLike): number | null => {
  if (price === null || price === undefined) return null;
  const value = typeof price === "number" ? price : price.toNumber();
  return Number.isFinite(value) ? Math.round(value * 100) : null;
};

/** One gift's value. */
export function giftValue(gift: ValuedGift): GiftValue {
  if (gift.status === "cancelled") return { usd: null, currentPrice: false, unpriced: 0 };
  const lines = gift.lines ?? [];
  const items =
    lines.length > 0
      ? lines.filter((line) => line.approved !== false).map((line) => ({ quantity: line.quantity, saved: cents(line.unitPriceUsd), current: cents(line.product.price) }))
      : [{ quantity: gift.quantity, saved: null, current: cents(gift.product.price) }];
  let total: number | null = null;
  let currentPrice = false;
  let unpriced = 0;
  for (const item of items) {
    const price = item.saved ?? item.current;
    if (price === null) {
      unpriced += 1;
      continue;
    }
    if (item.saved === null) currentPrice = true;
    total = (total ?? 0) + price * item.quantity;
  }
  return { usd: total === null ? null : total / 100, currentPrice, unpriced };
}

/** One gift's value in dollars, or null when nothing counted has a price. */
export function giftValueUsd(gift: ValuedGift): number | null {
  return giftValue(gift).usd;
}

/** Several gifts added up (cancelled ones count nothing). Only ever pass gifts of one brand. */
export function giftsValue(gifts: Iterable<ValuedGift>): GiftValue {
  let total: number | null = null;
  let currentPrice = false;
  let unpriced = 0;
  for (const gift of gifts) {
    const value = giftValue(gift);
    if (value.usd !== null) total = (total ?? 0) + Math.round(value.usd * 100);
    currentPrice ||= value.currentPrice;
    unpriced += value.unpriced;
  }
  return { usd: total === null ? null : total / 100, currentPrice, unpriced };
}

/**
 * Whether a gift went out to the creator: not cancelled, and shipped or delivered (a ship or delivery date on
 * file, or a status that says so). A gift still waiting for approval, approved or ordered has not gone out, so
 * its value is not counted yet: its items may still be turned down. The same rule as giftsSentWhere on
 * Performance, without the period.
 */
export function giftWentOut(gift: { status: GiftOrderStatus; shippedAt: Date | null; deliveredAt: Date | null }): boolean {
  if (gift.status === "cancelled") return false;
  return gift.shippedAt !== null || gift.deliveredAt !== null || gift.status === "shipped" || gift.status === "delivered" || gift.status === "exception";
}

/** Sales over gift value, one decimal ("3.1"), or null when either side is missing or the gifts have no value. */
export function salesPerGiftDollar(salesUsd: number | null, giftUsd: number | null): number | null {
  if (salesUsd === null || giftUsd === null || giftUsd <= 0) return null;
  return Math.round((salesUsd / giftUsd) * 10) / 10;
}
