import { db } from "@/lib/db";
import { collectionSkus, MENU_HANDLES, WEBSITE_MENU_BRAND, WEBSITE_ORIGIN, type WebsiteCollectionSkus } from "@/lib/website-menu";

/**
 * Reads which products the Ridhi website lists in each menu collection (8 Dec 2026), from the store's public
 * collection pages (/collections/<handle>/products.json, no key needed), and keeps their SKUs in
 * WebsiteCollection. The ten-minute job reads a few collections per run, oldest first, each about once a
 * day; scripts/read-website-collections.ts reads them all at once (deploy day). Only SKUs are kept.
 */

/** Each collection is read again after this long. */
export const WEBSITE_COLLECTION_EVERY_MS = 20 * 60 * 60 * 1000;
/** A read this run had too little time for is tried again after this long, so it never waits a whole day. */
const RETRY_CUT_SHORT_MS = 60 * 60 * 1000;
/** The most one collection may take (the biggest, Wedding, took about 1.5 s for its two pages on 8 Dec 2026). */
const COLLECTION_MS = 4_000;
/** Pages of 250 products: the biggest collection (Wedding) has about 350. */
const MAX_PAGES = 8;
const PAGE_SIZE = 250;

type WebsiteProduct = { variants?: { sku?: string | null }[] };

/** One collection's SKUs (upper case) and product count, or an error in words. */
export async function readWebsiteCollection(
  handle: string,
  { timeoutMs = 4_000, fetchImpl = fetch }: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: true; skus: string[]; products: number } | { ok: false; error: string }> {
  if (!/^[a-z0-9-]+$/.test(handle)) return { ok: false, error: "Not a collection name." };
  const deadline = Date.now() + timeoutMs;
  const skus = new Set<string>();
  let products = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const left = deadline - Date.now();
    if (left < 300) return { ok: false, error: "Ran out of time." };
    let response: Response;
    try {
      response = await fetchImpl(`${WEBSITE_ORIGIN}/collections/${handle}/products.json?limit=${PAGE_SIZE}&page=${page}`, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(left),
        cache: "no-store",
      });
    } catch {
      return { ok: false, error: "The website did not answer." };
    }
    if (response.status === 404) return { ok: false, error: "The website has no such collection." };
    if (!response.ok) return { ok: false, error: `The website answered ${response.status}.` };
    let list: WebsiteProduct[];
    try {
      const body = (await response.json()) as { products?: WebsiteProduct[] };
      if (!Array.isArray(body.products)) return { ok: false, error: "The website's answer had no product list." };
      list = body.products;
    } catch {
      // A busy store answers with a web page instead of the list.
      return { ok: false, error: "The website's answer was not a product list." };
    }
    products += list.length;
    for (const product of list) {
      for (const variant of product.variants ?? []) {
        const sku = typeof variant.sku === "string" ? variant.sku.trim() : "";
        if (sku) skus.add(sku.toUpperCase());
      }
    }
    if (list.length < PAGE_SIZE) return { ok: true, skus: [...skus].sort(), products };
  }
  return { ok: true, skus: [...skus].sort(), products };
}

/**
 * Reads the collections that are due (never read, then the oldest), while the time allows. A failed read keeps
 * the old list and is tried again at the next due time, so one broken collection never holds up the others.
 */
export async function refreshWebsiteCollections(
  now: Date,
  budgetMs: number,
  {
    fetchImpl = fetch,
    all = false,
    collectionMs = COLLECTION_MS,
    pauseMs = 0,
  }: { fetchImpl?: typeof fetch; all?: boolean; collectionMs?: number; pauseMs?: number } = {},
): Promise<{ read: number; failed: number; due: number }> {
  const started = Date.now();
  const rows = await db.websiteCollection.findMany({ where: { handle: { in: [...MENU_HANDLES] } }, select: { handle: true, fetchedAt: true } });
  const last = new Map(rows.map((row) => [row.handle, row.fetchedAt.getTime()]));
  const due = MENU_HANDLES.filter((handle) => all || !last.has(handle) || now.getTime() - (last.get(handle) ?? 0) >= WEBSITE_COLLECTION_EVERY_MS).sort(
    (a, b) => (last.get(a) ?? 0) - (last.get(b) ?? 0),
  );
  let read = 0;
  let failed = 0;
  for (const handle of due) {
    // A short pause between collections (deploy-day script), so the store never sees a burst.
    if (pauseMs > 0 && read + failed > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    const left = budgetMs - (Date.now() - started);
    if (left < 1_000) break;
    const timeoutMs = Math.min(collectionMs, left);
    const result = await readWebsiteCollection(handle, { timeoutMs, fetchImpl });
    const fetchedAt = new Date();
    if (result.ok) {
      read++;
      await db.websiteCollection.upsert({
        where: { handle },
        create: { handle, brandId: WEBSITE_MENU_BRAND, skus: result.skus, products: result.products, fetchedAt },
        update: { skus: result.skus, products: result.products, fetchedAt, error: null },
      });
    } else {
      failed++;
      // fetchedAt is the last try, so the collection waits its turn instead of holding up the others every run.
      // When this run had less than a full collection's time, the website is not to blame: it is tried again
      // within the hour (by a run with more time left) instead of in a day. The old list stays in use meanwhile.
      const cutShort = timeoutMs < collectionMs;
      const triedAt = cutShort ? new Date(fetchedAt.getTime() - WEBSITE_COLLECTION_EVERY_MS + RETRY_CUT_SHORT_MS) : fetchedAt;
      const error = cutShort ? `Not finished in the time left (${result.error})` : result.error;
      await db.websiteCollection.upsert({
        where: { handle },
        create: { handle, brandId: WEBSITE_MENU_BRAND, skus: [], products: 0, fetchedAt: triedAt, error },
        update: { fetchedAt: triedAt, error },
      });
    }
  }
  return { read, failed, due: due.length };
}

/** The SKUs of each website collection of a brand, for the selection link. Empty before the first read. */
export async function websiteCollectionsFor(brandId: string): Promise<Map<string, WebsiteCollectionSkus>> {
  if (brandId !== WEBSITE_MENU_BRAND) return new Map();
  const rows = await db.websiteCollection.findMany({ where: { brandId }, select: { handle: true, skus: true } });
  return new Map(rows.map((row) => [row.handle, collectionSkus(row.skus)]));
}
