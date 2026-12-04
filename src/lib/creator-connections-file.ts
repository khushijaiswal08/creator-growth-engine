import { type Grid, headerKey, parseDay } from "@/lib/amazon-reports";
import { nameKey } from "@/lib/creator-connections";

/**
 * Readers for the two downloads from Seller Central › Creator Connections, as
 * plain functions over a grid of cells (the browser turns the CSV into rows;
 * the server reads the rows again before saving anything).
 *
 *   Performance: one row per day, creator and product (ASIN), with Spend (the
 *                commission the brand paid), Clicks, Orders and Sales in USD.
 *   Content:     one row per piece of content: campaign, creator and a link.
 *
 * Which of the two a file is comes from its first row. The long Campaign
 * Subtitle column is never read or kept.
 */

/**
 * Larger files are refused rather than half-read. The rows go to the server in
 * one call (at most 4 MB), and 20,000 read rows fit with room to spare.
 */
export const MAX_CONNECTIONS_ROWS = 20_000;

/** What the browser sends at most, in characters, so a file never hits the 4 MB limit on the way. */
export const MAX_UPLOAD_CHARS = 3_500_000;

export const TOO_MANY_ROWS = `The file has more than ${MAX_CONNECTIONS_ROWS.toLocaleString("en-US")} rows. Download a shorter date range from Seller Central and upload each part.`;
export const TOO_BIG_TO_SEND = "The file is too large to send in one go. Download a shorter date range from Seller Central and upload each part.";

export const PERFORMANCE_HEADER = ["Date", "Country", "Status", "Currency", "Campaign Name", "Campaign Subtitle", "Campaign Start Date", "Campaign End Date", "Commission Rate", "Campaign Budget", "Creator Name", "ASIN", "Spend", "Clicks", "Orders", "Sales"] as const;
export const CONTENT_HEADER = ["Campaign Name", "Creator Name", "Content Link"] as const;

/** The columns the portal reads from a performance file (by header name, never by position). */
const PERFORMANCE_READ = ["Date", "Currency", "Campaign Name", "Commission Rate", "Creator Name", "ASIN", "Spend", "Clicks", "Orders", "Sales"] as const;
const CONTENT_KEYS = CONTENT_HEADER.map(headerKey);

export type ConnectionsShape = "performance" | "content";

const isEmptyRow = (row: string[] | undefined) => !row || row.every((cell) => String(cell ?? "").trim() === "");

/** The first row that is not empty, and its index. */
function headerRow(grid: Grid): { index: number; keys: string[] } | null {
  const index = grid.findIndex((row) => !isEmptyRow(row));
  return index < 0 ? null : { index, keys: grid[index].map(headerKey) };
}

/**
 * Which download this is, from its first row: the performance file names every
 * column the portal reads, the content file its three. Null when it is neither.
 */
export function detectConnectionsShape(grid: Grid): ConnectionsShape | null {
  const header = headerRow(grid);
  if (!header) return null;
  if (PERFORMANCE_READ.every((name) => header.keys.includes(headerKey(name)))) return "performance";
  if (CONTENT_KEYS.every((key) => header.keys.includes(key))) return "content";
  return null;
}

export const NOT_A_CONNECTIONS_FILE = `This is not a Creator Connections download. Upload the performance report or the content report CSV exactly as Seller Central gave it (unzip it first if it is a .zip). The performance report starts with the columns "${PERFORMANCE_HEADER.slice(0, 3).join(", ")}...", the content report with "${CONTENT_HEADER.join(", ")}".`;

/** "30-Nov-2026" (Amazon's own form), or "2026-11-30" and the other forms Amazon prints, as midnight UTC. */
export function parseConnectionsDay(value: unknown): Date | null {
  const text = String(value ?? "").trim();
  const match = /^(\d{1,2})[-\s]([a-z]{3})[a-z]*[-\s,]+(\d{4})$/i.exec(text);
  if (match) {
    const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(match[2].toLowerCase());
    if (month < 0) return null;
    const [day, year] = [Number(match[1]), Number(match[3])];
    const date = new Date(Date.UTC(year, month, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day ? date : null;
  }
  return parseDay(text);
}

const EMPTY = new Set(["", "-", "--", "n/a", "na", "null"]);

/** "$1,017.50", "1017.5", "(12.30)", "-12.30" or "$-12.30" (a refund) -> dollars to the cent; empty -> 0; not a number -> null. */
export function parseConnectionsMoney(value: unknown): number | null {
  let text = String(value ?? "").trim().toLowerCase();
  if (EMPTY.has(text)) return 0;
  let negative = false;
  if (/^\(.*\)$/.test(text)) [negative, text] = [true, text.slice(1, -1)];
  if (text.startsWith("-")) [negative, text] = [!negative, text.slice(1)];
  text = text.replace(/^(usd|us)?\s*\$?/, "").replace(/[,\s]/g, "");
  // Some exports put the minus after the dollar sign: "$-12.30".
  if (text.startsWith("-")) [negative, text] = [!negative, text.slice(1)];
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const number = Math.round(Number(text) * 100) / 100;
  if (!Number.isFinite(number) || number > 100_000_000) return null;
  return negative ? -number : number;
}

/** "1,204" -> 1204 (a returned order can make it negative); empty -> 0; not a whole number -> null. */
export function parseConnectionsCount(value: unknown): number | null {
  const text = String(value ?? "").trim().toLowerCase().replace(/[,\s]/g, "");
  if (EMPTY.has(text)) return 0;
  if (!/^-?\d+(\.0+)?$/.test(text)) return null;
  const number = Number(text);
  return Math.abs(number) <= 100_000_000 ? Math.trunc(number) : null;
}

/** "25.0" or "25%" -> 25; empty or not a number -> null. */
function parseRate(value: unknown): number | null {
  const text = String(value ?? "").trim().replace(/%$/, "");
  if (!/^\d{1,3}(\.\d+)?$/.test(text)) return null;
  const number = Math.round(Number(text) * 100) / 100;
  return number <= 100 ? number : null;
}

const clean = (value: unknown, max: number) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);

export type ConnectionsDayRow = {
  day: Date;
  campaignName: string;
  amazonCreatorName: string;
  creatorKey: string;
  asin: string;
  clicks: number;
  orders: number;
  salesUsd: number;
  commissionUsd: number;
  commissionRate: number | null;
};

export type ConnectionsPerformanceRead = {
  ok: true;
  shape: "performance";
  rows: ConnectionsDayRow[];
  /** Rows listed again for the same day, campaign, creator and product (added together). */
  merged: number;
  /** Rows left out: no day, creator or product, or figures that are not numbers. */
  skipped: number;
};

export type ContentKind = "amazon_shop" | "amazon_video" | "instagram" | "pinterest" | "other";

export type ConnectionsContentRow = { campaignName: string; amazonCreatorName: string; creatorKey: string; url: string; host: string; kind: ContentKind };

export type ConnectionsContentRead = {
  ok: true;
  shape: "content";
  rows: ConnectionsContentRow[];
  merged: number;
  /** Links left out: empty, not http or https (a javascript: link, say), or no creator. */
  skipped: number;
};

export type ConnectionsRead = ConnectionsPerformanceRead | ConnectionsContentRead | { ok: false; error: string };

/** Reads either download, after finding which one it is from its first row. */
export function readConnectionsFile(grid: Grid): ConnectionsRead {
  const shape = detectConnectionsShape(grid);
  if (!shape) return { ok: false, error: NOT_A_CONNECTIONS_FILE };
  const header = headerRow(grid)!;
  const body = grid.slice(header.index + 1).filter((row) => !isEmptyRow(row));
  if (body.length === 0) return { ok: false, error: "The file has a header but no rows. Download it again from Seller Central with a date range that has sales." };
  if (body.length > MAX_CONNECTIONS_ROWS) return { ok: false, error: TOO_MANY_ROWS };
  const at = (name: string) => header.keys.indexOf(headerKey(name));
  return shape === "performance" ? readPerformance(body, at) : readContent(body, at);
}

function readPerformance(body: Grid, at: (name: string) => number): ConnectionsPerformanceRead | { ok: false; error: string } {
  const col = Object.fromEntries(PERFORMANCE_READ.map((name) => [name, at(name)])) as Record<(typeof PERFORMANCE_READ)[number], number>;
  const currencies = new Set(body.map((row) => clean(row[col.Currency], 10).toUpperCase()).filter(Boolean));
  const other = [...currencies].filter((currency) => currency !== "USD");
  if (other.length > 0) return { ok: false, error: `This file has amounts in ${other.join(", ")}. The portal reads US dollars only: download the US marketplace's file.` };
  const byKey = new Map<string, ConnectionsDayRow>();
  let merged = 0;
  let skipped = 0;
  for (const cells of body) {
    const day = parseConnectionsDay(cells[col.Date]);
    const amazonCreatorName = clean(cells[col["Creator Name"]], 120);
    const creatorKey = nameKey(amazonCreatorName);
    const asin = clean(cells[col.ASIN], 20).toUpperCase().replace(/\s/g, "");
    const clicks = parseConnectionsCount(cells[col.Clicks]);
    const orders = parseConnectionsCount(cells[col.Orders]);
    const salesUsd = parseConnectionsMoney(cells[col.Sales]);
    const commissionUsd = parseConnectionsMoney(cells[col.Spend]);
    if (!day || !creatorKey || !asin || clicks === null || orders === null || salesUsd === null || commissionUsd === null) {
      skipped += 1;
      continue;
    }
    const campaignName = clean(cells[col["Campaign Name"]], 200);
    const commissionRate = parseRate(cells[col["Commission Rate"]]);
    const key = `${day.getTime()}|${campaignName.toLowerCase()}|${creatorKey}|${asin}`;
    const seen = byKey.get(key);
    if (seen) {
      merged += 1;
      seen.clicks += clicks;
      seen.orders += orders;
      seen.salesUsd = Math.round((seen.salesUsd + salesUsd) * 100) / 100;
      seen.commissionUsd = Math.round((seen.commissionUsd + commissionUsd) * 100) / 100;
      seen.commissionRate = commissionRate ?? seen.commissionRate;
      continue;
    }
    byKey.set(key, { day, campaignName, amazonCreatorName, creatorKey, asin, clicks, orders, salesUsd, commissionUsd, commissionRate });
  }
  if (byKey.size === 0) return { ok: false, error: "No row in this file could be read: each needs a date, a creator name, an ASIN and numbers for spend, clicks, orders and sales." };
  return { ok: true, shape: "performance", rows: [...byKey.values()], merged, skipped };
}

function readContent(body: Grid, at: (name: string) => number): ConnectionsContentRead | { ok: false; error: string } {
  const [campaignAt, creatorAt, linkAt] = CONTENT_HEADER.map(at);
  const byKey = new Map<string, ConnectionsContentRow>();
  let merged = 0;
  let skipped = 0;
  for (const cells of body) {
    const amazonCreatorName = clean(cells[creatorAt], 120);
    const creatorKey = nameKey(amazonCreatorName);
    const link = contentLink(cells[linkAt]);
    if (!creatorKey || !link) {
      skipped += 1;
      continue;
    }
    const campaignName = clean(cells[campaignAt], 200);
    const key = `${campaignName.toLowerCase()}|${creatorKey}|${link.url}`;
    if (byKey.has(key)) {
      merged += 1;
      continue;
    }
    byKey.set(key, { campaignName, amazonCreatorName, creatorKey, ...link });
  }
  if (byKey.size === 0) return { ok: false, error: "No row in this file has a creator name and a web link (http or https)." };
  return { ok: true, shape: "content", rows: [...byKey.values()], merged, skipped };
}

/** The longest link kept. */
const MAX_URL = 1000;

const onDomain = (host: string, domains: readonly string[]) => domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
const AMAZON = ["amazon.com", "amazon.co.uk", "amazon.ca", "amazon.in", "amazon.de", "amazon.com.au", "amazon.co.jp", "amazon.fr", "amazon.it", "amazon.es", "amazon.com.mx"] as const;

/** What a content link points at, from its host and path. */
export function contentKind(url: URL): ContentKind {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (onDomain(host, AMAZON)) {
    if (path.startsWith("/shop/")) return "amazon_shop";
    if (path.startsWith("/live/") || path.startsWith("/vdp/")) return "amazon_video";
    return "other";
  }
  if (onDomain(host, ["instagram.com", "instagr.am"])) return "instagram";
  if (onDomain(host, ["pinterest.com", "pin.it"]) || /(^|\.)pinterest\.[a-z.]+$/.test(host)) return "pinterest";
  return "other";
}

/**
 * A content link from the file, whitespace taken out, or null when it is not
 * an http or https web address (javascript:, data: and the like are refused).
 */
export function contentLink(value: unknown): { url: string; host: string; kind: ContentKind } | null {
  const text = String(value ?? "").replace(/\s+/g, "");
  if (!text || text.length > MAX_URL) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!url.hostname || !url.hostname.includes(".") || url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  return { url: url.toString(), host, kind: contentKind(url) };
}

export const CONTENT_KIND_LABEL: Record<ContentKind, string> = {
  amazon_shop: "Amazon storefront",
  amazon_video: "Amazon video",
  instagram: "Instagram",
  pinterest: "Pinterest",
  other: "Other site",
};

/** The host of a saved link for display ("pin.it"), or the link itself when it will not parse. */
export function linkHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return url.slice(0, 60);
  }
}

/**
 * The file cut down to what the reader uses, run in the browser before
 * sending: the header and the read columns only (the long subtitle and the
 * campaign dates stay behind), so a big download fits in one upload. One row
 * more than the limit is kept, so the server sees a file that is too long and
 * refuses it instead of saving its first part. A file that is neither shape is
 * sent as a few rows so the server can say so.
 */
export function compactConnectionsGrid(grid: Grid): Grid {
  const shape = detectConnectionsShape(grid);
  const header = headerRow(grid);
  if (!shape || !header) return grid.slice(0, 3).map((row) => row.slice(0, 20).map((cell) => String(cell ?? "").slice(0, 200)));
  const names = shape === "performance" ? PERFORMANCE_READ : CONTENT_HEADER;
  const keep = names.map((name) => header.keys.indexOf(headerKey(name)));
  return grid
    .slice(header.index)
    .filter((row) => !isEmptyRow(row))
    .slice(0, MAX_CONNECTIONS_ROWS + 2)
    .map((row) => keep.map((index) => String(row[index] ?? "")));
}

/**
 * Why the cut-down file should not be sent (too many rows, or too large for
 * one upload), checked in the browser before sending; null when it is fine.
 */
export function connectionsUploadProblem(compacted: Grid): string | null {
  if (compacted.length - 1 > MAX_CONNECTIONS_ROWS) return TOO_MANY_ROWS;
  return JSON.stringify(compacted).length > MAX_UPLOAD_CHARS ? TOO_BIG_TO_SEND : null;
}

export type ConnectionsMonthSum = { month: Date; creatorKey: string; amazonCreatorName: string; clicks: number; orders: number; salesUsd: number; commissionUsd: number };

/** The first day of the day's month (UTC). */
export const monthOf = (day: Date) => new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1));

/**
 * Day rows added up by month and creator, the way a month row is refreshed
 * after an upload. The name kept is the latest day's spelling.
 */
export function sumConnectionsMonths(rows: Pick<ConnectionsDayRow, "day" | "creatorKey" | "amazonCreatorName" | "clicks" | "orders" | "salesUsd" | "commissionUsd">[]): ConnectionsMonthSum[] {
  const sums = new Map<string, ConnectionsMonthSum & { latest: number }>();
  for (const row of rows) {
    const month = monthOf(row.day);
    const key = `${month.getTime()}|${row.creatorKey}`;
    const sum = sums.get(key) ?? { month, creatorKey: row.creatorKey, amazonCreatorName: row.amazonCreatorName, clicks: 0, orders: 0, salesUsd: 0, commissionUsd: 0, latest: -Infinity };
    sum.clicks += row.clicks;
    sum.orders += row.orders;
    sum.salesUsd = Math.round((sum.salesUsd + row.salesUsd) * 100) / 100;
    sum.commissionUsd = Math.round((sum.commissionUsd + row.commissionUsd) * 100) / 100;
    if (row.day.getTime() >= sum.latest) [sum.latest, sum.amazonCreatorName] = [row.day.getTime(), row.amazonCreatorName];
    sums.set(key, sum);
  }
  return [...sums.values()].map((sum) => ({ month: sum.month, creatorKey: sum.creatorKey, amazonCreatorName: sum.amazonCreatorName, clicks: sum.clicks, orders: sum.orders, salesUsd: sum.salesUsd, commissionUsd: sum.commissionUsd }));
}
