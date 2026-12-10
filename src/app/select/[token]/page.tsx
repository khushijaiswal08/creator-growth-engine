import type { Metadata } from "next";
import { headers } from "next/headers";
import { brandName } from "@/lib/brands";
import { db } from "@/lib/db";
import { inSavedOrder } from "@/lib/campaign-messages";
import { giftableProductsWhere } from "@/lib/gifts";
import { kindLabel } from "@/lib/product-kind";
import { productStyle } from "@/lib/product-style";
import { TERMINAL_STATUSES } from "@/lib/next-action";
import { callerIp, hitRateLimit, isRateLimited, RATE_LIMITS, recordHit } from "@/lib/rate-limit";
import { offeredProductIds, selectionLinkExpired } from "@/lib/selection";
import { websiteCollectionsFor } from "@/lib/website-collections";
import { menuCategories, menuKeysFor, WEBSITE_MENU_BRAND } from "@/lib/website-menu";
import { SelectionForm, type SelectableProduct, type SelectionCategory } from "./selection-form";

export const metadata: Metadata = { title: "Choose your product", robots: { index: false, follow: false } };

function Shell({ brand, children }: { brand: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl px-4 py-10">
      <p className="eyebrow mb-2">{brand}</p>
      <div className="card p-7">{children}</div>
    </main>
  );
}

/**
 * PUBLIC page: the creator's own product-selection link. The token in the
 * address is the only key, so the page shows nothing about the creator beyond
 * their first name, and nothing at all for an unknown, expired or used token.
 * Visits are rate limited per caller, and misses more tightly, so tokens
 * cannot be guessed by trying.
 */
export default async function SelectPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const ip = callerIp(await headers());

  if ((await isRateLimited(RATE_LIMITS.selectionMiss, ip)) || (await hitRateLimit(RATE_LIMITS.selectionView, ip))) {
    return (
      <Shell brand="Product selection">
        <h1 className="text-2xl">Please try again later</h1>
        <p className="mt-2 text-muted-foreground">Too many requests from this connection. The link will work again in a little while.</p>
      </Shell>
    );
  }

  const creator =
    token.length >= 20 && token.length <= 64
      ? await db.campaignCreator.findUnique({
          where: { selectionToken: token },
          select: {
            status: true,
            selectionExpiresAt: true,
            selectionUsedAt: true,
            selectionLimit: true,
            selectionProductIds: true,
            campaign: { select: { brandId: true, giftArticles: true, featuredProductIds: true, status: true } },
            influencer: { select: { name: true, archived: true } },
            giftOrders: { where: { status: { not: "cancelled" } }, take: 1, select: { id: true } },
          },
        })
      : null;

  if (
    !creator ||
    creator.influencer.archived ||
    creator.campaign.status === "archived" ||
    TERMINAL_STATUSES.has(creator.status) ||
    selectionLinkExpired(creator)
  ) {
    await recordHit(RATE_LIMITS.selectionMiss, ip);
    return (
      <Shell brand="Product selection">
        <h1 className="text-2xl">This link is no longer active</h1>
        <p className="mt-2 text-muted-foreground">
          Each link works once, for 14 days. If you have already chosen your gift, your choice is in and there is
          nothing more to do. Otherwise, reply to our message and we will send you a new one.
        </p>
      </Shell>
    );
  }

  const brand = brandName(creator.campaign.brandId);
  if (creator.giftOrders.length > 0) {
    return (
      <Shell brand={brand}>
        <h1 className="text-2xl">Thank you, your choice is in</h1>
        <p className="mt-2">We will send your tracking details as soon as it ships.</p>
        <p className="mt-2 text-muted-foreground">Need to change something? Reply to our message.</p>
      </Shell>
    );
  }

  // The creator's own list (10 Dec 2026), or the campaign's featured products, or the campaign's kinds
  // (giftableProductsWhere); recordSelection checks the same list.
  const offeredIds = offeredProductIds(creator);
  const found = await db.product.findMany({
    where: giftableProductsWhere({ ...creator.campaign, featuredProductIds: offeredIds }),
    // Best-stocked first, so what we have most of is what creators see first.
    orderBy: [{ stock: { sort: "desc", nulls: "last" } }, { title: "asc" }, { color: "asc" }, { size: "asc" }],
    select: { id: true, sku: true, title: true, listingName: true, color: true, size: true, amazonUrl: true, websiteUrl: true, imageUrl: true, imageUrls: true, stock: true },
  });

  // Featured products keep the order the team set; otherwise best-stocked first.
  const offered = offeredIds.length > 0 ? inSavedOrder(offeredIds, found) : found;
  // Kinds as the website names them: an old stored title ("Picture Frame") joins the new one ("Photo Frame").
  const named = offered.map((product) => ({ ...product, title: kindLabel(product.title) }));
  // Every SKU stays its own choice: two sizes of one print are two products, so each size is offered.
  // The main photo first, then the listing's other photos, for the full-screen view. Stock numbers stay on the
  // server: this page is public.
  const withStyle = named.map((product) => ({ ...product, style: productStyle(product.title, product.listingName, product.size) }));

  // 8 Dec 2026: Ridhi's link follows the ridhiblockprint.com menu (Dining Room, Bedroom, Seasonal...), with the
  // website's own collections; a product can be in several (a fall tablecloth is also a rectangle one).
  // Other brands keep one category per kind, the kinds with the most stock first.
  let categories: SelectionCategory[];
  let categoryKeys: (product: (typeof withStyle)[number]) => string[];
  if (creator.campaign.brandId === WEBSITE_MENU_BRAND) {
    const collections = await websiteCollectionsFor(creator.campaign.brandId);
    const keysOf = new Map(
      withStyle.map((product) => [product.id, menuKeysFor({ sku: product.sku, kind: product.title, style: product.style, listingName: product.listingName }, collections)]),
    );
    categories = menuCategories(new Set([...keysOf.values()].flat()));
    categoryKeys = (product) => keysOf.get(product.id) ?? [];
  } else {
    const totals = new Map<string, { stock: number; choices: number }>();
    for (const product of withStyle) {
      const total = totals.get(product.title) ?? { stock: 0, choices: 0 };
      totals.set(product.title, { stock: total.stock + (product.stock ?? 0), choices: total.choices + 1 });
    }
    categories = [...totals]
      .sort((a, b) => b[1].stock - a[1].stock || b[1].choices - a[1].choices || a[0].localeCompare(b[0]))
      .map(([title]) => ({ key: title, label: title, group: null }));
    categoryKeys = (product) => [product.title];
  }
  const products: SelectableProduct[] = withStyle.map((product) => ({
    id: product.id,
    title: product.title,
    listingName: product.listingName,
    color: product.color,
    size: product.size,
    amazonUrl: product.amazonUrl,
    websiteUrl: product.websiteUrl,
    imageUrl: product.imageUrl,
    style: product.style,
    categories: categoryKeys(product),
    photos: [...new Set([product.imageUrl, ...(product.imageUrls ?? [])].filter((url): url is string => Boolean(url)))],
  }));

  return (
    <Shell brand={brand}>
      <h1 className="text-[28px] leading-tight">Choose your gift</h1>
      <p className="mt-2 mb-6 text-muted-foreground">
        {creator.selectionLimit > 1 ? `Pick up to ${creator.selectionLimit} pieces` : "Pick the piece"} you would like from {brand} and tell us where to send it. It takes about a minute.
      </p>
      {products.length === 0 ? (
        <p>We are updating our list right now. Please reply to our message and we will help you choose.</p>
      ) : (
        <SelectionForm token={token} categories={categories} products={products} limit={Math.max(1, creator.selectionLimit)} />
      )}
    </Shell>
  );
}
