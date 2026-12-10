/**
 * The brands this portal serves. A campaign belongs to exactly one.
 *
 * amazonNames: how the brand is written on its Amazon listings.
 * otherLabels: other labels sold from the same Amazon account. Their listings
 * are kept in the product list but are not offered to creators unless someone
 * switches them on.
 * sellerAccount: the brand whose Amazon seller account lists its products.
 * My Whimsical Corner (its own brand since 5 Dec 2026, led by its own
 * teammate) has no seller account of its own: its listings sit on Cotton Print
 * Club's, so CPC's reports and the ERP's CPC rows carry them (see
 * brandForListing).
 */
export const BRANDS = [
  { id: "ridhi", name: "Ridhi Block Print", short: "Ridhi", amazonNames: ["ridhi"], otherLabels: ["fabricrush"], sellerAccount: "ridhi" },
  { id: "cotton-print-club", name: "Cotton Print Club", short: "CPC", amazonNames: ["cpc", "cotton print club"], otherLabels: [], sellerAccount: "cotton-print-club" },
  { id: "my-whimsical-corner", name: "My Whimsical Corner", short: "MWC", amazonNames: ["whimsical corner"], otherLabels: [], sellerAccount: "cotton-print-club" },
] as const;

export type BrandId = (typeof BRANDS)[number]["id"];

export const DEFAULT_BRAND: BrandId = "ridhi";

export function isBrandId(value: string): value is BrandId {
  return BRANDS.some((brand) => brand.id === value);
}

export function brandName(id: string): string {
  return BRANDS.find((brand) => brand.id === id)?.name ?? id;
}

/** A brand's name, or the words for every brand when there is no brand. Headings pass "All brands"; sentences use the lowercase default. */
export function brandsLabel(brandId: string | null, all = "all brands"): string {
  return brandId ? brandName(brandId) : all;
}

/** A few letters for tight spaces, such as the narrow sidebar. */
export function brandShortName(id: string): string {
  return BRANDS.find((brand) => brand.id === id)?.short ?? id;
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
}

/**
 * Whether an Amazon listing is sold under this brand's own name. Amazon's
 * brand field decides when it is filled in; the listing name is the fallback.
 */
export function isOwnLabel(brandId: BrandId, listing: { brandName: string; name: string }): boolean {
  const brand = BRANDS.find((candidate) => candidate.id === brandId);
  if (!brand) return false;
  const named = brand.amazonNames.some((word) => hasWord(listing.brandName || listing.name, word));
  const other = brand.otherLabels.some((word) => hasWord(listing.brandName, word) || hasWord(listing.name, word));
  return named && !other;
}

/** The brand whose Amazon seller account lists this brand's products (itself, except for My Whimsical Corner). */
export function sellerAccountOf(id: BrandId): BrandId {
  return BRANDS.find((brand) => brand.id === id)?.sellerAccount ?? id;
}

/** Whether a listing (or a campaign name, passed as name) carries the brand's Amazon name as whole words. */
function carriesName(brand: (typeof BRANDS)[number], listing: { brandName: string; name: string }): boolean {
  return brand.amazonNames.some((word) => hasWord(listing.brandName, word) || hasWord(listing.name, word));
}

/**
 * The brand, other than the account's owner, that is listed on this seller account and whose name the
 * listing carries ("The Whimsical Corner Pillow Insert" on CPC's account is My Whimsical Corner's), if any.
 */
export function guestBrandOf(account: BrandId, listing: { brandName: string; name: string }): BrandId | null {
  return BRANDS.find((brand) => brand.id !== account && brand.sellerAccount === account && carriesName(brand, listing))?.id ?? null;
}

/**
 * The brand a listing belongs to when it arrives under fileBrand (an Amazon report uploaded for a brand, or
 * an ERP row's brand). A brand without a seller account of its own wins when the listing carries its name as
 * words; otherwise the listing stays with fileBrand. Ridhi's listings never move: no brand shares its account.
 */
export function brandForListing(fileBrand: BrandId, listing: { brandName: string; name: string }): BrandId {
  return guestBrandOf(sellerAccountOf(fileBrand), listing) ?? fileBrand;
}

/**
 * Brands whose team uses no Amazon creator tools (10 Dec 2026, Yahika: Ridhi runs no Creator Connections and does not
 * track Amazon sales here): no Amazon sales report, no Creator Connections, no Amazon handle, tier or sales on creators,
 * no Amazon filters or columns. Gift shipping through Amazon (MCF) and Amazon product links stay for every brand.
 */
export const NO_AMAZON_TOOLS_BRANDS: readonly string[] = ["ridhi"];

/** Whether the Amazon creator tools show for this brand, or this view (null: every brand at once, as admins see it). */
export function amazonShown(brandId: string | null | undefined): boolean {
  return brandId === null || brandId === undefined || !NO_AMAZON_TOOLS_BRANDS.includes(brandId);
}
