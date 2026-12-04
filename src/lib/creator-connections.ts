import { BRANDS } from "@/lib/brands";

/**
 * Amazon Creator Connections figures from Seller Central: one creator's month
 * at a time (clicks, orders, sales and the commission the brand pays), added
 * up from an uploaded performance file or typed in by hand.
 *
 * These figures are kept apart from Amazon Attribution everywhere: Amazon
 * counts them its own way, so they are never added to "Sales from creator
 * links". The commission is a cost, shown beside the gift value.
 *
 * Needs verification: the window Amazon uses to credit a sale to a creator
 * (vendor pages say about 24 hours) and when a month's figures are final.
 */

/** The label every Creator Connections block carries, so nobody adds it to the Attribution figures. */
export const CONNECTIONS_LABEL = "Creator Connections: from Seller Central (uploaded or typed), kept apart from link sales";
/** The same in plain words, for the line under the label. */
export const CONNECTIONS_EXPLAINED = "From Seller Central (uploaded or typed). Amazon counts these sales its own way, so they are kept apart from the sales from our Attribution links and never added to them. Commission is what the brand pays the creator: a cost, like the gift value.";

/** "Priya's Home Finds" and "@priyashomefinds" both become "priyashomefinds". */
export function nameKey(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function words(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3);
}

export type MatchCandidate = { influencerId: string; name: string; handles: string[] };
export type SuggestedMatch = { influencerId: string; name: string; handle: string | null; reason: string; score: number };

/**
 * The creators whose name or handle looks like the name Amazon shows, best
 * first. Only a suggestion: a person picks the right one (or none) before
 * anything is saved.
 */
export function suggestMatches(amazonName: string, candidates: MatchCandidate[], limit = 5): SuggestedMatch[] {
  const key = nameKey(amazonName);
  if (key.length < 2) return [];
  const amazonWords = words(amazonName);
  const found: SuggestedMatch[] = [];
  for (const candidate of candidates) {
    const nameK = nameKey(candidate.name);
    const handles = candidate.handles.map((handle) => ({ handle, key: nameKey(handle) })).filter((entry) => entry.key.length > 0);
    const sameHandle = handles.find((entry) => entry.key === key);
    const handleInside = handles.find((entry) => entry.key.length >= 4 && (key.includes(entry.key) || entry.key.includes(key)));
    const nameWords = words(candidate.name);
    const shared = amazonWords.filter((word) => nameWords.includes(word));
    let score = 0;
    let reason = "";
    if (nameK === key) [score, reason] = [100, "Same name"];
    else if (sameHandle) [score, reason] = [95, `Same handle (@${sameHandle.handle})`];
    else if (amazonWords.length > 0 && nameWords.length > 0 && shared.length === Math.min(amazonWords.length, nameWords.length)) [score, reason] = [80, "Name matches in part"];
    else if (handleInside) [score, reason] = [70, `Handle looks alike (@${handleInside.handle})`];
    else if (nameK.length >= 4 && key.length >= 4 && (nameK.includes(key) || key.includes(nameK))) [score, reason] = [60, "Name looks alike"];
    else if (shared.length > 0) [score, reason] = [40, `Shares the word "${shared[0]}"`];
    if (score === 0) continue;
    found.push({ influencerId: candidate.influencerId, name: candidate.name, handle: sameHandle?.handle ?? handleInside?.handle ?? candidate.handles[0] ?? null, reason, score });
  }
  return found.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

/** A whole number typed in a form ("1,204"): null when left empty, "bad" when it is not one. */
export function parseWholeField(raw: unknown): number | null | "bad" {
  const text = String(raw ?? "").replace(/[,\s]/g, "");
  if (!text) return null;
  const value = Number(text);
  return Number.isInteger(value) && value >= 0 && value <= 100_000_000 ? value : "bad";
}

/** A dollar amount typed in a form ("$1,204.50"), to the cent: null when left empty, "bad" when it is not one. */
export function parseUsdField(raw: unknown): number | null | "bad" {
  const text = String(raw ?? "").replace(/[$,\s]/g, "");
  if (!text) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return "bad";
  const value = Number(text);
  return value <= 100_000_000 ? Math.round(value * 100) / 100 : "bad";
}

/** A calendar day from a date field ("2026-11-30") as a plain date, never after `today`; null when it is not one. */
export function plainDayFromField(raw: unknown, now = new Date()): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw ?? "").trim());
  if (!match) return null;
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (day.getUTCDate() !== Number(match[3]) || day.getUTCMonth() !== Number(match[2]) - 1) return null;
  // A day ahead of UTC is still today somewhere in the team's zones: allow one day of slack.
  if (day.getTime() > now.getTime() + 24 * 60 * 60 * 1000) return null;
  return day;
}

/** Plain dates (stored as midnight UTC) read in UTC, so they never slip a day. */
export const formatPlainDay = (date: Date) => date.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export const formatPlainMonth = (date: Date) => date.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

export type ConnectionsFigures = { clicks: number | null; orders: number | null; salesUsd: number | null; commissionUsd: number | null };
export type ConnectionsTotals = ConnectionsFigures & { rows: number; months: Date[] };

/** Adds up rows of ONE brand. A figure nobody typed in stays null rather than turning into 0. */
export function connectionsTotals(rows: (ConnectionsFigures & { month: Date })[]): ConnectionsTotals {
  const add = (pick: (row: ConnectionsFigures) => number | null, money = false) => {
    const values = rows.map(pick).filter((value): value is number => value !== null);
    if (values.length === 0) return null;
    const sum = values.reduce((total, value) => total + value, 0);
    return money ? Math.round(sum * 100) / 100 : sum;
  };
  const months = [...new Set(rows.map((row) => row.month.getTime()))].sort((a, b) => a - b).map((time) => new Date(time));
  return { rows: rows.length, months, clicks: add((row) => row.clicks), orders: add((row) => row.orders), salesUsd: add((row) => row.salesUsd, true), commissionUsd: add((row) => row.commissionUsd, true) };
}

/** Rows split by brand, in the portal's brand order: the two seller accounts are never added together. */
export function totalsByBrand<T extends ConnectionsFigures & { month: Date; brandId: string }>(rows: T[]): { brandId: string; totals: ConnectionsTotals }[] {
  return BRANDS.map((brand) => ({ brandId: brand.id as string, list: rows.filter((row) => row.brandId === brand.id) }))
    .filter((entry) => entry.list.length > 0)
    .map((entry) => ({ brandId: entry.brandId, totals: connectionsTotals(entry.list) }));
}

/** "Nov 2026", or "3 months, Sep 2026 to Nov 2026". */
export function monthSpan(months: Date[]): string {
  if (months.length === 0) return "no months";
  if (months.length === 1) return formatPlainMonth(months[0]);
  return `${months.length} months, ${formatPlainMonth(months[0])} to ${formatPlainMonth(months[months.length - 1])}`;
}
