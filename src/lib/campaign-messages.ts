import { kindLabel } from "@/lib/product-kind";

/**
 * Campaign messages (5 Dec 2026, Yahika): an event campaign such as "Christmas 2026" has its own wording and its
 * own products. Pure helpers only, so the rules can be tested without a database or the network.
 */

/** Most products one campaign may feature: enough for an event, short enough for a DM. */
export const MAX_FEATURED = 40;

const ASIN_RE = /^[A-Z0-9]{10}$/;

/** Amazon's short-link hosts. Only these are ever fetched to find where a pasted link leads. */
const SHORT_HOSTS = new Set(["a.co", "amzn.to", "amzn.eu", "amzn.com"]);

/** amazon.com, www.amazon.co.uk, smile.amazon.de: an Amazon store front (any country). */
function isAmazonHost(host: string): boolean {
  return /^(?:[a-z0-9-]+\.)?amazon\.(?:com|ca|com\.mx|com\.br|co\.uk|de|fr|it|es|nl|se|pl|com\.be|ie|in|ae|sa|eg|com\.tr|co\.jp|sg|com\.au)$/i.test(host);
}

/** A host a short link may lead through: Amazon's short-link services or an Amazon store front. */
export function isAllowedLinkHost(host: string): boolean {
  const lower = host.toLowerCase();
  return SHORT_HOSTS.has(lower) || isAmazonHost(lower);
}

/** The ASIN inside an Amazon address: /dp/X, /gp/product/X, /gp/aw/d/X, ?asin=X or ?lp_asin=X. */
export function asinFromUrl(url: URL): string | null {
  const path = /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/asin|o\/ASIN)\/([A-Za-z0-9]{10})(?:[/?#]|$)/i.exec(url.pathname);
  if (path) return path[1].toUpperCase();
  for (const key of ["asin", "lp_asin", "ASIN"]) {
    const value = url.searchParams.get(key)?.trim().toUpperCase();
    if (value && ASIN_RE.test(value)) return value;
  }
  return null;
}

/** What one pasted line is: an ASIN, a short link still to follow, or nothing usable. */
export type ParsedLine = { kind: "asin"; asin: string } | { kind: "short"; url: string } | { kind: "invalid" };

export function parseProductLine(raw: string): ParsedLine {
  const line = raw.trim();
  // A bare ASIN; it has a digit, so a 10-letter word such as "tablecloth" is not mistaken for one.
  if (ASIN_RE.test(line.toUpperCase()) && /\d/.test(line)) return { kind: "asin", asin: line.toUpperCase() };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(line) ? line : `https://${line}`);
  } catch {
    return { kind: "invalid" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { kind: "invalid" };
  const host = url.hostname.toLowerCase();
  if (SHORT_HOSTS.has(host)) return { kind: "short", url: url.toString() };
  if (!isAmazonHost(host)) return { kind: "invalid" };
  const asin = asinFromUrl(url);
  return asin ? { kind: "asin", asin } : { kind: "invalid" };
}

type FetchLike = (input: string, init: RequestInit) => Promise<Pick<Response, "status" | "headers">>;

/**
 * Follows an Amazon short link (a.co, amzn.to...) to the product it points at and returns its ASIN, or null.
 * Redirects are followed by hand so every hop can be checked: each must stay on Amazon's own hosts, at most
 * `maxHops` are followed, and the whole lookup gives up after `timeoutMs`. No cookies or user data are sent.
 */
export async function resolveShortLink(
  link: string,
  fetchImpl: FetchLike = fetch,
  { maxHops = 4, timeoutMs = 4000 }: { maxHops?: number; timeoutMs?: number } = {},
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current: URL;
    try {
      current = new URL(link);
    } catch {
      return null;
    }
    for (let hop = 0; hop <= maxHops; hop++) {
      if (current.protocol !== "https:" && current.protocol !== "http:") return null;
      if (!isAllowedLinkHost(current.hostname)) return null;
      const asin = isAmazonHost(current.hostname) ? asinFromUrl(current) : null;
      if (asin) return asin;
      if (hop === maxHops) return null;
      const response = await fetchImpl(current.toString(), {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        headers: { accept: "text/html" },
        signal: controller.signal,
      });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (!location) return null;
      current = new URL(location, current);
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** A product as {campaign_products} needs it. */
export type FeaturedProduct = { asin: string | null; color: string | null; title: string; archived: boolean; giftable: boolean; stock: number | null };

/** Live on Amazon, offered to creators and not sold out (stock unknown counts as available). */
export function isAvailable(product: Pick<FeaturedProduct, "archived" | "giftable" | "stock">): boolean {
  return !product.archived && product.giftable && (product.stock === null || product.stock > 0);
}

/**
 * {campaign_products}: one line per featured product that can be sent, in the order the team set:
 * "• Red Tablecloth – https://www.amazon.com/dp/B0...". A product without an ASIN has no link to show, so it is left out.
 */
export function campaignProductsText(products: FeaturedProduct[]): string {
  return products
    .filter((product) => product.asin && isAvailable(product))
    .map((product) => {
      const words = [product.color, kindLabel(product.title)].map((part) => (part ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
      const name = words.length ? words.join(" ") : "Our pick";
      return `• ${name} – https://www.amazon.com/dp/${product.asin}`;
    })
    .join("\n");
}

/** Products in the saved order of `ids`; ids with no product (removed since) are skipped. */
export function inSavedOrder<T extends { id: string }>(ids: string[], products: T[]): T[] {
  const byId = new Map(products.map((product) => [product.id, product]));
  return ids.map((id) => byId.get(id)).filter((product): product is T => product !== undefined);
}

type MergeTemplate = { id: string; campaignId?: string | null; replacesId?: string | null; archived?: boolean };

/**
 * The templates the Message window offers for a creator in campaign `campaignId`: that campaign's own live
 * templates first, then the general ones no live campaign version replaces. Another campaign's templates never
 * appear, and archived ones are ignored (a campaign copy is archived to use the general message again).
 */
export function mergeTemplates<T extends MergeTemplate>(general: T[], campaignTemplates: T[], campaignId: string | null): T[] {
  const own = campaignId ? campaignTemplates.filter((template) => template.campaignId === campaignId && !template.archived) : [];
  const replaced = new Set(own.map((template) => template.replacesId).filter(Boolean));
  const rest = general.filter((template) => !template.campaignId && !template.archived && !replaced.has(template.id));
  return [...own, ...rest];
}

/** Query parameters that only track a click; removed so a saved store link stays clean. */
const TRACKING_PARAMS = /^(?:fbclid|gclid|dclid|msclkid|igshid|mc_cid|mc_eid|ref_?|tag|linkCode|linkId|ascsubtag|utm_[a-z_]+|ingress|visitId|store_ref|pd_rd_[a-z]+|pf_rd_[a-z]+|content-id|_encoding|psc|qid|sr|crid|sprefix|dib|dib_tag)$/i;

/** Checks a brand's Amazon store link and strips tracking parameters. Empty clears it. */
export function cleanStoreUrl(raw: string): { ok: true; url: string | null } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value) return { ok: true, url: null };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "The Amazon store link is not a valid web address." };
  }
  if (url.protocol !== "https:" || !isAmazonHost(url.hostname) || value.length > 500) {
    return { ok: false, error: "The Amazon store link must start with https:// and be on amazon.com (or another Amazon site)." };
  }
  for (const key of [...url.searchParams.keys()]) if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  url.hash = "";
  return { ok: true, url: url.toString() };
}

/** A product found under a pasted ASIN, as the add check needs it (no names: another brand's must not show). */
export type AsinMatch = { id: string; brandId: string; archived: boolean; giftable: boolean; stock: number | null };

export type FeaturedOutcome =
  | { add: true; id: string; note: "added" | "out_of_stock" }
  | { add: false; reason: "already" | "not_found" | "other_brand" | "not_live" | "not_offered" | "full" };

/**
 * What happens to one pasted ASIN: added (possibly marked out of stock) or why not. Several SKUs can share an
 * ASIN, so the campaign brand's live, offered one is preferred. Another brand's product is never added and
 * nothing about it is returned beyond the fact that it is not this brand's.
 */
export function featuredOutcome(matches: AsinMatch[], brandId: string, current: readonly string[], max = MAX_FEATURED): FeaturedOutcome {
  const own = matches.filter((match) => match.brandId === brandId);
  if (own.length === 0) return { add: false, reason: matches.length > 0 ? "other_brand" : "not_found" };
  if (own.some((match) => current.includes(match.id))) return { add: false, reason: "already" };
  const live = own.filter((match) => !match.archived);
  if (live.length === 0) return { add: false, reason: "not_live" };
  const offered = live.filter((match) => match.giftable);
  if (offered.length === 0) return { add: false, reason: "not_offered" };
  if (current.length >= max) return { add: false, reason: "full" };
  const best = offered.find((match) => match.stock === null || match.stock > 0) ?? offered[0];
  return { add: true, id: best.id, note: best.stock === 0 ? "out_of_stock" : "added" };
}

/** The outcome in plain words, for the line-by-line report under the paste box. */
export const OUTCOME_WORDS: Record<Extract<FeaturedOutcome, { add: true }>["note"] | Extract<FeaturedOutcome, { add: false }>["reason"], string> = {
  added: "Added.",
  out_of_stock: "Added, but out of stock: it stays out of messages and the selection link until it is back in stock.",
  already: "Already in the list.",
  not_found: "Not found in the portal. Check the link, or upload the latest listing report.",
  other_brand: "This product belongs to the other brand, so it was not added.",
  not_live: "Not live on Amazon, so it was not added.",
  not_offered: "Switched off for creators in Products, so it was not added.",
  full: `The list is full (${MAX_FEATURED} products). Remove one first.`,
};
