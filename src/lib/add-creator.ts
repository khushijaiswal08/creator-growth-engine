import type { Platform, Prisma } from "@prisma/client";
import { logActivity } from "@/lib/activity";
import { AMAZON_HANDLE_HELP, normalizeAmazonHandle } from "@/lib/amazon-handle";
import type { BrandScope } from "@/lib/brand-scope";
import { isEmail } from "@/lib/csv";
import { db, isUniqueViolation } from "@/lib/db";
import { getCreatorSource, NotImplementedError, type ProfileData } from "@/lib/fetching";
import { enrichInstagramProfile } from "@/lib/fetching/adapters/meta-free";
import { parseProfileUrl, profileLabel } from "@/lib/profile-url";
import { savePublicPosts } from "@/lib/public-posts";

/**
 * Profile data for a pasted link. Instagram is always read through Business Discovery when the Meta key is set,
 * whatever CREATOR_SOURCE says (9 Dec 2026: followers were never filled for pasted links before); it gives up after
 * a few seconds and then returns the bare profile with a note, so adding a creator is never blocked. Other platforms
 * ask the configured creator source; stub adapters fall back to manual entry.
 */
export async function enrichProfile(platform: Platform, handle: string): Promise<ProfileData> {
  if (platform === "instagram") {
    const { profile, outcome } = await enrichInstagramProfile(handle);
    if (outcome === "found") return profile;
    // The configured source would only ask Business Discovery again: a second Meta call costs time (past Netlify's
    // limit when Meta is slow) and counts against the hourly limit, for the same answer.
    if (configuredIsMetaFree()) return profile;
    const fallback = await configuredProfile(platform, handle).catch(() => null);
    // Another source that did fetch something wins; otherwise the note says why the numbers are missing.
    return fallback?.fetchedAt ? fallback : { ...(fallback ?? profile), fetchNote: profile.fetchNote };
  }
  return configuredProfile(platform, handle);
}

function configuredIsMetaFree(): boolean {
  try {
    return getCreatorSource() === getCreatorSource("meta_free");
  } catch {
    return false;
  }
}

async function configuredProfile(platform: Platform, handle: string): Promise<ProfileData> {
  try {
    return await getCreatorSource().enrichProfile(platform, handle);
  } catch (error) {
    if (error instanceof NotImplementedError) {
      return getCreatorSource("manual").enrichProfile(platform, handle);
    }
    throw error;
  }
}

/** The most followers anyone may type by hand: a typo guard, not a rule about creators. */
const MAX_TYPED_FOLLOWERS = 1_000_000_000;

/**
 * Followers as the team types them: "12400", "12,400", "12.4K", "1.2M". Null for a blank box, an error for anything
 * else. Used only when Instagram could not share the figure (personal accounts).
 */
export function parseTypedFollowers(raw: string | null | undefined): { ok: true; value: number | null } | { ok: false; error: string } {
  const text = (raw ?? "").trim().replace(/[\s,]/g, "").toLowerCase();
  if (!text) return { ok: true, value: null };
  const match = /^(\d+(?:\.\d+)?)([km]?)$/.exec(text);
  const value = match ? Math.round(Number(match[1]) * (match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1)) : NaN;
  if (!Number.isFinite(value) || value > MAX_TYPED_FOLLOWERS) return { ok: false, error: "Followers must be a number, like 12400 or 12.4K." };
  return { ok: true, value };
}

export const TYPED_FOLLOWERS_NOTE = "Followers typed by hand when the creator was added.";

/** A fetched figure always wins; the typed one is kept only when nothing was fetched, and the row stays "manual". */
export function withTypedFollowers(data: ProfileData, typed: number | null): ProfileData {
  if (typed === null || data.followers !== null) return data;
  return { ...data, followers: typed, fetchNote: TYPED_FOLLOWERS_NOTE };
}

const KNOWN_PROFILE = {
  id: true,
  influencerId: true,
  followers: true,
  engagementRate: true,
  bio: true,
  website: true,
  lastPostAt: true,
  lastFetchedAt: true,
  recentCaptions: true,
} as const;

type KnownProfile = Prisma.SocialProfileGetPayload<{ select: typeof KNOWN_PROFILE }>;

/**
 * A creator already in the portal without a follower figure: the missing figures are filled from the fresh look (or
 * from the box the person typed in). Only empty fields are written, so nothing a person typed earlier, and no number
 * fetched before, is ever overwritten. Null when there is nothing to write.
 */
export function missingFigures(current: KnownProfile, data: ProfileData | null, typed: number | null): Prisma.SocialProfileUpdateManyMutationInput | null {
  if (current.followers !== null) return null;
  if (data?.fetchedAt && data.followers !== null) {
    return {
      followers: data.followers,
      source: data.source,
      lastFetchedAt: data.fetchedAt,
      fetchNote: null,
      ...(current.engagementRate === null && data.engagementRate !== null ? { engagementRate: data.engagementRate } : {}),
      ...(current.bio === null && data.bio ? { bio: data.bio } : {}),
      ...(current.website === null && data.website ? { website: data.website } : {}),
      ...(current.lastPostAt === null && data.lastPostAt ? { lastPostAt: data.lastPostAt, lastPostUrl: data.lastPostUrl } : {}),
      ...(current.recentCaptions.length === 0 && data.recentCaptions.length > 0 ? { recentCaptions: data.recentCaptions } : {}),
    };
  }
  if (typed !== null) return { followers: typed, fetchNote: TYPED_FOLLOWERS_NOTE };
  // Nothing to fill: on a profile that was never fetched, the note at least says why.
  return data?.fetchNote && current.lastFetchedAt === null ? { fetchNote: data.fetchNote } : null;
}

/** Keeps the public posts the look returned, for the Review queue's insights. Never fails the add. */
async function keepPublicPosts(profileId: string | null | undefined, data: ProfileData | null): Promise<void> {
  if (!profileId || !data?.fetchedAt || data.recentPosts.length === 0) return;
  await savePublicPosts(profileId, data.recentPosts, data.fetchedAt).catch(() => undefined);
}

export function profileFields(data: ProfileData) {
  return {
    platform: data.platform,
    handle: data.handle,
    followers: data.followers,
    engagementRate: data.engagementRate,
    bio: data.bio,
    website: data.website,
    lastFetchedAt: data.fetchedAt,
    country: data.country,
    lastPostAt: data.lastPostAt,
    lastPostUrl: data.lastPostUrl,
    recentCaptions: data.recentCaptions,
    fetchNote: data.fetchNote,
    // Only a source that actually fetched something gets credit for the row.
    source: data.fetchedAt ? data.source : ("manual" as const),
  };
}

/** Adds the influencer to the campaign unless already there. Returns true when a row was created. */
export async function attachToCampaign(
  tx: Prisma.TransactionClient,
  args: { campaignId: string; campaignName: string; influencerId: string; userId: string },
): Promise<boolean> {
  const existing = await tx.campaignCreator.findUnique({
    where: {
      campaignId_influencerId: { campaignId: args.campaignId, influencerId: args.influencerId },
    },
    select: { id: true },
  });
  if (existing) return false;

  const created = await tx.campaignCreator.create({
    data: { campaignId: args.campaignId, influencerId: args.influencerId, ownerId: args.userId },
  });
  await logActivity(tx, {
    userId: args.userId,
    kind: "added_to_campaign",
    campaignCreatorId: created.id,
    influencerId: args.influencerId,
    body: `Added to campaign "${args.campaignName}".`,
  });
  return true;
}

export type AddCreatorInput = {
  /** A profile link (Instagram, TikTok, YouTube); "" when the creator is added by their Amazon handle only. */
  url: string;
  /** The Amazon storefront handle or link, as typed; "" when none. */
  amazonHandle: string;
  name: string | null;
  email: string | null;
  location: string | null;
  campaignId: string | null;
  /** Followers typed in the optional box ("12,400", "12.4K"); used only when Instagram shares no figure. */
  followers?: string | null;
};

export type AddCreatorResult = { ok: false; error: string } | { ok: true; influencerId: string; existed: boolean; campaignId: string | null };

/** The oldest creator with this Amazon handle: the same person, whichever brand found them first. */
export function findByAmazonHandle(handle: string) {
  return db.influencer.findFirst({ where: { amazonHandle: handle }, orderBy: { createdAt: "asc" }, select: { id: true, amazonHandle: true } });
}

/**
 * Add creator (7 Dec 2026: by a profile link, an Amazon handle, or both). A profile or an Amazon handle the portal
 * already knows is the same person: they are added to the campaign instead of being created twice, exactly as a
 * known profile always was. An Amazon handle makes them a Creator Connections creator. Someone tied to one brand
 * must choose one of their own brand's campaigns.
 */
export async function addCreator(input: AddCreatorInput, who: { userId: string; scope: BrandScope }): Promise<AddCreatorResult> {
  const { scope, userId } = who;
  const url = input.url.trim();
  const rawAmazon = input.amazonHandle.trim();
  if (!url && !rawAmazon) return { ok: false, error: "Paste a profile link or type their Amazon handle. One of the two is needed." };

  let social: { platform: Platform; handle: string } | null = null;
  if (url) {
    const parsed = parseProfileUrl(url);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    social = parsed.profile;
  }
  const amazonHandle = rawAmazon ? normalizeAmazonHandle(rawAmazon) : null;
  if (rawAmazon && !amazonHandle) return { ok: false, error: AMAZON_HANDLE_HELP };

  const email = input.email?.trim().toLowerCase() || null;
  if (email && !isEmail(email)) return { ok: false, error: "Email is not valid." };
  const typedFollowers = parseTypedFollowers(input.followers);
  if (!typedFollowers.ok) return { ok: false, error: typedFollowers.error };
  const typed = social ? typedFollowers.value : null;

  const campaign = input.campaignId
    ? await db.campaign.findFirst({ where: { id: input.campaignId, ...scope.campaigns }, select: { id: true, name: true } })
    : null;
  if (input.campaignId && !campaign) return { ok: false, error: "That campaign no longer exists." };
  // A creator belongs to a brand through a campaign. Without one, someone tied to a brand
  // would add a creator they could not see afterwards.
  if (!campaign && scope.brandId) return { ok: false, error: "Choose a campaign, so the creator is added to your brand." };

  const label = social ? profileLabel(social.platform, social.handle) : `Amazon @${amazonHandle}`;
  const [existingProfile, sameAmazon] = await Promise.all([
    social ? db.socialProfile.findUnique({ where: { platform_handle: social }, select: KNOWN_PROFILE }) : null,
    amazonHandle ? findByAmazonHandle(amazonHandle) : null,
  ]);
  const existingId = existingProfile?.influencerId ?? sameAmazon?.id ?? null;

  try {
    if (existingId) {
      // One influencer exists once: reuse the record instead of creating a twin. A known profile without followers
      // is looked up again so the missing figures get filled (9 Dec 2026).
      const profileData = social && (!existingProfile || existingProfile.followers === null) ? await enrichProfile(social.platform, social.handle) : null;
      // A figure typed by hand is written only onto a creator already in the person's own brand: another brand's
      // record is never changed by someone who cannot see it (figures read from Instagram are public and still fill).
      // A creator in no campaign at all belongs to no brand yet, so the typed figure fills them too.
      const inScope =
        !existingProfile ||
        scope.brandId === null ||
        (await db.influencer.count({ where: { id: existingProfile.influencerId, OR: [scope.influencers, { campaigns: { none: {} } }] } })) > 0;
      const fill = existingProfile ? missingFigures(existingProfile, profileData, inScope ? typed : null) : null;
      const postsFor = await db.$transaction(async (tx) => {
        let fetchedProfileId: string | null = null;
        if (profileData && !existingProfile) {
          // Known by their Amazon handle: the new profile is added to them.
          const created = await tx.socialProfile.create({ data: { influencerId: existingId, ...profileFields(withTypedFollowers(profileData, typed)) }, select: { id: true } });
          await logActivity(tx, { userId, kind: "profile_added", influencerId: existingId, body: `Added profile ${label} (same Amazon handle).` });
          fetchedProfileId = created.id;
        }
        if (existingProfile && fill) {
          // Only empty fields are written (see missingFigures); "followers: null" in the filter means a figure someone
          // typed in the meantime is never replaced either.
          const filled = await tx.socialProfile.updateMany({ where: { id: existingProfile.id, followers: null }, data: fill });
          if (filled.count > 0 && fill.lastFetchedAt) fetchedProfileId = existingProfile.id;
        }
        if (amazonHandle && !sameAmazon) {
          // Fill a blank Amazon handle; one they already have is never overwritten.
          const filled = await tx.influencer.updateMany({ where: { id: existingId, amazonHandle: null }, data: { amazonHandle } });
          if (filled.count > 0) await logActivity(tx, { userId, kind: "influencer_updated", influencerId: existingId, body: `Added Amazon handle @${amazonHandle}.` });
        }
        if (campaign) await attachToCampaign(tx, { campaignId: campaign.id, campaignName: campaign.name, influencerId: existingId, userId });
        return fetchedProfileId;
      });
      await keepPublicPosts(postsFor, profileData);
      return { ok: true, influencerId: existingId, existed: true, campaignId: campaign?.id ?? null };
    }

    const data = social ? await enrichProfile(social.platform, social.handle) : null;
    const created = await db.$transaction(async (tx) => {
      const influencer = await tx.influencer.create({
        data: {
          name: input.name?.trim() || data?.name || social?.handle || amazonHandle || "Creator",
          email: email ?? data?.email ?? null,
          location: input.location?.trim() || data?.location || null,
          amazonHandle,
          profiles: data ? { create: profileFields(withTypedFollowers(data, typed)) } : undefined,
        },
        select: { id: true, profiles: { select: { id: true } } },
      });
      await logActivity(tx, {
        userId,
        kind: "influencer_created",
        influencerId: influencer.id,
        body: social ? `Created from profile URL (${label})${amazonHandle ? `, Amazon @${amazonHandle}` : ""}.` : `Created from Amazon handle @${amazonHandle}.`,
      });
      if (campaign) await attachToCampaign(tx, { campaignId: campaign.id, campaignName: campaign.name, influencerId: influencer.id, userId });
      return influencer;
    });
    await keepPublicPosts(created.profiles[0]?.id, data);
    return { ok: true, influencerId: created.id, existed: false, campaignId: campaign?.id ?? null };
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, error: `${label} was just added by someone else.` };
    throw error;
  }
}

/**
 * The Amazon handle typed on a creator's edit form, checked (7 Dec 2026): blank clears it, their own handle unchanged
 * is always fine, a new handle another creator already has is refused (that person is named only when the editor may see them, so another brand's creator is
 * never given away).
 */
export async function checkAmazonHandleEdit(influencerId: string, raw: string, scope: BrandScope): Promise<{ ok: true; handle: string | null } | { ok: false; error: string }> {
  if (!raw.trim()) return { ok: true, handle: null };
  const handle = normalizeAmazonHandle(raw);
  if (!handle) return { ok: false, error: AMAZON_HANDLE_HELP };
  // The handle the creator already has is kept as it is, without the clash check: the edit form always sends the
  // field, so if two creators ever share a handle, editing a name or email must still work (7 Dec 2026).
  const current = await db.influencer.findUnique({ where: { id: influencerId }, select: { amazonHandle: true } });
  if (current?.amazonHandle === handle) return { ok: true, handle };
  const other = await db.influencer.findFirst({ where: { amazonHandle: handle, id: { not: influencerId } }, select: { id: true } });
  if (!other) return { ok: true, handle };
  const visible = await db.influencer.findFirst({ where: { id: other.id, ...scope.influencers }, select: { name: true } });
  return { ok: false, error: visible ? `Amazon @${handle} already belongs to ${visible.name}.` : `Amazon @${handle} already belongs to another creator in the portal.` };
}
