/**
 * The brands this portal serves. A campaign belongs to exactly one.
 *
 * amazonNames: how the brand is written on its Amazon listings.
 * otherLabels: other labels sold from the same Amazon account. Their listings
 * are kept in the product list but are not offered to creators unless someone
 * switches them on.
 * corners: the brand's own smaller labels that are not brands in this portal
 * yet. My Whimsical Corner is the company's (Ridhi's) and is not launched
 * (4 Dec 2026): only its Creator Connections campaign (pillow inserts) runs.
 * Its products are listed on the Cotton Print Club seller account, so its
 * figures sit under CPC with the corner's name shown beside them.
 */
export const BRANDS = [
  { id: "ridhi", name: "Ridhi Block Print", short: "Ridhi", amazonNames: ["ridhi"], otherLabels: ["fabricrush"], corners: [] },
  { id: "cotton-print-club", name: "Cotton Print Club", short: "CPC", amazonNames: ["cpc", "cotton print club"], otherLabels: [], corners: ["My Whimsical Corner"] },
] as const;

export type BrandId = (typeof BRANDS)[number]["id"];

export const DEFAULT_BRAND: BrandId = "ridhi";

export function isBrandId(value: string): value is BrandId {
  return BRANDS.some((brand) => brand.id === value);
}

export function brandName(id: string): string {
  return BRANDS.find((brand) => brand.id === id)?.name ?? id;
}

/** A brand's name, or the words for both brands when there is no brand. Headings pass "Both brands"; sentences use the lowercase default. */
export function brandsLabel(brandId: string | null, both = "both brands"): string {
  return brandId ? brandName(brandId) : both;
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

/** The brand's smaller label a Creator Connections campaign name starts with or contains ("My Whimsical Corner Block Print- ..."), if any. */
export function cornerOf(brandId: string, campaignName: string): string | null {
  const brand = BRANDS.find((candidate) => candidate.id === brandId);
  const corners: readonly string[] = brand?.corners ?? [];
  return corners.find((corner) => hasWord(campaignName, corner)) ?? null;
}
