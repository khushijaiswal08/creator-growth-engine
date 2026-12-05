import type { GiftOrderStatus, Prisma } from "@prisma/client";
import { kindWhere } from "@/lib/product-kind";
import { OFFER_STATUS_WHERE } from "@/lib/product-list";
import type { StatusTone } from "@/lib/status";

export const GIFT_STATUS_LABELS: Record<GiftOrderStatus, string> = {
  needs_approval: "Needs approval",
  approved: "Approved, to order",
  ordered: "Ordered",
  shipped: "Shipped",
  delivered: "Delivered",
  exception: "Shipping problem",
  cancelled: "Cancelled",
};

export const GIFT_STATUS_TONES: Record<GiftOrderStatus, StatusTone> = {
  needs_approval: "warning",
  approved: "primary",
  ordered: "warning",
  shipped: "warning",
  delivered: "success",
  exception: "danger",
  cancelled: "neutral",
};

export const GIFT_STATUSES = Object.keys(GIFT_STATUS_LABELS) as GiftOrderStatus[];

/** Orders still in flight: not delivered and not cancelled. */
export const OPEN_GIFT_STATUSES: ReadonlySet<GiftOrderStatus> = new Set(["needs_approval", "approved", "ordered", "shipped", "exception"]);

/** How long after a gift the invite-back list waits before suggesting the same person again. */
export const REPEAT_GIFT_DAYS = 90;

const US_NAMES = new Set(["us", "usa", "u.s.", "u.s.a.", "united states", "united states of america", "america"]);

/** "usa" -> "United States". Other countries are kept as typed. */
export function normaliseCountry(raw: string): string {
  const clean = raw.trim();
  return US_NAMES.has(clean.toLowerCase()) ? "United States" : clean;
}

/** "Decorative_Pillow_Cover" -> "Decorative Pillow Cover". */
export function tidyTitle(raw: string): string {
  return raw.replace(/_/g, " ").replace(/\s+/g, " ").trim();
}

export function amazonUrlFor(asin: string | null): string | null {
  return asin ? `https://www.amazon.com/dp/${asin}` : null;
}

/**
 * Products a creator in this campaign may choose: the brand's products that
 * are offered (live on Amazon, switched on, not sold out, with a link or photo
 * to look at), narrowed to the campaign's product types when it names any.
 * When the campaign features products (5 Dec 2026) and the caller passes them, only those are offered,
 * still under the same rules; the team's own gift forms do not pass them, so a person can still enter any piece.
 */
export function giftableProductsWhere(campaign: { brandId: string; giftArticles: string[]; featuredProductIds?: string[] }): Prisma.ProductWhereInput {
  if (campaign.featuredProductIds && campaign.featuredProductIds.length > 0) {
    return { AND: [OFFER_STATUS_WHERE.offered, { brandId: campaign.brandId }, { id: { in: campaign.featuredProductIds } }] };
  }
  // The chosen kinds match old and new stored titles alike ("Picture Frame" and "Photo Frame": src/lib/product-kind.ts).
  if (campaign.giftArticles.length === 0) return { ...OFFER_STATUS_WHERE.offered, brandId: campaign.brandId };
  return { AND: [OFFER_STATUS_WHERE.offered, { brandId: campaign.brandId }, kindWhere(campaign.giftArticles)] };
}

/** Short reference used as the order id in the Amazon bulk file, so tracking can be matched back. */
export function giftReference(id: string): string {
  return `CGE-${id.slice(-10).toUpperCase()}`;
}

/**
 * The phone number as it goes into the Amazon file. The CSV writer puts an apostrophe before a value that
 * starts with "+", so a spreadsheet does not run it as a formula; Amazon would then receive "'+1 512...".
 * Dropping the leading "+" keeps the number (country code included) and needs no apostrophe.
 */
export function amazonPhoneNumber(phone: string | null): string | null {
  const plain = phone?.trim().replace(/^\+\s*/, "") ?? "";
  return plain || null;
}

type PriceLike = { toNumber(): number } | number | null;
type PricedGift = { quantity: number; product: { price: PriceLike }; lines?: { quantity: number; approved?: boolean | null; product: { price: PriceLike } }[] };

/**
 * Every product of a gift with its units. Gifts with several products (from 19 Nov 2026) carry
 * `lines`; older gifts hold one product on the gift itself.
 */
export function giftItems<T extends PricedGift>(gift: T): { product: T["product"]; quantity: number }[] {
  // An item a person did not approve never went out, so it is not counted.
  const kept = gift.lines?.filter((line) => line.approved !== false) ?? [];
  return kept.length > 0 ? kept.map((line) => ({ product: line.product as T["product"], quantity: line.quantity })) : [{ product: gift.product, quantity: gift.quantity }];
}

/** What the whole gift is worth at Amazon prices. One rule for every screen: see src/lib/gift-value.ts. */
export { giftValueUsd } from "@/lib/gift-value";
