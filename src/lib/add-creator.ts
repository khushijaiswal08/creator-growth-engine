import type { Platform, Prisma } from "@prisma/client";
import { logActivity } from "@/lib/activity";
import { AMAZON_HANDLE_HELP, normalizeAmazonHandle } from "@/lib/amazon-handle";
import type { BrandScope } from "@/lib/brand-scope";
import { isEmail } from "@/lib/csv";
import { db, isUniqueViolation } from "@/lib/db";
import { getCreatorSource, NotImplementedError, type ProfileData } from "@/lib/fetching";
import { parseProfileUrl, profileLabel } from "@/lib/profile-url";

/** Asks the configured creator source for profile data; stub adapters fall back to manual entry. */
export async function enrichProfile(platform: Platform, handle: string): Promise<ProfileData> {
  try {
    return await getCreatorSource().enrichProfile(platform, handle);
  } catch (error) {
    if (error instanceof NotImplementedError) {
      return getCreatorSource("manual").enrichProfile(platform, handle);
    }
    throw error;
  }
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

  const campaign = input.campaignId
    ? await db.campaign.findFirst({ where: { id: input.campaignId, ...scope.campaigns }, select: { id: true, name: true } })
    : null;
  if (input.campaignId && !campaign) return { ok: false, error: "That campaign no longer exists." };
  // A creator belongs to a brand through a campaign. Without one, someone tied to a brand
  // would add a creator they could not see afterwards.
  if (!campaign && scope.brandId) return { ok: false, error: "Choose a campaign, so the creator is added to your brand." };

  const label = social ? profileLabel(social.platform, social.handle) : `Amazon @${amazonHandle}`;
  const [existingProfile, sameAmazon] = await Promise.all([
    social ? db.socialProfile.findUnique({ where: { platform_handle: social }, select: { influencerId: true } }) : null,
    amazonHandle ? findByAmazonHandle(amazonHandle) : null,
  ]);
  const existingId = existingProfile?.influencerId ?? sameAmazon?.id ?? null;

  try {
    if (existingId) {
      // One influencer exists once: reuse the record instead of creating a twin.
      const profileData = social && !existingProfile ? await enrichProfile(social.platform, social.handle) : null;
      await db.$transaction(async (tx) => {
        if (profileData) {
          // Known by their Amazon handle: the new profile is added to them.
          await tx.socialProfile.create({ data: { influencerId: existingId, ...profileFields(profileData) } });
          await logActivity(tx, { userId, kind: "profile_added", influencerId: existingId, body: `Added profile ${label} (same Amazon handle).` });
        }
        if (amazonHandle && !sameAmazon) {
          // Fill a blank Amazon handle; one they already have is never overwritten.
          const filled = await tx.influencer.updateMany({ where: { id: existingId, amazonHandle: null }, data: { amazonHandle } });
          if (filled.count > 0) await logActivity(tx, { userId, kind: "influencer_updated", influencerId: existingId, body: `Added Amazon handle @${amazonHandle}.` });
        }
        if (campaign) await attachToCampaign(tx, { campaignId: campaign.id, campaignName: campaign.name, influencerId: existingId, userId });
      });
      return { ok: true, influencerId: existingId, existed: true, campaignId: campaign?.id ?? null };
    }

    const data = social ? await enrichProfile(social.platform, social.handle) : null;
    const influencerId = await db.$transaction(async (tx) => {
      const influencer = await tx.influencer.create({
        data: {
          name: input.name?.trim() || data?.name || social?.handle || amazonHandle || "Creator",
          email: email ?? data?.email ?? null,
          location: input.location?.trim() || data?.location || null,
          amazonHandle,
          profiles: data ? { create: profileFields(data) } : undefined,
        },
      });
      await logActivity(tx, {
        userId,
        kind: "influencer_created",
        influencerId: influencer.id,
        body: social ? `Created from profile URL (${label})${amazonHandle ? `, Amazon @${amazonHandle}` : ""}.` : `Created from Amazon handle @${amazonHandle}.`,
      });
      if (campaign) await attachToCampaign(tx, { campaignId: campaign.id, campaignName: campaign.name, influencerId: influencer.id, userId });
      return influencer.id;
    });
    return { ok: true, influencerId, existed: false, campaignId: campaign?.id ?? null };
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
