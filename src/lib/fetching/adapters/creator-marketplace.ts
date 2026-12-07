import { describeMarketplaceFilters, hasMarketplaceFilters, toMetaParams, type MarketplaceFilters } from "@/lib/marketplace-filters";
import { metaGraphGet, MetaGraphError } from "@/lib/meta-graph";
import { normalizeHandle } from "@/lib/profile-url";
import type { Brief, Candidate, CreatorSource, DiscoveryResult, DiscoveryStep } from "../types";
import { bareProfile, clip, emailInText, matchesNegative } from "./shared";

/**
 * Instagram Creator Marketplace search (Meta "Route A"):
 *
 *   GET /{IG_BUSINESS_ID}/creator_marketplace_creators
 *
 * Needs a Facebook PAGE access token in META_ACCESS_TOKEN (a user token is
 * refused with code 190) and the Instagram business account id in
 * IG_BUSINESS_ID, both server-side only. Tested 6 Nov 2026 in Graph API
 * Explorer (v27.0): with ?limit=5 it returned creator ids only, plus
 * paging.cursors and a paging.next URL. That URL carries the token in its query
 * string, so it is never followed, stored or shown: pages are read with the
 * "after" cursor instead.
 *
 * Without a fields list Meta returns ids only, and a creator without a
 * username cannot become a creator in the portal (there is no handle to dedupe
 * on): the run counts them and says so. MARKETPLACE_FIELDS holds the basic
 * fields from Meta's Creator Marketplace documentation. There is no follower
 * count field: followers come only from insights.metrics(total_followers) for
 * one creator at a time (getCreatorInsights).
 *
 * Filters (interests, keywords, followers, creator and audience) come from
 * src/lib/marketplace-filters.ts. A run started with filters keeps them on the
 * run (DiscoveryRun.query.marketplace) so every slice sends the same ones. A
 * run without filters reads Meta's list as it comes, MAX_PAGES pages at most.
 *
 * Results then go through the normal discovery path: duplicate check against
 * the portal's creators and the do-not-contact list, status Discovered, AI fit
 * scoring, and a person's decision in the Review queue.
 */

/** The creator fields to request: Meta's documented basic fields. META_MARKETPLACE_FIELDS (comma separated) overrides it without a code change. */
export const MARKETPLACE_FIELDS: readonly string[] = ["username", "biography", "country", "is_account_verified", "onboarded_status", "badges", "category", "portfolio_url", "profile_picture_url"];

const PAGE_SIZE = 25;
const MAX_PAGES = 4;
const SERVICE = "creator_marketplace";

/** The fields this deployment asks Meta for: the env override when set, else MARKETPLACE_FIELDS. */
export function marketplaceFields(): string[] {
  const override = process.env.META_MARKETPLACE_FIELDS?.trim();
  const list = override ? override.split(",") : [...MARKETPLACE_FIELDS];
  return [...new Set(list.map((field) => field.trim()).filter((field) => /^[a-z0-9_]+$/i.test(field)))];
}

const credentials = () => ({ token: process.env.META_ACCESS_TOKEN?.trim() || null, businessId: process.env.IG_BUSINESS_ID?.trim() || null });

/** True when both server settings are present (says nothing about whether Meta accepts the token). */
export function marketplaceConfigured(): boolean {
  const { token, businessId } = credentials();
  return Boolean(token && businessId);
}

/** The server settings that are empty, by name (never their values). */
export function missingMarketplaceSettings(): string[] {
  const { token, businessId } = credentials();
  return [!token && "META_ACCESS_TOKEN", !businessId && "IG_BUSINESS_ID"].filter((name): name is string => Boolean(name));
}

function missingSettings(): string | null {
  const missing = missingMarketplaceSettings();
  return missing.length > 0 ? `Instagram Creator Marketplace is not configured: ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} missing.` : null;
}

type MarketplaceCreator = Record<string, unknown> & { id?: string };
type MarketplacePage = { data?: MarketplaceCreator[]; paging?: { cursors?: { before?: string; after?: string }; next?: string } };

export type MarketplaceReport = {
  pages: number;
  creatorsSeen: number;
  /** Creators Meta returned without a username: they cannot be added until a username field is requested. */
  withoutUsername: number;
  /** A few of their Meta ids, to look up by hand if needed. */
  sampleIdsWithoutUsername: string[];
  fieldsRequested: string[];
  /** Field names Meta actually returned (names only, never values). */
  fieldsReturned: string[];
  /** Older runs only: always null now. */
  keywordFilter: string | null;
  /** The filters sent to Meta, in words; null when the run had none. */
  filters?: string | null;
  moreAvailable: boolean;
};

type Cursor = { phase: "pages"; after: string | null; page: number; report: MarketplaceReport };

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const count = (value: unknown): number | null => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
};
const first = (creator: MarketplaceCreator, names: string[]) => names.map((name) => creator[name]).find((value) => value !== undefined && value !== null);

/** A portal candidate from one marketplace creator, or null when Meta did not say who it is. */
function candidateFrom(creator: MarketplaceCreator): Candidate | null {
  const username = text(first(creator, ["username", "ig_username", "instagram_username", "handle"]));
  const handle = username ? normalizeHandle("instagram", username) : null;
  if (!handle) return null;
  const bio = text(first(creator, ["biography", "bio", "description"]));
  return {
    ...bareProfile("meta_marketplace", "instagram", handle),
    name: text(first(creator, ["name", "full_name", "display_name"])),
    bio: bio ? clip(bio, 1000) : null,
    email: emailInText(bio),
    website: text(first(creator, ["website"])),
    followers: count(first(creator, ["followers_count", "follower_count", "followers"])),
    country: text(first(creator, ["country", "country_code"])),
    fetchedAt: new Date(),
  };
}

const finished = (status: DiscoveryStep["status"], note: string | null, extra: Partial<DiscoveryStep> = {}): DiscoveryStep => ({
  candidates: [],
  status,
  quotaUsed: 0,
  skipped: 0,
  note,
  cursor: null,
  done: true,
  ...extra,
});

function emptyReport(fields: string[], filters: string | null): MarketplaceReport {
  return { pages: 0, creatorsSeen: 0, withoutUsername: 0, sampleIdsWithoutUsername: [], fieldsRequested: fields, fieldsReturned: [], keywordFilter: null, filters, moreAvailable: false };
}

/** One page of creators per slice, MAX_PAGES pages a run at most. */
async function discoverStep(brief: Brief, cursor: Record<string, unknown> | null): Promise<DiscoveryStep> {
  const notConfigured = missingSettings();
  if (notConfigured) return finished("not_configured", notConfigured);
  const { token, businessId } = credentials() as { token: string; businessId: string };

  const fields = marketplaceFields();
  const filters = brief.marketplace && hasMarketplaceFilters(brief.marketplace) ? brief.marketplace : null;
  const state: Cursor = cursor && (cursor as Cursor).phase === "pages" ? (cursor as Cursor) : { phase: "pages", after: null, page: 0, report: emptyReport(fields, filters ? describeMarketplaceFilters(filters) : null) };
  const report = state.report;
  const params: Record<string, string> = { ...(filters ? toMetaParams(filters) : {}), limit: String(PAGE_SIZE) };
  if (fields.length > 0) params.fields = ["id", ...fields.filter((field) => field !== "id")].join(",");
  if (state.after) params.after = state.after;

  // Counts every request sent, retries included, so "API calls" matches what Meta received.
  const counter = { attempts: 0 };
  let page: MarketplacePage;
  try {
    page = await metaGraphGet<MarketplacePage>(token, `${businessId}/creator_marketplace_creators`, params, { service: SERVICE, label: "the creator marketplace list", counter });
  } catch (error) {
    const quotaUsed = counter.attempts;
    if (error instanceof MetaGraphError && error.kind === "rate_limit") return finished("stopped_quota", error.message, { report, quotaUsed });
    return finished("failed", error instanceof MetaGraphError ? error.message : "Instagram Creator Marketplace search failed.", { report, quotaUsed });
  }

  const negatives = (brief.negativeKeywords ?? []).filter(Boolean);
  const candidates: Candidate[] = [];
  let skipped = 0;
  const returned = new Set(report.fieldsReturned);
  for (const creator of page.data ?? []) {
    report.creatorsSeen += 1;
    for (const name of Object.keys(creator)) returned.add(name);
    const candidate = candidateFrom(creator);
    if (!candidate) {
      report.withoutUsername += 1;
      if (creator.id && report.sampleIdsWithoutUsername.length < 5) report.sampleIdsWithoutUsername.push(String(creator.id));
      continue;
    }
    if (matchesNegative(`${candidate.name ?? ""} ${candidate.bio ?? ""}`, negatives)) {
      skipped += 1;
      continue;
    }
    candidates.push(candidate);
  }
  report.fieldsReturned = [...returned].sort();
  report.pages += 1;

  // Only the cursor is kept: paging.next carries the token and is dropped here.
  const after = page.paging?.next ? (page.paging.cursors?.after ?? null) : null;
  report.moreAvailable = Boolean(after);
  const limitReached = brief.limit !== undefined && report.creatorsSeen >= brief.limit;
  const done = !after || report.pages >= MAX_PAGES || limitReached;

  const notes: string[] = [];
  if (done && report.withoutUsername > 0) {
    notes.push(
      fields.length === 0
        ? `Meta returned ${report.withoutUsername} creators as ids only. Use "Check available fields" in Admin › Connected services, then add the username field to MARKETPLACE_FIELDS so they can be added.`
        : `${report.withoutUsername} creators came back without a username and were not added.`,
    );
  }
  if (done && !filters) notes.push(`Not filtered by the campaign's keywords: no Marketplace filters were set for this run; ${report.pages} ${report.pages === 1 ? "page" : "pages"} read. AI fit scoring sorts them against the brief.`);
  if (done && report.moreAvailable) notes.push(`Meta has more creators; a run reads ${MAX_PAGES * PAGE_SIZE} at most.`);

  return {
    candidates,
    status: "completed",
    quotaUsed: counter.attempts,
    skipped,
    note: notes.join(" ") || null,
    report,
    cursor: done ? null : { phase: "pages", after, page: state.page + 1, report } satisfies Cursor,
    done,
  };
}

/** The whole run in one call, for scripts. The screen and the job tick use discoverStep. */
async function discover(brief: Brief): Promise<DiscoveryResult> {
  const candidates: Candidate[] = [];
  let cursor: Record<string, unknown> | null = null;
  let quotaUsed = 0;
  let skipped = 0;
  let status: DiscoveryResult["status"] = "completed";
  const notes: string[] = [];
  let report: DiscoveryResult["report"];
  for (;;) {
    const step = await discoverStep(brief, cursor);
    candidates.push(...step.candidates);
    quotaUsed += step.quotaUsed;
    skipped += step.skipped;
    if (step.status !== "completed") status = step.status;
    if (step.note) notes.push(step.note);
    report = step.report ?? report;
    cursor = step.cursor;
    if (step.done) break;
  }
  return { candidates, status, quotaUsed, skipped, note: notes.join(" ") || null, report };
}

/** What a live search needs to call Meta: a Page token and the brand's Instagram account id. Server-only. */
export type MarketplaceCaller = { token: string; igUserId: string };

/** The fields a live search asks for: Meta's documented basic fields (the env override is for runs only). */
const SEARCH_FIELDS = ["id", ...MARKETPLACE_FIELDS];

/** One creator in a live search, as the screen shows it. Never an address or an email. */
export type MarketplaceRow = {
  id: string;
  username: string;
  biography: string | null;
  country: string | null;
  verified: boolean | null;
  onboarded: boolean | null;
  badges: string[];
  category: string | null;
  portfolioUrl: string | null;
  profilePictureUrl: string | null;
};

/** Only https links are passed on to the browser. */
const httpsUrl = (value: unknown): string | null => {
  const raw = text(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
};
/** Meta's onboarded_status, as yes / no / not known (its exact values are not documented). */
const onboardedFlag = (value: unknown): boolean | null => {
  if (typeof value === "boolean") return value;
  const word = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!word) return null;
  if (/^(not|non|un)[_ -]?onboard|^false$|^no$/.test(word)) return false;
  if (/onboard|^true$|^yes$/.test(word)) return true;
  return null;
};
const badgeNames = (value: unknown): string[] => {
  const list = Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray((value as { data?: unknown }).data) ? (value as { data: unknown[] }).data : [];
  const names = list.flatMap((badge) => {
    if (typeof badge === "string") return [badge];
    if (badge && typeof badge === "object") {
      const item = badge as Record<string, unknown>;
      const named = text(item.name ?? item.title ?? item.label);
      return named ? [named] : [];
    }
    return [];
  });
  return [...new Set(names.map((name) => clip(name, 40)))].slice(0, 8);
};

/** A screen row from one creator Meta returned, or null without a usable username. */
export function marketplaceRow(creator: MarketplaceCreator): MarketplaceRow | null {
  const username = text(creator.username);
  const handle = username ? normalizeHandle("instagram", username) : null;
  if (!handle) return null;
  const bio = text(creator.biography);
  return {
    id: text(creator.id) ?? handle,
    username: handle,
    biography: bio ? clip(bio, 500) : null,
    country: text(creator.country),
    verified: typeof creator.is_account_verified === "boolean" ? creator.is_account_verified : null,
    onboarded: onboardedFlag(creator.onboarded_status),
    badges: badgeNames(creator.badges),
    category: text(creator.category),
    portfolioUrl: httpsUrl(creator.portfolio_url),
    profilePictureUrl: httpsUrl(creator.profile_picture_url),
  };
}

export type MarketplaceSearchPage = { rows: MarketplaceRow[]; withoutUsername: number; after: string | null };

/**
 * One page of a live Creator Marketplace search with the given filters. Nothing
 * is stored: the rows are only shown, and a person picks who goes to the
 * Review queue. Only the "after" cursor is returned (paging.next carries the
 * token). Throws MetaGraphError.
 */
export async function searchMarketplaceOnce(caller: MarketplaceCaller, filters: MarketplaceFilters, after?: string | null, counter?: { attempts: number }): Promise<MarketplaceSearchPage> {
  const params: Record<string, string> = { ...toMetaParams(filters), fields: SEARCH_FIELDS.join(","), limit: String(PAGE_SIZE) };
  if (after) params.after = after;
  const page = await metaGraphGet<MarketplacePage>(caller.token, `${encodeURIComponent(caller.igUserId)}/creator_marketplace_creators`, params, { service: SERVICE, label: "a creator search", counter });
  const rows: MarketplaceRow[] = [];
  let withoutUsername = 0;
  for (const creator of page.data ?? []) {
    const row = marketplaceRow(creator);
    if (row) rows.push(row);
    else withoutUsername += 1;
  }
  const next = page.paging?.next ? text(page.paging.cursors?.after) : null;
  return { rows, withoutUsername, after: next };
}

/** One creator's profile and numbers from Meta. A number is null when Meta did not return it in a known shape. */
export type CreatorInsights = {
  username: string;
  biography: string | null;
  country: string | null;
  verified: boolean | null;
  category: string | null;
  /** Total followers (lifetime). */
  followers: number | null;
  /** Accounts that saw the creator's content in the period below. */
  reach: number | null;
  /** Accounts that interacted with the creator's content in the period below. */
  engagedAccounts: number | null;
  /** The period Meta reported reach and engaged accounts for, e.g. "last_14_days"; null when not said. */
  period: string | null;
};

const PROFILE_FIELDS = "username,biography,country,is_account_verified,category";
const ALL_INSIGHTS = "insights.metrics(total_followers,creator_reach,creator_engaged_accounts)";
const FOLLOWERS_ONLY = "insights.metrics(total_followers)";
/** Reach and engaged accounts take a period (Meta's doc: overall; this_week, last_14_days or this_month). */
const PERIOD_INSIGHTS = "insights.metrics(creator_reach,creator_engaged_accounts).period(overall).time_range(last_14_days)";

type Metric = { name: string; value: number | null; timeRange: string | null };

/** Reads Meta's insights in the shapes seen in the docs: {data:[{name,total_value:{value}}]}, a bare array, or values[0].value. Unknown shapes give nothing. */
export function parseInsights(raw: unknown): Metric[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data) ? (raw as { data: unknown[] }).data : [];
  return list.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const name = text(item.name);
    if (!name) return [];
    if (typeof item.platform === "string" && item.platform !== "instagram") return [];
    const total = item.total_value && typeof item.total_value === "object" ? (item.total_value as Record<string, unknown>).value : undefined;
    const firstValue = Array.isArray(item.values) && item.values[0] && typeof item.values[0] === "object" ? (item.values[0] as Record<string, unknown>).value : undefined;
    return [{ name, value: count(total ?? item.value ?? firstValue), timeRange: text(item.time_range) }];
  });
}

/** The creator object for one username in a creator_marketplace_creators answer. */
const creatorFor = (page: MarketplacePage, username: string): MarketplaceCreator | undefined => {
  // Meta's list answers come wrapped in `data`; a single creator might also come back on its own.
  const single = page as unknown as MarketplaceCreator;
  const list = page.data ?? (single && (single.username || single.insights) ? [single] : []);
  return list.find((creator) => text(creator.username)?.toLowerCase() === username) ?? (list.length === 1 ? list[0] : undefined);
};

/**
 * Profile and numbers for one creator: GET creator_marketplace_creators with
 * username=<u> (no other filter may go with it). Asks for all three metrics in
 * one call; if Meta refuses that combination (a request error), asks for the
 * followers and for reach over the last 14 days separately. Throws
 * MetaGraphError; null when Meta does not return that username.
 */
export async function getCreatorInsights(caller: MarketplaceCaller, rawUsername: string, counter?: { attempts: number }): Promise<CreatorInsights | null> {
  const username = normalizeHandle("instagram", rawUsername);
  if (!username) return null;
  const path = `${encodeURIComponent(caller.igUserId)}/creator_marketplace_creators`;
  const ask = (fields: string) => metaGraphGet<MarketplacePage>(caller.token, path, { username, fields }, { service: SERVICE, label: "one creator's details", counter });

  let creator: MarketplaceCreator | undefined;
  let metrics: Metric[];
  let split = false;
  try {
    creator = creatorFor(await ask(`${PROFILE_FIELDS},${ALL_INSIGHTS}`), username);
    metrics = parseInsights(creator?.insights);
  } catch (error) {
    if (!(error instanceof MetaGraphError) || error.kind !== "request") throw error;
    split = true;
    creator = creatorFor(await ask(`${PROFILE_FIELDS},${FOLLOWERS_ONLY}`), username);
    metrics = parseInsights(creator?.insights);
  }
  if (!creator) return null;
  const metric = (name: string) => metrics.find((item) => item.name === name && item.value !== null);
  /** Asks again for metrics Meta left out (it may refuse a combination, or answer and drop one), keeping only the missing ones. */
  const fillIn = async (fields: string, names: string[], defaultRange: string | null) => {
    if (names.every((name) => metric(name))) return;
    try {
      const more = parseInsights(creatorFor(await ask(fields), username)?.insights);
      metrics.push(...more.filter((item) => names.includes(item.name) && !metric(item.name)).map((item) => ({ ...item, timeRange: item.timeRange ?? defaultRange })));
    } catch (inner) {
      if (!(inner instanceof MetaGraphError) || inner.kind !== "request") throw inner;
    }
  };
  if (!split) await fillIn(FOLLOWERS_ONLY, ["total_followers"], null);
  // We asked for the last 14 days, so that is the period even when Meta does not say it.
  await fillIn(PERIOD_INSIGHTS, ["creator_reach", "creator_engaged_accounts"], "last_14_days");
  const bio = text(creator.biography);
  return {
    username: normalizeHandle("instagram", text(creator.username) ?? username) ?? username,
    biography: bio ? clip(bio, 1000) : null,
    country: text(creator.country),
    verified: typeof creator.is_account_verified === "boolean" ? creator.is_account_verified : null,
    category: text(creator.category),
    followers: metric("total_followers")?.value ?? null,
    reach: metric("creator_reach")?.value ?? null,
    engagedAccounts: metric("creator_engaged_accounts")?.value ?? null,
    period: metric("creator_reach")?.timeRange ?? metric("creator_engaged_accounts")?.timeRange ?? null,
  };
}

/** A portal candidate from a creator a person picked in a live search. */
export function marketplaceCandidate(details: CreatorInsights): Candidate {
  return {
    ...bareProfile("meta_marketplace", "instagram", details.username),
    bio: details.biography,
    email: emailInText(details.biography),
    followers: details.followers,
    country: details.country,
    fetchedAt: new Date(),
  };
}

export type FieldCheck = { ok: true; fields: string[]; creatorId: string } | { ok: false; error: string };

/**
 * Admin only (checked by the caller): asks Meta once which fields a creator
 * object has, by reading one creator id from the list and then
 * GET /{creator-id}?metadata=1. Returns field names only, never values.
 */
export async function checkMarketplaceFields(): Promise<FieldCheck> {
  const notConfigured = missingSettings();
  if (notConfigured) return { ok: false, error: notConfigured };
  const { token, businessId } = credentials() as { token: string; businessId: string };
  try {
    const page = await metaGraphGet<MarketplacePage>(token, `${businessId}/creator_marketplace_creators`, { limit: "1" }, { service: SERVICE, label: "one creator id" });
    const creatorId = page.data?.[0]?.id ? String(page.data[0].id) : null;
    if (!creatorId) return { ok: false, error: "Meta returned no creators, so there was no creator to describe." };
    const described = await metaGraphGet<{ metadata?: { fields?: { name?: string }[] } }>(token, encodeURIComponent(creatorId), { metadata: "1" }, { service: SERVICE, label: "the creator fields" });
    const fields = [...new Set((described.metadata?.fields ?? []).flatMap((field) => (typeof field.name === "string" && /^[a-z0-9_]+$/i.test(field.name) ? [field.name] : [])))].sort();
    if (fields.length === 0) return { ok: false, error: "Meta answered but did not list any fields for a creator." };
    return { ok: true, fields, creatorId };
  } catch (error) {
    return { ok: false, error: error instanceof MetaGraphError ? error.message : "The field check failed." };
  }
}

export const creatorMarketplaceSource: CreatorSource = {
  name: "meta_marketplace",
  discover,
  discoverStep,

  async fetchCandidates(brief) {
    const result = await discover(brief);
    if (result.status === "not_configured" || result.status === "failed") throw new Error(result.note ?? "Instagram Creator Marketplace search failed.");
    return result.candidates;
  },

  async enrichProfile(platform, handle) {
    return bareProfile("meta_marketplace", platform, handle);
  },
};
