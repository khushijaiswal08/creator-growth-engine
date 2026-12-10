import type { BrandScope } from "@/lib/brand-scope";
import { logActivity } from "@/lib/activity";
import { db } from "@/lib/db";
import { DAY_MS } from "@/lib/format";
import { OFFER_STATUS_WHERE, describeProduct } from "@/lib/product-list";
import { TERMINAL_STATUSES } from "@/lib/next-action";
import { cleanSelectionLimit, MAX_SELECTION_LIMIT, SELECTION_LINK_DAYS } from "@/lib/selection";

/** Most products the team can put on one creator's link. */
export const MAX_LINK_PRODUCTS = 60;

/** One product the team can put on a creator's link, as the Edit link box lists it. */
export type LinkProduct = { id: string; label: string; listingName: string | null; imageUrl: string | null };

export type LinkSettings = {
  limit: number;
  /** The creator's own products; empty means the campaign's. */
  productIds: string[];
  /** How many products the campaign itself offers on its links (0: every giftable product of the brand's kinds). */
  campaignProducts: number;
  products: LinkProduct[];
};

/**
 * What the Edit link box needs: the creator's limit and own list, and every product of the brand that can be offered
 * (giftable, in stock or unknown, with something to show), so the team can offer pieces outside the campaign's list.
 */
export async function loadLinkSettings(campaignCreatorId: string, scope: BrandScope): Promise<LinkSettings | null> {
  const creator = await db.campaignCreator.findFirst({
    where: { id: campaignCreatorId, ...scope.creators },
    select: { selectionLimit: true, selectionProductIds: true, campaign: { select: { brandId: true, featuredProductIds: true } } },
  });
  if (!creator) return null;
  const products = await db.product.findMany({
    where: { AND: [OFFER_STATUS_WHERE.offered, { brandId: creator.campaign.brandId }] },
    orderBy: [{ title: "asc" }, { color: "asc" }, { size: "asc" }],
    take: 2000,
    select: { id: true, title: true, color: true, size: true, listingName: true, imageUrl: true },
  });
  return {
    limit: creator.selectionLimit,
    productIds: creator.selectionProductIds,
    campaignProducts: creator.campaign.featuredProductIds.length,
    products: products.map((product) => ({ id: product.id, label: describeProduct(product), listingName: product.listingName, imageUrl: product.imageUrl })),
  };
}

export type SaveLinkResult = { ok: true } | { ok: false; error: string };

/**
 * Saves how many pieces a creator may choose and which products their link offers (10 Dec 2026, Yahika). The link
 * itself stays the same, so the creator's open page shows the new products on its next load and nothing new is
 * sent. A link that ran out but was never used is opened again for another 14 days, because the team edits it to
 * tell the creator to look again. Once the creator has chosen, the gift is changed in Gifts instead.
 */
export async function saveLinkSettings(
  campaignCreatorId: string,
  input: { limit: unknown; productIds: string[] | null },
  who: { userId: string; userName: string; scope: BrandScope },
  now = new Date(),
): Promise<SaveLinkResult> {
  const limit = cleanSelectionLimit(input.limit);
  if (limit === null) return { ok: false, error: `Choose how many pieces, from 1 to ${MAX_SELECTION_LIMIT}.` };
  const creator = await db.campaignCreator.findFirst({
    where: { id: campaignCreatorId, ...who.scope.creators },
    select: {
      id: true,
      status: true,
      influencerId: true,
      selectionToken: true,
      selectionUsedAt: true,
      selectionExpiresAt: true,
      campaign: { select: { brandId: true } },
      giftOrders: { where: { status: { not: "cancelled" } }, take: 1, select: { id: true } },
    },
  });
  if (!creator) return { ok: false, error: "This creator is no longer in the campaign." };
  if (creator.giftOrders.length > 0) return { ok: false, error: "The creator has already chosen. Change the gift in Gifts instead." };
  if (TERMINAL_STATUSES.has(creator.status)) return { ok: false, error: "This collaboration is closed." };

  let productIds: string[] = [];
  if (input.productIds !== null) {
    const wanted = [...new Set(input.productIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
    if (wanted.length === 0) return { ok: false, error: "Tick at least one product, or choose the campaign's products." };
    if (wanted.length > MAX_LINK_PRODUCTS) return { ok: false, error: `Choose at most ${MAX_LINK_PRODUCTS} products.` };
    // Only the brand's own products that can be offered: another brand's id, or one switched off, is refused.
    const found = await db.product.findMany({ where: { AND: [OFFER_STATUS_WHERE.offered, { brandId: creator.campaign.brandId }, { id: { in: wanted } }] }, select: { id: true } });
    if (found.length !== wanted.length) return { ok: false, error: "A product is no longer offered. Refresh and choose again." };
    productIds = wanted;
  }

  // A link that was made, never used and has run out is opened again with the same address.
  const reopen = Boolean(creator.selectionToken && !creator.selectionUsedAt && creator.selectionExpiresAt && creator.selectionExpiresAt <= now);
  await db.$transaction(async (tx) => {
    await tx.campaignCreator.update({
      where: { id: creator.id },
      data: {
        selectionLimit: limit,
        selectionProductIds: productIds,
        ...(reopen ? { selectionExpiresAt: new Date(now.getTime() + SELECTION_LINK_DAYS * DAY_MS) } : {}),
      },
    });
    await logActivity(tx, {
      userId: who.userId,
      kind: "note",
      campaignCreatorId: creator.id,
      influencerId: creator.influencerId,
      body: `${who.userName} edited the selection link: ${limit === 1 ? "1 piece" : `up to ${limit} pieces`}, ${productIds.length > 0 ? `${productIds.length} chosen ${productIds.length === 1 ? "product" : "products"}` : "the campaign's products"}${reopen ? ", and opened it again for 14 days" : ""}. The creator keeps the same link.`,
    });
  });
  return { ok: true };
}
