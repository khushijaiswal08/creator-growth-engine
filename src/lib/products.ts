import type { Prisma } from "@prisma/client";
import Papa from "papaparse";
import { z } from "zod";
import { AMAZON_FOUND_SKU, ASIN_RE, categoryFor, categoryFromName, colourSpellings, isAmazonCopy, listingKind, MAX_LISTINGS, MAX_OTHER_IMAGES, type AmazonListing, type ListingKind } from "@/lib/amazon-listing";
import { BRANDS, brandForListing, brandName, brandShortName, guestBrandOf, isBrandId, isOwnLabel, sellerAccountOf, type BrandId } from "@/lib/brands";
import { normalizeHeader } from "@/lib/csv";
import { db } from "@/lib/db";
import { amazonUrlFor, tidyTitle } from "@/lib/gifts";
import { webAddress } from "@/lib/product-image";

export type ProductImportReport = {
  error?: string;
  /** One line saying what happened, shown to the person who uploaded. */
  headline?: string;
  added?: number;
  updated?: number;
  /** Rows of the file that were not used. */
  skipped?: number;
  /** Stored products that are no longer live on Amazon and were hidden from creators. */
  hidden?: number;
  notes?: string[];
} | null;

/** Who uploaded and from which file, for the activity log. */
type ImportSource = { userId: string; fileName: string };

const HEADER_ALIASES: Record<string, string> = {
  article: "title",
  product: "title",
  colour: "color",
  print: "color",
  qty: "stock",
  quantity: "stock",
  inventory: "stock",
  available: "stock",
  afn_fulfillable_quantity: "stock", // Amazon FBA inventory report
  merchant_sku: "sku",
  seller_sku: "sku",
  asin1: "asin", // Amazon All Listings report
  product_name: "listing_name",
  item_name: "listing_name",
  your_price: "price",
  url: "website_url",
};

/** Everything an import may set on a product. Price is text with two decimals, or null. */
type ProductValues = {
  title: string;
  listingName: string | null;
  color: string | null;
  size: string | null;
  asin: string | null;
  amazonUrl: string | null;
  websiteUrl: string | null;
  imageUrl: string | null;
  /** More photos of the listing after the main one, in order. */
  imageUrls: string[];
  price: string | null;
  stock: number | null;
  giftable: boolean;
  archived: boolean;
};
type NewProduct = ProductValues & { brandId: string; sku: string };
/** brandId only when the product moves to another brand (My Whimsical Corner's listings on CPC's account). */
type ProductUpdate = ProductValues & { id: string; brandId?: string };
type StoredProduct = NewProduct & { id: string };

const VALUE_KEYS = [
  "title", "listingName", "color", "size", "asin", "amazonUrl", "websiteUrl", "imageUrl", "imageUrls", "price", "stock", "giftable", "archived",
] as const satisfies readonly (keyof ProductValues)[];

function valuesOf(product: ProductValues): ProductValues {
  return Object.fromEntries(VALUE_KEYS.map((key) => [key, product[key]])) as ProductValues;
}

const same = (a: unknown, b: unknown) => (Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a ?? []) === JSON.stringify(b ?? []) : a === b);
const differs = (a: ProductValues, b: ProductValues) => VALUE_KEYS.some((key) => !same(a[key], b[key]));

/** The extra photos to keep: https only, not the main photo, no repeats, at most eight. */
function cleanPhotos(urls: readonly string[] | null | undefined, main: string | null): string[] {
  const kept: string[] = [];
  for (const raw of urls ?? []) {
    const url = /^https:\/\//.test(raw) ? webAddress(raw) : null;
    if (url && url !== main && !kept.includes(url)) kept.push(url);
    if (kept.length === MAX_OTHER_IMAGES) break;
  }
  return kept;
}

/**
 * Photos the ERP sends for several different prints of the same brand at once (8 Dec 2026: every Christmas
 * stocking and many tablecloths came through with their family's main photo, so the creator saw the same picture
 * under every print). Such a photo says nothing about one print: it never replaces the print's own photo.
 * Keys are the cleaned web address of the main photo, and the extra photos joined, per brand.
 */
export function photosSharedAcrossPrints(rows: readonly Pick<ErpProduct, "brand" | "colour" | "image_url" | "image_urls">[]): Set<string> {
  const prints = new Map<string, Set<string>>();
  const note = (key: string, colour: string) => {
    const seen = prints.get(key) ?? new Set<string>();
    seen.add(colour);
    prints.set(key, seen);
  };
  for (const row of rows) {
    const colour = (row.colour ?? "").trim().toLowerCase();
    if (!colour) continue; // a row without a print (a parent listing) may well carry its children's photo
    const main = row.image_url && /^https:\/\//.test(row.image_url) ? webAddress(row.image_url) : null;
    if (main) note(`${row.brand}|${main}`, colour);
    const extra = cleanPhotos(row.image_urls, null);
    if (extra.length > 0) note(`${row.brand}|${extra.join(" ")}`, colour);
  }
  return new Set([...prints].filter(([, colours]) => colours.size > 1).map(([key]) => key));
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** Every stored product, keyed by lower-case SKU. */
async function loadProducts(): Promise<Map<string, StoredProduct>> {
  const rows = await db.product.findMany({
    select: {
      id: true, brandId: true, sku: true, title: true, listingName: true, color: true, size: true, asin: true,
      amazonUrl: true, websiteUrl: true, imageUrl: true, imageUrls: true, price: true, stock: true, giftable: true, archived: true,
    },
  });
  return new Map(rows.map((row) => [row.sku.toLowerCase(), { ...row, price: row.price ? row.price.toFixed(2) : null }]));
}

/**
 * Writes an import in one transaction, with its line in the activity log.
 * Updates go as one statement per thousand products: a round trip for each
 * product would take minutes on a list of this size.
 */
async function writeChanges(
  creates: NewProduct[],
  updates: ProductUpdate[],
  log: { userId: string; body: string },
) {
  const writes: Prisma.PrismaPromise<unknown>[] = [];
  for (let start = 0; start < creates.length; start += 1000) {
    writes.push(db.product.createMany({ data: creates.slice(start, start + 1000) }));
  }
  for (let start = 0; start < updates.length; start += 1000) {
    const rows = JSON.stringify(updates.slice(start, start + 1000));
    // Dates are stored as UTC without a zone, so now() is converted explicitly.
    writes.push(db.$executeRaw`
      UPDATE "Product" AS p
      SET "brandId" = COALESCE(v."brandId", p."brandId"), "title" = v."title", "listingName" = v."listingName", "color" = v."color", "size" = v."size",
          "asin" = v."asin", "amazonUrl" = v."amazonUrl", "websiteUrl" = v."websiteUrl", "imageUrl" = v."imageUrl",
          "imageUrls" = COALESCE(v."imageUrls", ARRAY[]::text[]),
          "price" = v."price", "stock" = v."stock", "giftable" = v."giftable", "archived" = v."archived",
          "updatedAt" = (now() AT TIME ZONE 'UTC')
      FROM jsonb_to_recordset(${rows}::jsonb) AS v(
        "id" text, "brandId" text, "title" text, "listingName" text, "color" text, "size" text, "asin" text, "amazonUrl" text,
        "websiteUrl" text, "imageUrl" text, "imageUrls" text[], "price" numeric(10, 2), "stock" integer, "giftable" boolean, "archived" boolean)
      WHERE p."id" = v."id"`);
  }
  writes.push(db.activity.create({ data: { userId: log.userId, kind: "csv_import", body: log.body } }));
  await db.$transaction(writes);
}

/**
 * Whether a stored product may move from its brand to another because its listing now carries the other's
 * name: only between brands on the same seller account (CPC and My Whimsical Corner), and only into the brand
 * that shares the account. Ridhi's products never move.
 */
function movesTo(from: string, to: BrandId): boolean {
  return isBrandId(from) && from !== to && sellerAccountOf(from) === sellerAccountOf(to) && to !== sellerAccountOf(to);
}

/** Plain lines about listings kept under, or products moved to, a brand that shares the seller account. */
function sharingNotes(sharing: Map<BrandId, number>, moved: Map<string, number>): string[] {
  const notes = [...sharing].map(
    ([id, n]) => `${count(n, "listing")} ${n === 1 ? "carries" : "carry"} the ${brandName(id)} name, so ${n === 1 ? "it is" : "they are"} kept under ${brandShortName(id)}.`,
  );
  for (const [pair, n] of moved) {
    const [from, to] = pair.split("|");
    notes.push(`${count(n, "product")} moved from ${brandName(from)} to ${brandName(to)}, because the Amazon name says ${brandName(to)}. ${n === 1 ? "It is" : "They are"} offered to creators as ${brandShortName(to)}'s own.`);
  }
  return notes;
}

/* ------------------------------------------------------- CSV and stock files */

/**
 * Adds or updates products from CSV (or Amazon's tab-separated) text. Matched
 * on SKU. Unlike the creator import, this one does overwrite: the file is the
 * source of truth for the catalogue and for stock. Only the columns present in
 * the file are changed, and an empty cell never wipes a stored value.
 */
export async function importProducts(text: string, brandId: BrandId, source: ImportSource): Promise<ProductImportReport> {
  if (!isBrandId(brandId)) return { error: "Choose a brand." };

  const parsed = Papa.parse<Record<string, string>>(text.replace(/^﻿/, ""), {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (header) => {
      const key = normalizeHeader(header);
      return HEADER_ALIASES[key] ?? key;
    },
  });
  const headers = parsed.meta.fields ?? [];
  if (!headers.includes("sku")) return { error: `The file needs a "sku" column. Found: ${headers.join(", ") || "none"}.` };
  if (parsed.data.length > 10_000) return { error: "Import at most 10,000 products at a time." };

  const stored = await loadProducts();
  const creates: NewProduct[] = [];
  const updates: ProductUpdate[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let unchanged = 0;
  let unknown = 0;

  for (const [index, row] of parsed.data.entries()) {
    const line = index + 2;
    const cell = (name: string) => (row[name] ?? "").trim();
    const has = (name: string) => headers.includes(name) && cell(name) !== "";
    const sku = cell("sku");
    if (!sku) {
      skipped += 1;
      continue;
    }
    if (seen.has(sku.toLowerCase())) {
      skipped += 1;
      notes.push(`Row ${line}: SKU ${sku} appears twice; the first row was used.`);
      continue;
    }
    seen.add(sku.toLowerCase());

    // Each value is undefined when the file does not give a usable one, so nothing stored is wiped.
    let stock: number | undefined;
    if (has("stock")) {
      stock = Number(cell("stock").replace(/,/g, ""));
      if (!Number.isInteger(stock) || stock < 0) {
        notes.push(`Row ${line}: stock "${cell("stock")}" is not a whole number; left as it was.`);
        stock = undefined;
      }
    }
    let price: string | undefined;
    if (has("price")) {
      const amount = Number(cell("price").replace(/[$,]/g, ""));
      if (Number.isFinite(amount) && amount >= 0 && amount < 100_000) price = amount.toFixed(2);
      else notes.push(`Row ${line}: price "${cell("price")}" is not a number; left as it was.`);
    }
    let asin: string | undefined;
    if (has("asin")) {
      if (/^[A-Z0-9]{10}$/i.test(cell("asin"))) asin = cell("asin").toUpperCase();
      else notes.push(`Row ${line}: "${cell("asin")}" is not an ASIN; left as it was.`);
    }
    const link = (name: string) => {
      if (!has(name)) return undefined;
      const url = webAddress(cell(name));
      if (!url) notes.push(`Row ${line}: ${name} is not a web address; left as it was.`);
      return url ?? undefined;
    };
    const websiteUrl = link("website_url");
    const imageUrl = link("image_url");
    const giftable = has("giftable") ? !/^(no|false|0|n)$/i.test(cell("giftable")) : undefined;

    const current = stored.get(sku.toLowerCase());
    if (current) {
      if (current.brandId !== brandId) {
        skipped += 1;
        notes.push(`Row ${line}: SKU ${sku} already belongs to another brand; left alone.`);
        continue;
      }
      const next = valuesOf(current);
      if (has("title")) next.title = tidyTitle(cell("title"));
      if (has("listing_name")) next.listingName = cell("listing_name");
      if (has("color")) next.color = cell("color");
      if (has("size")) next.size = cell("size");
      if (asin) Object.assign(next, { asin, amazonUrl: amazonUrlFor(asin) });
      if (websiteUrl) next.websiteUrl = websiteUrl;
      if (imageUrl) next.imageUrl = imageUrl;
      if (price !== undefined) next.price = price;
      if (stock !== undefined) next.stock = stock;
      if (giftable !== undefined) next.giftable = giftable;
      if (differs(current, next)) updates.push({ id: current.id, ...next });
      else unchanged += 1;
    } else if (!has("title")) {
      // Typical of a stock file: it lists SKUs the product list does not have.
      skipped += 1;
      unknown += 1;
    } else {
      creates.push({
        brandId,
        sku,
        title: tidyTitle(cell("title")),
        listingName: cell("listing_name") || null,
        color: cell("color") || null,
        size: cell("size") || null,
        asin: asin ?? null,
        amazonUrl: amazonUrlFor(asin ?? null),
        websiteUrl: websiteUrl ?? null,
        imageUrl: imageUrl ?? null,
        imageUrls: [],
        price: price ?? null,
        stock: stock ?? null,
        giftable: giftable ?? true,
        archived: false,
      });
    }
  }
  if (unknown > 0) {
    notes.unshift(
      `${count(unknown, "SKU")} in the file ${unknown === 1 ? "is" : "are"} not in the product list and ${unknown === 1 ? "has" : "have"} no title, so ${unknown === 1 ? "it was" : "they were"} left out. A stock file only updates products that are already listed.`,
    );
  }

  const headline = `${count(creates.length, "product")} added, ${updates.length.toLocaleString("en-US")} updated, ${unchanged.toLocaleString("en-US")} already up to date, ${skipped.toLocaleString("en-US")} left out.`;
  await writeChanges(creates, updates, {
    userId: source.userId,
    body: `Product list for ${brandName(brandId)} updated from "${source.fileName}": ${headline}`,
  });

  return { headline, added: creates.length, updated: updates.length, skipped, notes: notes.slice(0, 50) };
}

/* ---------------------------------------------------- Amazon listing report */

const listingsSchema = z
  .array(
    z.object({
      sku: z.string().min(1).max(150),
      status: z.string().max(40),
      parentage: z.string().max(40),
      productType: z.string().max(80),
      name: z.string().max(600),
      brandName: z.string().max(150),
      asin: z.string().max(10),
      imageUrl: z.string().max(400),
      // Missing in reports read before 27 Nov 2026 (and in older browsers' copies of the page).
      otherImages: z.array(z.string().max(400)).max(MAX_OTHER_IMAGES).optional().default([]),
      color: z.string().max(150),
      size: z.string().max(150),
      price: z.string().max(20),
      channel: z.string().max(80),
      condition: z.string().max(40),
    }),
  )
  .min(1)
  .max(MAX_LISTINGS);

const LEFT_OUT_WORDS: Record<Exclude<ListingKind, "live">, [string, string]> = {
  family: ["group heading", "group headings"],
  draft: ["bundle or unfinished listing", "bundles or unfinished listings"],
  inactive: ["inactive listing", "inactive listings"],
  removed: ["removed listing", "removed listings"],
  used: ["returned item Amazon resells as used", "returned items Amazon resells as used"],
  not_at_amazon: ["listing not shipped from Amazon's warehouse", "listings not shipped from Amazon's warehouse"],
};

/**
 * Brings the product list of one brand in line with Amazon's Category Listing
 * Report (already read into rows by readListingRows).
 *
 *   - Only listings that are on sale, new and shipped by Amazon become products.
 *   - A new product is offered to creators unless it is sold under another label.
 *     Whether an existing product is offered is the team's choice and is never changed here.
 *   - Stored products that are no longer live on Amazon are hidden, not deleted,
 *     and come back by themselves when a later report shows them live again.
 *   - Stock and website links are not in this report and are left as they are.
 *
 * With checkOnly the report is worked out in full but nothing is written.
 */
export async function importAmazonListings(
  raw: unknown,
  brandId: BrandId,
  source: ImportSource,
  options: { checkOnly?: boolean } = {},
): Promise<ProductImportReport> {
  if (!isBrandId(brandId)) return { error: "Choose a brand." };
  const parsed = listingsSchema.safeParse(raw);
  if (!parsed.success) return { error: "The report could not be read. Upload the Excel file exactly as Amazon produced it." };
  const listings: AmazonListing[] = parsed.data;

  const leftOut = new Map<Exclude<ListingKind, "live">, number>();
  const sellable: AmazonListing[] = [];
  for (const listing of listings) {
    const kind = listingKind(listing);
    if (kind === "live") sellable.push(listing);
    else leftOut.set(kind, (leftOut.get(kind) ?? 0) + 1);
  }
  const ownAsins = new Set(sellable.filter((l) => l.asin && !AMAZON_FOUND_SKU.test(l.sku)).map((l) => l.asin));
  const live = sellable.filter((listing) => !isAmazonCopy(listing, ownAsins));
  const amazonCopies = sellable.length - live.length;
  if (live.length === 0) return { error: "The report has no live listings shipped by Amazon, so nothing was changed." };

  // A report is one seller account's. Another account's report is refused: it would hide this brand's whole list.
  // My Whimsical Corner's listings sit on CPC's account, so the same report serves both: each listing goes to the
  // brand whose name it carries (brandForListing), and each upload keeps to the brand chosen.
  const account = sellerAccountOf(brandId);
  const routed = (listing: AmazonListing) => brandForListing(account, listing);
  const accountCount = (id: BrandId) => live.filter((listing) => isOwnLabel(id, listing) || guestBrandOf(id, listing) !== null).length;
  const accounts = [...new Set(BRANDS.map((brand) => brand.sellerAccount))];
  const likeliest = accounts.map((id) => ({ id, listings: accountCount(id) })).sort((a, b) => b.listings - a.listings)[0];
  if (likeliest.id !== account && likeliest.listings > accountCount(account)) {
    return {
      error: `This looks like the ${brandName(likeliest.id)} report (${count(likeliest.listings, "listing")} carry that name), but ${brandName(brandId)} is chosen. Nothing was changed.`,
    };
  }
  const forThisBrand = live.filter((listing) => routed(listing) === brandId);
  if (!forThisBrand.some((listing) => brandId !== account || isOwnLabel(brandId, listing))) {
    return { error: `None of the live listings in this report carry the ${brandName(brandId)} name, so nothing was changed.` };
  }

  const stored = await loadProducts();
  // One spelling per colour, counting colours kept from before where the report gives none.
  const colourOf = (listing: AmazonListing) => listing.color || stored.get(listing.sku.toLowerCase())?.color || "";
  const spelling = colourSpellings(live.map(colourOf));
  const creates: NewProduct[] = [];
  const updates: ProductUpdate[] = [];
  const liveSkus = new Set<string>();
  const otherLabels = new Set<string>();
  let unchanged = 0;
  let restored = 0;
  let repeated = 0;
  let otherBrand = 0;
  let notOffered = 0;
  let nothingToShow = 0;
  /** Listings of a brand sharing this account (uploaded for the account's owner), kept under that brand. */
  const sharing = new Map<BrandId, number>();
  /** Stored products moved to the brand whose name their listing carries, by "from|to". */
  const moved = new Map<string, number>();

  for (const listing of live) {
    const key = listing.sku.toLowerCase();
    if (liveSkus.has(key)) {
      repeated += 1;
      continue;
    }
    const target = routed(listing);
    // Uploaded for a brand that shares the account: the account's other listings are another brand's.
    if (target !== brandId && brandId !== account) {
      otherBrand += 1;
      continue;
    }
    const current = stored.get(key);
    const moves = Boolean(current && movesTo(current.brandId, target));
    if (current && current.brandId !== target && !moves) {
      otherBrand += 1;
      continue;
    }
    liveSkus.add(key);
    if (target !== brandId) sharing.set(target, (sharing.get(target) ?? 0) + 1);
    if (current && moves) moved.set(`${current.brandId}|${target}`, (moved.get(`${current.brandId}|${target}`) ?? 0) + 1);

    const asin = ASIN_RE.test(listing.asin) ? listing.asin : null;
    const imageUrl = /^https:\/\//.test(listing.imageUrl) ? webAddress(listing.imageUrl) : null;
    const price = /^\d+(\.\d+)?$/.test(listing.price) ? Number(listing.price).toFixed(2) : null;
    // A sharing brand's listing carries its name by definition, so it is that brand's own label.
    const own = target !== account || isOwnLabel(target, listing);
    // What the report gives wins; where it is silent, what is stored stays.
    const next: ProductValues = {
      title: categoryFor(listing.productType, listing.name),
      listingName: listing.name || current?.listingName || null,
      color: spelling.get(colourOf(listing).toLowerCase()) ?? null,
      size: listing.size || current?.size || null,
      asin: asin ?? current?.asin ?? null,
      amazonUrl: asin ? amazonUrlFor(asin) : (current?.amazonUrl ?? null),
      websiteUrl: current?.websiteUrl ?? null,
      imageUrl: imageUrl ?? current?.imageUrl ?? null,
      // The report's other photos when, once cleaned, it has some; otherwise the ones stored stay.
      imageUrls: ((photos) => (photos.length > 0 ? photos : (current?.imageUrls ?? [])))(cleanPhotos(listing.otherImages, imageUrl ?? current?.imageUrl ?? null)),
      price: price ?? current?.price ?? null,
      stock: current?.stock ?? null,
      // A moved product was switched off only as "another label" under its old brand: it is offered as its own brand's.
      giftable: current ? current.giftable || (moves && own) : own,
      archived: false,
    };
    if (!own) otherLabels.add(listing.brandName && !isOwnLabel(target, { brandName: listing.brandName, name: "" }) ? listing.brandName : listing.name.split(" ")[0]);
    if (!next.giftable) notOffered += 1;
    else if (!next.amazonUrl && !next.imageUrl && !next.websiteUrl) nothingToShow += 1;

    if (!current) creates.push({ brandId: target, sku: listing.sku, ...next });
    else if (moves) {
      updates.push({ id: current.id, brandId: target, ...next });
      if (current.archived) restored += 1;
    } else if (differs(current, next)) {
      updates.push({ id: current.id, ...next });
      if (current.archived) restored += 1;
    } else unchanged += 1;
  }

  // Stored products of this brand that the report no longer shows as live.
  const mine = [...stored.values()].filter((product) => product.brandId === brandId);
  const gone = mine.filter((product) => !product.archived && !liveSkus.has(product.sku.toLowerCase()));
  const notes: string[] = [];
  let hidden = 0;
  if (gone.length > 0 && forThisBrand.length * 2 < mine.filter((product) => !product.archived).length) {
    notes.push(
      `This report is much smaller than the stored list, so it was treated as a part of the catalogue: ${count(gone.length, "stored product")} missing from it ${gone.length === 1 ? "was" : "were"} left as ${gone.length === 1 ? "it is" : "they are"}.`,
    );
  } else {
    for (const product of gone) updates.push({ id: product.id, ...valuesOf(product), archived: true });
    hidden = gone.length;
  }
  const changed = updates.length - hidden;

  const skippedRows = listings.length - liveSkus.size;
  const parts = (Object.keys(LEFT_OUT_WORDS) as Exclude<ListingKind, "live">[])
    .filter((kind) => leftOut.has(kind))
    .map((kind) => count(leftOut.get(kind) ?? 0, ...LEFT_OUT_WORDS[kind]));
  if (amazonCopies > 0) parts.push(count(amazonCopies, "duplicate Amazon made of a product already listed", "duplicates Amazon made of products already listed"));
  if (repeated > 0) parts.push(count(repeated, "repeated SKU"));
  if (otherBrand > 0) parts.push(count(otherBrand, "SKU that belongs to another brand", "SKUs that belong to another brand"));
  if (parts.length > 0) notes.push(`Left out of the product list: ${parts.join(", ")}.`);
  notes.push(...sharingNotes(sharing, moved));
  if (notOffered > 0) {
    const labels = [...otherLabels].slice(0, 4).join(", ");
    notes.push(
      `${count(notOffered, "live product")} ${notOffered === 1 ? "is" : "are"} not offered to creators${labels ? ` (this includes other labels: ${labels})` : ""}. Use "Not offered" in the list to review them and switch on any you want.`,
    );
  }
  if (nothingToShow > 0) {
    notes.push(
      `${count(nothingToShow, "live product")} ${nothingToShow === 1 ? "has" : "have"} no Amazon link or photo in the report yet. Creators are not shown ${nothingToShow === 1 ? "it" : "them"} until one is known.`,
    );
  }
  if (hidden > 0) {
    notes.push(`${count(hidden, "stored product")} ${hidden === 1 ? "is" : "are"} no longer live on Amazon and ${hidden === 1 ? "was" : "were"} hidden from creators. Nothing was deleted.`);
  }
  if (restored > 0) notes.push(`${count(restored, "product")} that had been hidden ${restored === 1 ? "is" : "are"} live again and ${restored === 1 ? "was" : "were"} put back.`);
  notes.push("Stock is not in this report. Upload an Amazon inventory file to show the best-stocked products first and hide sold-out ones.");

  const headline = `${count(liveSkus.size, "live product")} in the report: ${creates.length.toLocaleString("en-US")} added, ${changed.toLocaleString("en-US")} updated, ${unchanged.toLocaleString("en-US")} already up to date${hidden > 0 ? `, ${hidden.toLocaleString("en-US")} hidden` : ""}.`;
  if (!options.checkOnly) {
    await writeChanges(creates, updates, {
      userId: source.userId,
      body: `Product list for ${brandName(brandId)} updated from Amazon report "${source.fileName}": ${headline}`,
    });
  }

  return { headline, added: creates.length, updated: changed, skipped: skippedRows, hidden, notes };
}

/* ------------------------------------------------- the ERP's product list */

/** One product as the ERP's creator-products address returns it (src/lib/erp-products.ts reads and checks it). */
export type ErpProduct = {
  sku: string;
  asin: string | null;
  brand: string;
  title: string;
  colour: string | null;
  size: string | null;
  image_url: string | null;
  /** More photos, if the ERP sends them (optional). */
  image_urls?: string[] | null;
  amazon_url: string | null;
  is_live: boolean;
  fba_stock: number | null;
  price_usd: number | null;
};

/**
 * Brings every brand's product list in line with the ERP's (24 Nov 2026), on the same rules as
 * the Amazon report:
 *
 *   - A new product is offered to creators only when its name carries the brand's name and no
 *     other label's; whether an existing product is offered is the team's choice and never changes.
 *   - A product the ERP shows as not live on Amazon is hidden, never deleted, and comes back when
 *     it is live again. Stored products missing from the ERP's list are hidden too, unless the list
 *     is much smaller than what is stored (then it is treated as a part and nothing is hidden).
 *   - The short product name ("Tablecloth") a product already has stays; a new product gets one
 *     from its name. Stock is the ERP's Amazon warehouse count. Where the ERP is silent (no
 *     price yet, no photo), what is stored stays.
 *
 * With checkOnly the report is worked out in full but nothing is written.
 */
export async function importErpProducts(
  rows: ErpProduct[],
  source: ImportSource,
  options: { checkOnly?: boolean } = {},
): Promise<ProductImportReport> {
  if (rows.length === 0) return { error: "The ERP's product list came back empty, so nothing was changed." };
  const ownAsins = new Set(rows.filter((row) => row.asin && !AMAZON_FOUND_SKU.test(row.sku)).map((row) => row.asin));
  const stored = await loadProducts();
  const spelling = colourSpellings(rows.map((row) => row.colour || stored.get(row.sku.toLowerCase())?.color || ""));
  const familyPhotos = photosSharedAcrossPrints(rows);

  const creates: NewProduct[] = [];
  const updates: ProductUpdate[] = [];
  const seen = new Set<string>();
  const perBrand = new Map<BrandId, { listed: number; live: number }>();
  let unchanged = 0;
  let restored = 0;
  let hiddenNotLive = 0;
  let repeated = 0;
  let otherBrand = 0;
  let unknownBrand = 0;
  let amazonCopies = 0;
  let notOffered = 0;
  const moved = new Map<string, number>();

  // Every SKU the ERP lists, whatever happens to its row below: a product the ERP has is never
  // hidden as "missing" (only Amazon's own duplicates, which are left out on purpose, are not counted).
  const listedAnywhere = new Set<string>();
  for (const row of rows) {
    const key = row.sku.toLowerCase();
    if (AMAZON_FOUND_SKU.test(row.sku) && row.asin && ownAsins.has(row.asin)) {
      amazonCopies += 1;
      continue;
    }
    listedAnywhere.add(key);
    if (!isBrandId(row.brand)) {
      unknownBrand += 1;
      continue;
    }
    const name = tidyTitle(row.title);
    const named = { brandName: "", name };
    // The ERP files My Whimsical Corner's products under CPC (their seller account): the name decides.
    const brandId = brandForListing(row.brand, named);
    const carriesName = guestBrandOf(sellerAccountOf(brandId), named) === brandId;
    if (seen.has(key)) {
      repeated += 1;
      continue;
    }
    const current = stored.get(key);
    // Only a product whose name carries the brand's name moves (an ERP brand alone never moves one).
    const moves = Boolean(current && carriesName && movesTo(current.brandId, brandId));
    if (current && current.brandId !== brandId && !moves) {
      otherBrand += 1;
      continue;
    }
    seen.add(key);
    if (current && moves) moved.set(`${current.brandId}|${brandId}`, (moved.get(`${current.brandId}|${brandId}`) ?? 0) + 1);
    const tally = perBrand.get(brandId) ?? { listed: 0, live: 0 };
    tally.listed += 1;
    if (row.is_live) tally.live += 1;
    perBrand.set(brandId, tally);

    const asin = row.asin && ASIN_RE.test(row.asin) ? row.asin : null;
    const amazonUrl = (row.amazon_url && /^https:\/\//.test(row.amazon_url) ? webAddress(row.amazon_url) : null) ?? amazonUrlFor(asin);
    const erpImage = row.image_url && /^https:\/\//.test(row.image_url) ? webAddress(row.image_url) : null;
    // A family photo (shared by several prints) only fills a gap: the print's own photo, from the Amazon report, stays.
    const imageUrl = erpImage && familyPhotos.has(`${row.brand}|${erpImage}`) && current?.imageUrl ? null : erpImage;
    const price = typeof row.price_usd === "number" && Number.isFinite(row.price_usd) && row.price_usd >= 0 && row.price_usd < 100_000_000 ? row.price_usd.toFixed(2) : null;
    const stock = typeof row.fba_stock === "number" && Number.isInteger(row.fba_stock) && row.fba_stock >= 0 ? row.fba_stock : null;
    const own = carriesName || isOwnLabel(brandId, named);
    const sentPhotos = cleanPhotos(row.image_urls, null);
    const familyExtras = sentPhotos.length > 0 && familyPhotos.has(`${row.brand}|${sentPhotos.join(" ")}`) && (current?.imageUrls.length ?? 0) > 0;
    const erpPhotos = familyExtras ? [] : cleanPhotos(row.image_urls, imageUrl ?? current?.imageUrl ?? null);
    const next: ProductValues = {
      title: current?.title || categoryFromName(name),
      listingName: name || current?.listingName || null,
      color: spelling.get((row.colour || current?.color || "").toLowerCase()) ?? current?.color ?? null,
      size: row.size || current?.size || null,
      asin: asin ?? current?.asin ?? null,
      amazonUrl: amazonUrl ?? current?.amazonUrl ?? null,
      websiteUrl: current?.websiteUrl ?? null,
      imageUrl: imageUrl ?? current?.imageUrl ?? null,
      // The ERP's extra photos when, once cleaned, it really sends some (image_urls); otherwise the ones stored
      // (from the Amazon report) stay. An empty or useless list never wipes them.
      imageUrls: erpPhotos.length > 0 ? erpPhotos : (current?.imageUrls ?? []),
      price: price ?? current?.price ?? null,
      stock: stock ?? current?.stock ?? null,
      // A moved product was switched off only as "another label" under its old brand: it is offered as its own brand's.
      giftable: current ? current.giftable || (moves && own) : own,
      archived: !row.is_live,
    };
    if (!current && !next.giftable) notOffered += 1;

    if (!current) creates.push({ brandId, sku: row.sku, ...next });
    else if (moves) {
      updates.push({ id: current.id, brandId, ...next });
      if (current.archived && !next.archived) restored += 1;
      if (!current.archived && next.archived) hiddenNotLive += 1;
    } else if (differs(current, next)) {
      updates.push({ id: current.id, ...next });
      if (current.archived && !next.archived) restored += 1;
      if (!current.archived && next.archived) hiddenNotLive += 1;
    } else unchanged += 1;
  }
  if (seen.size === 0) return { error: `None of the ERP's products belong to ${BRANDS.map((brand) => brand.name).join(", ").replace(/, ([^,]*)$/, " or $1")}, so nothing was changed.` };

  // Stored products the ERP's list does not have at all, brand by brand.
  const notes: string[] = [];
  let hiddenMissing = 0;
  for (const brand of BRANDS) {
    const mine = [...stored.values()].filter((product) => product.brandId === brand.id);
    // Only Amazon listings (they have an ASIN) can go missing from the ERP's list: products the team added
    // by CSV for the website alone are not the ERP's to hide.
    const gone = mine.filter((product) => !product.archived && product.asin && !listedAnywhere.has(product.sku.toLowerCase()));
    if (gone.length === 0) continue;
    const listed = perBrand.get(brand.id)?.listed ?? 0;
    if (listed * 2 < mine.filter((product) => !product.archived).length) {
      notes.push(
        `The ERP's list for ${brand.name} is much smaller than the stored list, so it was treated as a part of the catalogue: ${count(gone.length, "stored product")} missing from it ${gone.length === 1 ? "was" : "were"} left as ${gone.length === 1 ? "it is" : "they are"}.`,
      );
      continue;
    }
    for (const product of gone) updates.push({ id: product.id, ...valuesOf(product), archived: true });
    hiddenMissing += gone.length;
  }
  const hidden = hiddenNotLive + hiddenMissing;
  const changed = updates.length - hidden;

  const parts: string[] = [];
  if (amazonCopies > 0) parts.push(count(amazonCopies, "duplicate Amazon made of a product already listed", "duplicates Amazon made of products already listed"));
  if (repeated > 0) parts.push(count(repeated, "repeated SKU"));
  if (otherBrand > 0) parts.push(count(otherBrand, "SKU stored under another brand", "SKUs stored under another brand"));
  if (unknownBrand > 0) parts.push(count(unknownBrand, "product of another brand", "products of other brands"));
  if (parts.length > 0) notes.push(`Left out: ${parts.join(", ")}.`);
  notes.push(...sharingNotes(new Map(), moved));
  if (notOffered > 0) {
    notes.push(
      `${count(notOffered, "new product")} ${notOffered === 1 ? "is" : "are"} not offered to creators because the name does not carry the brand's name (or carries another label's). Use "Not offered" in the list to review them.`,
    );
  }
  if (hiddenNotLive > 0) notes.push(`${count(hiddenNotLive, "product")} ${hiddenNotLive === 1 ? "is" : "are"} no longer live on Amazon and ${hiddenNotLive === 1 ? "was" : "were"} hidden from creators. Nothing was deleted.`);
  if (hiddenMissing > 0) notes.push(`${count(hiddenMissing, "stored product")} ${hiddenMissing === 1 ? "is" : "are"} not in the ERP's list at all and ${hiddenMissing === 1 ? "was" : "were"} hidden from creators. Nothing was deleted.`);
  if (restored > 0) notes.push(`${count(restored, "product")} that had been hidden ${restored === 1 ? "is" : "are"} live again and ${restored === 1 ? "was" : "were"} put back.`);

  const live = [...perBrand.values()].reduce((sum, tally) => sum + tally.live, 0);
  const headline = `${count(seen.size, "product")} in the ERP (${live.toLocaleString("en-US")} live): ${creates.length.toLocaleString("en-US")} added, ${changed.toLocaleString("en-US")} updated, ${unchanged.toLocaleString("en-US")} already up to date${hidden > 0 ? `, ${hidden.toLocaleString("en-US")} hidden` : ""}.`;
  if (!options.checkOnly && (creates.length > 0 || updates.length > 0)) {
    await writeChanges(creates, updates, { userId: source.userId, body: `Product list updated from ${source.fileName}: ${headline}` });
  }
  return { headline, added: creates.length, updated: changed, skipped: rows.length - seen.size, hidden, notes };
}
