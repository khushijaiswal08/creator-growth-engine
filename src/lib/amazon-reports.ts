import type { Platform } from "@prisma/client";
import { ASIN_RE } from "@/lib/amazon-listing";

/**
 * Readers for the Amazon files the team uploads, as plain functions over a
 * grid of cells (the browser turns the CSV or Excel file into rows first).
 *
 * Amazon does not publish the exact column headers of either file and they
 * change now and then, so columns are found by name, never by position, and
 * each column accepts the spellings seen in the wild. Only what the portal
 * needs is required; everything else is optional.
 */
export type Grid = string[][];

/** Larger files are refused rather than half-read. */
export const MAX_REPORT_ROWS = 20_000;

/** "(Child) ASIN" -> "child asin", "Sessions – Total" -> "sessions total", "Click-throughs" -> "click throughs". */
export function headerKey(value: unknown): string {
  return String(value ?? "")
    .replace(/^﻿/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const EMPTY = new Set(["", "-", "--", "n/a", "na", "null"]);

/** "1,017" -> 1017; "" or "--" -> null. Never negative, never fractional. */
export function parseCount(value: unknown): number | null {
  const text = String(value ?? "").trim().toLowerCase();
  if (EMPTY.has(text)) return null;
  const number = Number(text.replace(/[,\s]/g, ""));
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

/** "$1,017.50", "US$ 12", "Can$3.10", "12.5" -> dollars with two decimals; "" or "--" -> null. */
export function parseMoney(value: unknown): number | null {
  const text = String(value ?? "").trim().toLowerCase();
  if (EMPTY.has(text)) return null;
  const cleaned = text.replace(/^[a-z]*\$/, "").replace(/[$,\s]/g, "");
  const number = Number(cleaned);
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 100) / 100 : null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * A calendar day as Amazon prints it ("2026-10-28", "10/28/2026", "10/28/26",
 * "Oct 28, 2026", "20261028"), as midnight UTC. Amazon's days are its own
 * calendar days, so they are never shifted into another time zone.
 */
export function parseDay(value: unknown): Date | null {
  const text = String(value ?? "").trim();
  let year: number, month: number, day: number;
  let match: RegExpExecArray | null;
  if ((match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text))) [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = /^(\d{4})(\d{2})(\d{2})$/.exec(text))) [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(text))) [month, day, year] = [Number(match[1]), Number(match[2]), Number(match[3].length === 2 ? `20${match[3]}` : match[3])];
  else if ((match = /^([a-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})$/i.exec(text)) && MONTHS.includes(match[1].toLowerCase())) [month, day, year] = [MONTHS.indexOf(match[1].toLowerCase()) + 1, Number(match[2]), Number(match[3])];
  else return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

type Columns = Record<string, readonly string[]>;

/**
 * The header row (the first of the top 15 rows that names the required
 * columns, so title lines above the table are skipped) and where each known
 * column sits in it. Each column's spellings are tried in order, so the plain
 * "Purchases" wins over a "Total purchases" column (which can include brand
 * halo sales) wherever both appear.
 */
function locate<C extends Columns>(grid: Grid, columns: C, required: readonly (keyof C & string)[]): { header: number; at: Partial<Record<keyof C & string, number>> } | null {
  type K = keyof C & string;
  for (let row = 0; row < Math.min(grid.length, 15); row += 1) {
    const keys = grid[row].map(headerKey);
    const at: Partial<Record<K, number>> = {};
    for (const name of Object.keys(columns) as K[]) {
      for (const alias of columns[name]) {
        const index = keys.indexOf(alias);
        if (index >= 0) {
          at[name] = index;
          break;
        }
      }
    }
    if (required.every((name) => at[name] !== undefined)) return { header: row, at };
  }
  return null;
}

// --- Amazon Attribution ----------------------------------------------------------------------------

/*
 * Three downloads from the Amazon Ads console are read here. Where they sit in the console (Needs
 * verification: taken from the files the brand's Amazon team sent in December 2026, not from Amazon's docs):
 *   1. Amazon Attribution, Campaigns tab: one row per campaign ("Campaigns" column), no dates and no
 *      ad group column. The team runs one campaign per creator, so the campaign name finds the creator.
 *   2. A campaign's Ad groups tab: one row per ad group ("Ad group", "Channel", "Publisher"), no dates,
 *      and the file does not say which campaign it is.
 *   3. A campaign's Products tab: one row per product ("Product", "SKU/ASIN"), no clicks, no dates, and
 *      the file does not say which campaign: read by readAttributionProducts below.
 * The daily campaign report (with a Date column and ad groups) is read as before.
 */
const ATTRIBUTION_COLUMNS = {
  campaign: ["campaign", "campaigns", "campaign name", "order", "order name"],
  adGroup: ["ad group", "ad group name", "adgroup", "adgroup name", "line item", "line item name"],
  publisher: ["publisher", "publisher name"],
  channel: ["channel"],
  date: ["date", "day", "report date"],
  clicks: ["clicks", "click throughs", "clickthroughs", "total clicks", "total click throughs"],
  detailPageViews: ["detail page views", "detail page view", "dpv", "total dpv", "total detail page views"],
  addToCarts: ["add to carts", "add to cart", "atc", "total atc", "total add to carts"],
  purchases: ["purchases", "purchase", "total purchases"],
  unitsSold: ["units sold", "total units sold"],
  productSales: ["product sales", "total product sales", "sales", "total sales"],
  brandReferralBonus: ["brand referral bonus", "estimated brand referral bonus", "brb", "brb bonus amount"],
} as const;

/** An ad group file needs its ad group column; a campaign-level file (no ad groups) its campaign column. */
const ATTRIBUTION_REQUIRED = ["adGroup"] as const;
const CAMPAIGN_LEVEL_REQUIRED = ["campaign"] as const;

/** The figure columns: a row where every one of them is empty is a name Amazon had no data for. */
const ATTRIBUTION_FIGURES = ["clicks", "detailPageViews", "addToCarts", "purchases", "unitsSold", "productSales", "brandReferralBonus"] as const;

/** Whether a cell is empty as Amazon prints "no data" ("", "-", "--", "N/A"). A "0" is a figure, not empty. */
const isEmptyCell = (value: string) => EMPTY.has(value.trim().toLowerCase());

export type AttributionLevel = "campaign" | "adGroup";

type AttributionRow = {
  /** The name the row is matched by: the ad group, or the campaign in a campaign-level file. */
  name: string;
  campaign: string;
  adGroup: string;
  publisher: string;
  date: Date | null;
  clicks: number;
  detailPageViews: number;
  addToCarts: number;
  purchases: number;
  unitsSold: number;
  productSales: number;
  brandReferralBonus: number | null;
};

export type AttributionRead = {
  ok: true;
  rows: AttributionRow[];
  daily: boolean;
  level: AttributionLevel;
  /** Rows skipped because every figure cell was empty. */
  noData: number;
  /** Rows added into an earlier row with the same name (case and surrounding spaces ignored), campaign and day. */
  merged: number;
};

/** The header row and columns of an Attribution file: ad group level when it has an ad group column, else campaign level. */
function locateAttribution(grid: Grid): { level: AttributionLevel; header: number; at: Partial<Record<keyof typeof ATTRIBUTION_COLUMNS, number>> } | null {
  const adGroups = locate(grid, ATTRIBUTION_COLUMNS, ATTRIBUTION_REQUIRED);
  if (adGroups) return { level: "adGroup", ...adGroups };
  const campaigns = locate(grid, ATTRIBUTION_COLUMNS, CAMPAIGN_LEVEL_REQUIRED);
  return campaigns ? { level: "campaign", ...campaigns } : null;
}

/**
 * Rows of an Amazon Attribution file: the daily campaign report, a summary
 * of one campaign's ad groups, or the Campaigns tab (one row per campaign).
 * Needs an ad group column, or else a campaign column and no date column
 * (a daily file without ad groups names no creator), and at least one of
 * clicks, purchases or product sales. Rows without a name (totals, blank
 * lines) are skipped, and so are rows whose figure cells are all empty (no
 * data, which is not the same as zero). Rows with the same name (case and
 * surrounding spaces ignored), campaign and day are added up.
 */
export function readAttributionReport(grid: Grid): AttributionRead | { ok: false; error: string } {
  if (grid.length > MAX_REPORT_ROWS) return { ok: false, error: `The file has more than ${MAX_REPORT_ROWS.toLocaleString("en-US")} rows. Download a shorter date range.` };
  const found = locateAttribution(grid);
  if (!found) {
    if (locate(grid, ATTRIBUTION_PRODUCT_COLUMNS, ATTRIBUTION_PRODUCT_REQUIRED)) return { ok: false, error: 'This is a products file (one row per product). Choose "Products in one campaign" above and upload it there.' };
    return {
      ok: false,
      error: "This does not look like an Amazon Attribution report: there is no Ad group or Campaigns column. Download the Campaigns tab, a campaign's Ad groups tab, or the Campaign report from Amazon Attribution and upload it unchanged.",
    };
  }
  const { header, at, level } = found;
  if (level === "campaign" && at.date !== undefined) {
    return { ok: false, error: "This daily report has no Ad group column, so its rows cannot be matched to creators. Download the Campaigns tab (no dates) or a report that includes ad groups." };
  }
  if (at.clicks === undefined && at.purchases === undefined && at.productSales === undefined) {
    return { ok: false, error: "The report has no Clicks, Purchases or Product sales column, so there is nothing to count." };
  }
  const cell = (row: string[], name: keyof typeof ATTRIBUTION_COLUMNS) => (at[name] === undefined ? "" : String(row[at[name]!] ?? "").trim());
  const figures = ATTRIBUTION_FIGURES.filter((name) => at[name] !== undefined);
  const rows: AttributionRow[] = [];
  const byKey = new Map<string, AttributionRow>();
  let noData = 0;
  let merged = 0;
  let badDate = false;
  for (const row of grid.slice(header + 1)) {
    const name = level === "adGroup" ? cell(row, "adGroup") : cell(row, "campaign");
    if (!name || /^total/i.test(name)) continue;
    if (figures.every((figure) => isEmptyCell(cell(row, figure)))) {
      noData += 1;
      continue;
    }
    const date = at.date === undefined ? null : parseDay(cell(row, "date"));
    if (at.date !== undefined && !date) badDate = true;
    const campaign = cell(row, "campaign");
    const read: AttributionRow = {
      name,
      campaign,
      adGroup: level === "adGroup" ? name : "",
      publisher: cell(row, "publisher"),
      date,
      clicks: parseCount(cell(row, "clicks")) ?? 0,
      detailPageViews: parseCount(cell(row, "detailPageViews")) ?? 0,
      addToCarts: parseCount(cell(row, "addToCarts")) ?? 0,
      purchases: parseCount(cell(row, "purchases")) ?? 0,
      unitsSold: parseCount(cell(row, "unitsSold")) ?? 0,
      productSales: parseMoney(cell(row, "productSales")) ?? 0,
      brandReferralBonus: at.brandReferralBonus === undefined ? null : parseMoney(cell(row, "brandReferralBonus")),
    };
    const key = `${name.toLowerCase()}|${campaign.toLowerCase()}|${date ? date.getTime() : ""}`;
    const known = byKey.get(key);
    if (!known) {
      byKey.set(key, read);
      rows.push(read);
      continue;
    }
    // The same name again (listed twice, or differing only in case or spaces): added up.
    merged += 1;
    known.clicks += read.clicks;
    known.detailPageViews += read.detailPageViews;
    known.addToCarts += read.addToCarts;
    known.purchases += read.purchases;
    known.unitsSold += read.unitsSold;
    known.productSales = Math.round((known.productSales + read.productSales) * 100) / 100;
    if (read.brandReferralBonus !== null) known.brandReferralBonus = Math.round(((known.brandReferralBonus ?? 0) + read.brandReferralBonus) * 100) / 100;
  }
  if (rows.length === 0) {
    if (noData > 0) return { ok: false, error: "Every row in this file is empty: Amazon had no data for these dates." };
    return { ok: false, error: level === "adGroup" ? "The report has no ad group rows." : "The report has no campaign rows." };
  }
  if (badDate) return { ok: false, error: "Some rows have a date Amazon's format does not match. Upload the file exactly as Amazon produced it." };
  return { ok: true, rows, daily: at.date !== undefined, level, noData, merged };
}

// --- Amazon Attribution: products in one campaign ---------------------------------------------------

const ATTRIBUTION_PRODUCT_COLUMNS = {
  product: ["product", "product name", "product title", "title"],
  asin: ["sku asin", "asin sku", "asin", "advertised asin", "child asin"],
  detailPageViews: ATTRIBUTION_COLUMNS.detailPageViews,
  addToCarts: ATTRIBUTION_COLUMNS.addToCarts,
  purchases: ATTRIBUTION_COLUMNS.purchases,
  productSales: ATTRIBUTION_COLUMNS.productSales,
} as const;

const ATTRIBUTION_PRODUCT_REQUIRED = ["asin"] as const;
const PRODUCT_FIGURES = ["detailPageViews", "addToCarts", "purchases", "productSales"] as const;

type AttributionProductRow = { asin: string; title: string | null; detailPageViews: number; addToCarts: number; purchases: number; productSales: number };

export type AttributionProductsRead = {
  ok: true;
  rows: AttributionProductRow[];
  noData: number;
  merged: number;
  /** What the whole file adds up to: compared with each campaign's own row to suggest which campaign it is. */
  totals: { detailPageViews: number; addToCarts: number; purchases: number; productSales: number };
};

/**
 * Rows of one campaign's Products tab: per product (the SKU/ASIN cell), page
 * views, add to carts, purchases and sales over the dates chosen in the
 * console. The file names neither the campaign nor the dates. A product on
 * two rows is added up; rows with every figure empty are skipped.
 */
export function readAttributionProducts(grid: Grid): AttributionProductsRead | { ok: false; error: string } {
  if (grid.length > MAX_REPORT_ROWS) return { ok: false, error: `The file has more than ${MAX_REPORT_ROWS.toLocaleString("en-US")} rows.` };
  const found = locate(grid, ATTRIBUTION_PRODUCT_COLUMNS, ATTRIBUTION_PRODUCT_REQUIRED);
  if (!found) return { ok: false, error: "This does not look like a campaign's Products file: there is no SKU/ASIN column. In Amazon Attribution open the campaign, go to its Products tab and download it." };
  const { header, at } = found;
  if (at.purchases === undefined && at.productSales === undefined) return { ok: false, error: "The file has no Purchases or Product sales column, so there is nothing to count." };
  const cell = (row: string[], name: keyof typeof ATTRIBUTION_PRODUCT_COLUMNS) => (at[name] === undefined ? "" : String(row[at[name]!] ?? "").trim());
  const figures = PRODUCT_FIGURES.filter((name) => at[name] !== undefined);
  const byAsin = new Map<string, AttributionProductRow>();
  let noData = 0;
  let merged = 0;
  for (const row of grid.slice(header + 1)) {
    const raw = cell(row, "asin");
    if (!raw || /^total/i.test(raw)) continue;
    if (figures.every((figure) => isEmptyCell(cell(row, figure)))) {
      noData += 1;
      continue;
    }
    const asin = ASIN_RE.test(raw.toUpperCase()) ? raw.toUpperCase() : raw.slice(0, 100);
    const read: AttributionProductRow = {
      asin,
      title: cell(row, "product").slice(0, 300) || null,
      detailPageViews: parseCount(cell(row, "detailPageViews")) ?? 0,
      addToCarts: parseCount(cell(row, "addToCarts")) ?? 0,
      purchases: parseCount(cell(row, "purchases")) ?? 0,
      productSales: parseMoney(cell(row, "productSales")) ?? 0,
    };
    const known = byAsin.get(asin.toUpperCase());
    if (!known) {
      byAsin.set(asin.toUpperCase(), read);
      continue;
    }
    merged += 1;
    known.detailPageViews += read.detailPageViews;
    known.addToCarts += read.addToCarts;
    known.purchases += read.purchases;
    known.productSales = Math.round((known.productSales + read.productSales) * 100) / 100;
  }
  const rows = [...byAsin.values()];
  if (rows.length === 0) return { ok: false, error: noData > 0 ? "Every row in this file is empty: Amazon had no data for these dates." : "The file has no product rows." };
  const totals = {
    detailPageViews: rows.reduce((sum, row) => sum + row.detailPageViews, 0),
    addToCarts: rows.reduce((sum, row) => sum + row.addToCarts, 0),
    purchases: rows.reduce((sum, row) => sum + row.purchases, 0),
    productSales: Math.round(rows.reduce((sum, row) => sum + row.productSales, 0) * 100) / 100,
  };
  return { ok: true, rows, noData, merged, totals };
}

// --- Seller Central Business Report ------------------------------------------------------------------

const BUSINESS_COLUMNS = {
  childAsin: ["child asin", "asin"],
  parentAsin: ["parent asin"],
  title: ["title"],
  sku: ["sku"],
  unitsOrdered: ["units ordered"],
  unitsOrderedB2B: ["units ordered b2b"],
  orderedProductSales: ["ordered product sales"],
  totalOrderItems: ["total order items"],
  sessions: ["sessions total", "sessions"],
  pageViews: ["page views total", "page views"],
} as const;

/** The two columns the Business Report cannot be read without. */
const BUSINESS_REQUIRED = ["childAsin", "unitsOrdered"] as const;

type BusinessRow = {
  childAsin: string;
  parentAsin: string | null;
  title: string | null;
  sku: string | null;
  unitsOrdered: number;
  unitsOrderedB2B: number | null;
  orderedProductSales: number;
  totalOrderItems: number | null;
  sessions: number | null;
  pageViews: number | null;
};

/**
 * Rows of "Detail Page Sales and Traffic by Child Item". Needs the child ASIN
 * and Units Ordered; the file has no dates, so the month comes from the person
 * uploading it. One ASIN on several rows (one per SKU) is added up.
 */
export function readBusinessReport(grid: Grid): { ok: true; rows: BusinessRow[] } | { ok: false; error: string } {
  if (grid.length > MAX_REPORT_ROWS) return { ok: false, error: `The file has more than ${MAX_REPORT_ROWS.toLocaleString("en-US")} rows.` };
  const found = locate(grid, BUSINESS_COLUMNS, BUSINESS_REQUIRED);
  if (!found) {
    return { ok: false, error: "This does not look like a Business Report: it needs (Child) ASIN and Units Ordered columns. In Seller Central open Reports > Business Reports > Detail Page Sales and Traffic by Child Item, pick one month and download the CSV." };
  }
  const { header, at } = found;
  const cell = (row: string[], name: keyof typeof BUSINESS_COLUMNS) => (at[name] === undefined ? "" : String(row[at[name]!] ?? "").trim());
  const byAsin = new Map<string, BusinessRow>();
  for (const row of grid.slice(header + 1)) {
    const childAsin = cell(row, "childAsin").toUpperCase();
    if (!ASIN_RE.test(childAsin)) continue;
    const units = parseCount(cell(row, "unitsOrdered")) ?? 0;
    const known = byAsin.get(childAsin);
    if (known) {
      // Several SKUs of one ASIN: units, sales and order items add up; traffic is the ASIN's and repeats on each row.
      const addCount = (was: number | null, more: number | null) => (was === null && more === null ? null : (was ?? 0) + (more ?? 0));
      known.unitsOrdered += units;
      known.unitsOrderedB2B = addCount(known.unitsOrderedB2B, parseCount(cell(row, "unitsOrderedB2B")));
      known.totalOrderItems = addCount(known.totalOrderItems, parseCount(cell(row, "totalOrderItems")));
      known.orderedProductSales = Math.round((known.orderedProductSales + (parseMoney(cell(row, "orderedProductSales")) ?? 0)) * 100) / 100;
      continue;
    }
    byAsin.set(childAsin, {
      childAsin,
      parentAsin: cell(row, "parentAsin").toUpperCase() || null,
      title: cell(row, "title").slice(0, 300) || null,
      sku: cell(row, "sku").slice(0, 100) || null,
      unitsOrdered: units,
      unitsOrderedB2B: parseCount(cell(row, "unitsOrderedB2B")),
      orderedProductSales: parseMoney(cell(row, "orderedProductSales")) ?? 0,
      totalOrderItems: parseCount(cell(row, "totalOrderItems")),
      sessions: parseCount(cell(row, "sessions")),
      pageViews: parseCount(cell(row, "pageViews")),
    });
  }
  if (byAsin.size === 0) return { ok: false, error: "The file has no product rows with an ASIN." };
  return { ok: true, rows: [...byAsin.values()] };
}

// --- Sending a file ----------------------------------------------------------------------------------

/**
 * The file cut down to what the readers use: the rows from the header on, and
 * only the known columns, so a large export fits in one upload. Run in the
 * browser before sending; the server reads the result exactly as it would
 * read the whole file. A file the readers do not recognise is sent unchanged
 * (up to the row limit) so the server can say what is wrong with it.
 */
export function compactGrid(grid: Grid, kind: "attribution" | "attributionProducts" | "business"): Grid {
  const found =
    kind === "attribution" ? locateAttribution(grid) : kind === "attributionProducts" ? locate(grid, ATTRIBUTION_PRODUCT_COLUMNS, ATTRIBUTION_PRODUCT_REQUIRED) : locate(grid, BUSINESS_COLUMNS, BUSINESS_REQUIRED);
  if (!found) return grid.slice(0, MAX_REPORT_ROWS + 1).map((row) => row.slice(0, 40));
  const keep = Object.values(found.at).filter((index): index is number => index !== undefined);
  return grid.slice(found.header, found.header + MAX_REPORT_ROWS + 1).map((row) => keep.map((index) => String(row[index] ?? "")));
}

// --- Attribution links -------------------------------------------------------------------------------

type ParsedAttributionLink = { url: string; maas: string; asin: string | null; store: boolean };

/**
 * Checks a pasted Amazon Attribution tag. It must be an amazon.com address
 * carrying the tag (maas=..., with ref_=aa_maas or tag=maas). Search-result
 * pages do not track, and link shorteners drop the tag, so both are refused.
 */
export function parseAttributionUrl(input: string): { ok: true; link: ParsedAttributionLink } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return { ok: false, error: "Paste the full Amazon link, starting with https://" };
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "Paste the full Amazon link, starting with https://" };
  if (host !== "amazon.com" && host !== "www.amazon.com") {
    return { ok: false, error: /amzn\.|a\.co$/.test(host) ? "Short links drop the tracking tag. Paste the full amazon.com link from Amazon Attribution." : "This is not an amazon.com link." };
  }
  const maas = url.searchParams.get("maas")?.trim() ?? "";
  if (!maas || (url.searchParams.get("ref_") !== "aa_maas" && url.searchParams.get("tag") !== "maas")) {
    return { ok: false, error: "This link has no Amazon Attribution tag (maas=...). Copy the tag from Amazon Attribution, not the product address." };
  }
  if (/^\/s(\/|$)/.test(url.pathname)) return { ok: false, error: "Search-result links are not tracked by Amazon. Point the tag at a product page or your Store." };
  const asin = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/i.exec(url.pathname)?.[1]?.toUpperCase() ?? null;
  const store = url.pathname.includes("/stores/");
  return { ok: true, link: { url: url.toString().slice(0, 2000), maas: maas.slice(0, 200), asin, store } };
}

const PLATFORM_CODES: Record<Platform, string> = { instagram: "IG", tiktok: "TT", youtube: "YT", facebook: "FB" };

/** The code at the end of a suggested ad group name: the last six characters of the creator's campaign record. */
export const creatorCode = (campaignCreatorId: string) => campaignCreatorId.slice(-6).toLowerCase();

/** The ad group name to type in Amazon Attribution, e.g. "IG_@emmaslinen_k3v9x2": the end ties report rows back to this creator. */
export function suggestedAdGroupName(platform: Platform | null, handle: string | null, campaignCreatorId: string): string {
  const who = handle ? `@${handle.replace(/^@/, "")}` : "creator";
  return `${platform ? PLATFORM_CODES[platform] : "WEB"}_${who}_${creatorCode(campaignCreatorId)}`;
}

/** The creator code at the end of an ad group name ("IG_@emma_k3v9x2" -> "k3v9x2"), or null when it does not end in one. */
export function codeInAdGroup(name: string): string | null {
  return /[_\s-]([a-z0-9]{6})\s*$/i.exec(name)?.[1]?.toLowerCase() ?? null;
}

/** Ad group names compared without case, spaces or punctuation, so "IG_@Emma_k3v9x2" matches "ig @emma k3v9x2". */
export const adGroupKey = (name: string) => headerKey(name);
