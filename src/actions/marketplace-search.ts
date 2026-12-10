"use server";

import { revalidatePath } from "next/cache";
import { allowed } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import { admitPickedCreators } from "@/lib/discovery";
import {
  getCreatorInsights,
  marketplaceCandidate,
  searchMarketplaceOnce,
  type CreatorInsights,
  type MarketplaceCaller,
  type MarketplaceRow,
} from "@/lib/fetching/adapters/creator-marketplace";
import { bareProfile, mapLimit } from "@/lib/fetching/adapters/shared";
import type { Candidate } from "@/lib/fetching/types";
import { MAX_PICK, parseMarketplaceFilters } from "@/lib/marketplace-filters";
import { marketplaceConnection } from "@/lib/meta-connection";
import { MetaGraphError } from "@/lib/meta-graph";
import { normalizeHandle } from "@/lib/profile-url";
import { requireUser } from "@/lib/session";
import { loadSuppressions } from "@/lib/suppression";

/**
 * Live Instagram Creator Marketplace search on a campaign's Discovery tab.
 * Admin only, and only for a campaign of a brand the admin may open. The Meta
 * token stays on the server (lib/meta-connection, lib/meta-graph); nothing here
 * returns it. A search only shows creators. A person picks who goes to the
 * Review queue, and there a person still approves or rejects each one. Nobody is
 * contacted.
 */

/**
 * Where a creator from the search stands for this campaign's brand: "in_portal" means in another campaign of the
 * same brand. A creator another brand works with counts as "new" here (9 Dec 2026: the brands share creators).
 */
export type RowStatus = "new" | "in_portal" | "in_campaign" | "do_not_contact";
export type SearchRow = MarketplaceRow & { status: RowStatus };
export type SearchAccount = { igUsername: string | null; source: "login" | "env" };

export type SearchResult =
  | { ok: true; rows: SearchRow[]; after: string | null; withoutUsername: number; sample: boolean; account: SearchAccount }
  | { ok: false; error: string; notConnected?: boolean };

export type InsightsResult = { ok: true; details: CreatorInsights } | { ok: false; error: string };

export type AddResult =
  | { ok: true; added: number; alreadyKnown: number; skipped: number; outcomes: Record<string, "added" | "known" | "blocked">; detailsMissing: number }
  | { ok: false; error: string };

const NOT_CONNECTED = "Instagram Creator Marketplace is not connected. An admin can connect it in Admin › Connected Instagram account.";
const LOGIN_EXPIRED = "The Facebook connection has expired. Connect Instagram again in Admin › Connected Instagram account.";

type Gate = { ok: true; userId: string; brandId: string; caller: MarketplaceCaller; account: SearchAccount } | { ok: false; error: string; notConnected?: boolean };

async function gate(campaignId: string): Promise<Gate> {
  const user = await requireUser();
  if (user.role !== "admin") return { ok: false, error: "Only an admin can search the Instagram Creator Marketplace." };
  const campaign = await db.campaign.findFirst({ where: { id: campaignId, ...allowed(user).campaigns }, select: { id: true, brandId: true } });
  if (!campaign) return { ok: false, error: "This campaign no longer exists." };
  const connection = await marketplaceConnection();
  if (!connection) return { ok: false, error: NOT_CONNECTED, notConnected: true };
  return { ok: true, userId: user.id, brandId: campaign.brandId, caller: { token: connection.token, igUserId: connection.igUserId }, account: { igUsername: connection.igUsername, source: connection.source } };
}

/** Meta's message (already free of secrets), or the fallback. A Facebook Login token that stopped working is told as such. */
const failure = (error: unknown, fallback: string, account: SearchAccount) => {
  if (!(error instanceof MetaGraphError)) return fallback;
  return account.source === "login" && error.kind === "token" ? LOGIN_EXPIRED : error.message;
};
/** Meta's paging cursors are short base64-like strings. Anything else is refused rather than sent on. */
const validCursor = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 500 && /^[A-Za-z0-9_\-=%.]+$/.test(value);

/** One page of creators for the filters. `after` is the cursor from the previous page ("Load more"). */
export async function searchMarketplaceAction(campaignId: string, filtersInput: unknown, after?: string | null): Promise<SearchResult> {
  const checked = await gate(campaignId);
  if (!checked.ok) return checked;
  const parsed = parseMarketplaceFilters(filtersInput);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (after !== undefined && after !== null && !validCursor(after)) return { ok: false, error: "That page of results is no longer available. Search again." };

  let page;
  try {
    page = await searchMarketplaceOnce(checked.caller, parsed.filters, after ?? null);
  } catch (error) {
    return { ok: false, error: failure(error, "The Instagram Creator Marketplace search failed.", checked.account) };
  }
  const rows = await withStatus(campaignId, checked.brandId, page.rows);
  return {
    ok: true,
    rows,
    after: page.after,
    withoutUsername: page.withoutUsername,
    // Under standard access Meta answers with test creators named mocked_username_*.
    sample: rows.some((row) => row.username.startsWith("mocked_username")),
    account: checked.account,
  };
}

/**
 * Marks who is already in this campaign, in another campaign of the same brand, or on the do-not-contact list.
 * Only this brand's links are read, so another brand's campaigns never show and never stop a pick.
 */
async function withStatus(campaignId: string, brandId: string, rows: MarketplaceRow[]): Promise<SearchRow[]> {
  if (rows.length === 0) return [];
  const handles = rows.map((row) => row.username);
  const [profiles, suppressions] = await Promise.all([
    db.socialProfile.findMany({
      where: { platform: "instagram", handle: { in: handles } },
      select: { handle: true, influencer: { select: { campaigns: { where: { campaign: { brandId } }, select: { campaignId: true } } } } },
    }),
    loadSuppressions(rows.map((row) => ({ email: null, profiles: [{ platform: "instagram" as const, handle: row.username }] }))),
  ]);
  const links = new Map(profiles.map((profile) => [profile.handle, profile.influencer.campaigns.map((link) => link.campaignId)]));
  return rows.map((row) => {
    const brandLinks = links.get(row.username) ?? [];
    const status: RowStatus = suppressions.reasonFor({ email: null, profiles: [{ platform: "instagram", handle: row.username }] })
      ? "do_not_contact"
      : brandLinks.includes(campaignId)
        ? "in_campaign"
        : brandLinks.length > 0
          ? "in_portal"
          : "new";
    return { ...row, status };
  });
}

/** Bio, followers, reach and engaged accounts for one creator, from Meta. Shown only; nothing is stored. */
export async function creatorInsightsAction(campaignId: string, username: string): Promise<InsightsResult> {
  const checked = await gate(campaignId);
  if (!checked.ok) return checked;
  const handle = typeof username === "string" ? normalizeHandle("instagram", username) : null;
  if (!handle) return { ok: false, error: "That does not look like an Instagram username." };
  try {
    const details = await getCreatorInsights(checked.caller, handle);
    if (!details) return { ok: false, error: `Meta returned no details for @${handle}.` };
    return { ok: true, details };
  } catch (error) {
    return { ok: false, error: failure(error, "Reading this creator's details from Meta failed.", checked.account) };
  }
}

/**
 * Sends the creators a person ticked into the campaign as Discovered, through
 * the normal checks (already in this brand's campaigns, do-not-contact list).
 * Creators already in this brand's campaigns are counted as such without asking
 * Meta, as the normal checks would not add them anyway. A creator Setu has only
 * through another brand is added as they are (their profile is already stored,
 * so Meta is not asked either). Each new one's profile and follower count is
 * read from Meta first; AI fit scoring and a person's decision in the Review
 * queue follow as for any discovered creator.
 */
export async function addMarketplaceCreatorsToReviewAction(campaignId: string, usernames: unknown, filtersInput?: unknown): Promise<AddResult> {
  const checked = await gate(campaignId);
  if (!checked.ok) return checked;
  if (!Array.isArray(usernames)) return { ok: false, error: "Choose at least one creator." };
  const handles = [...new Set(usernames.flatMap((value) => (typeof value === "string" ? [normalizeHandle("instagram", value)] : [])).filter((value): value is string => Boolean(value)))];
  if (handles.length === 0) return { ok: false, error: "Choose at least one creator." };
  if (handles.length > MAX_PICK) return { ok: false, error: `Choose at most ${MAX_PICK} creators at a time.` };
  const filters = filtersInput === undefined ? null : parseMarketplaceFilters(filtersInput);
  if (filters && !filters.ok) return { ok: false, error: filters.error };

  // Already in this brand's campaigns: admitCandidates would not add them, so no Meta call is spent on them.
  // Already stored through another brand only: admitCandidates adds them as they are, so no Meta call either.
  const storedRows = await db.socialProfile.findMany({
    where: { platform: "instagram", handle: { in: handles } },
    select: { handle: true, influencer: { select: { campaigns: { where: { campaign: { brandId: checked.brandId } }, select: { id: true }, take: 1 } } } },
  });
  const known = new Set(storedRows.filter((row) => row.influencer.campaigns.length > 0).map((row) => row.handle));
  const stored = new Set(storedRows.map((row) => row.handle));
  const knownOutcomes = Object.fromEntries([...known].map((handle) => [handle, "known" as const]));
  const toFetch = handles.filter((handle) => !stored.has(handle));
  const storedElsewhere = handles.filter((handle) => stored.has(handle) && !known.has(handle));
  if (toFetch.length === 0 && storedElsewhere.length === 0) return { ok: true, added: 0, alreadyKnown: known.size, skipped: 0, outcomes: knownOutcomes, detailsMissing: 0 };

  const counter = { attempts: 0 };
  const candidates: Candidate[] = storedElsewhere.map((handle) => bareProfile("meta_marketplace", "instagram", handle));
  const withoutDetails = new Set<string>();
  let stop: MetaGraphError | null = null;
  await mapLimit(
    toFetch,
    4,
    async (handle) => {
      try {
        const details = await getCreatorInsights(checked.caller, handle, counter);
        if (details) {
          candidates.push(marketplaceCandidate(details));
          return;
        }
      } catch (error) {
        // A bad token, a missing permission or the rate limit will not get better for the next creator.
        if (error instanceof MetaGraphError && (error.kind === "token" || error.kind === "permission" || error.kind === "rate_limit")) {
          stop = error;
          return;
        }
      }
      withoutDetails.add(handle);
      candidates.push({ ...bareProfile("meta_marketplace", "instagram", handle), fetchNote: "Details could not be read from Meta's Creator Marketplace." });
    },
    () => stop !== null,
  );
  if (stop) return { ok: false, error: failure(stop, "Reading the creators' details from Meta failed.", checked.account) };

  const picked = await admitPickedCreators({
    campaignId,
    userId: checked.userId,
    candidates,
    filters: filters?.ok ? filters.filters : null,
    quotaUsed: counter.attempts,
    note: withoutDetails.size > 0 ? `${withoutDetails.size} without details from Meta.` : null,
  });
  // Only creators actually added count as "added without Meta's details".
  const detailsMissing = [...withoutDetails].filter((handle) => picked.outcomes[handle] === "added").length;
  revalidatePath(`/campaigns/${campaignId}`);
  revalidatePath(`/campaigns/${campaignId}/review`);
  revalidatePath("/influencers");
  return { ok: true, added: picked.added, alreadyKnown: picked.alreadyKnown + known.size, skipped: picked.skipped, outcomes: { ...knownOutcomes, ...picked.outcomes }, detailsMissing };
}
