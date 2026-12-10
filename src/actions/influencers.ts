"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { logActivity } from "@/lib/activity";
import { addCreator, attachToCampaign, checkAmazonHandleEdit, enrichProfile, profileFields } from "@/lib/add-creator";
import { allowed } from "@/lib/brand-scope";
import { setCreatorBinned } from "@/lib/bin";
import { previewCreatorLinkFor, type LinkPreview } from "@/lib/creator-preview";
import { isEmail } from "@/lib/csv";
import { db, isUniqueViolation } from "@/lib/db";
import { field, optionalField, type FormState } from "@/lib/form";
import { parseProfileUrl, profileLabel } from "@/lib/profile-url";
import { hitRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { requireUser } from "@/lib/session";

export async function addInfluencerByUrl(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser();

  // 7 Dec 2026: a profile link, an Amazon handle, or both (Creator Connections creators often have no profile we know).
  const result = await addCreator(
    {
      url: field(formData, "url"),
      amazonHandle: field(formData, "amazonHandle"),
      name: optionalField(formData, "name"),
      email: optionalField(formData, "email"),
      location: optionalField(formData, "location"),
      campaignId: optionalField(formData, "campaignId"),
      followers: optionalField(formData, "followers"),
    },
    { userId: user.id, scope: allowed(user) },
  );
  if (!result.ok) return { error: result.error };

  revalidatePath("/influencers");
  if (result.campaignId) revalidatePath(`/campaigns/${result.campaignId}`);
  redirect(`/influencers/${result.influencerId}${result.existed ? "?notice=exists" : ""}`);
}

/**
 * Reads a pasted profile link for the Add creator form (9 Dec 2026): name and followers from Instagram, and whether
 * Setu already has the creator, inside the person's own brand only. Signed in, and a few dozen looks per person
 * every ten minutes so Meta's hourly limit is never used up by one form.
 */
export async function previewCreatorLink(url: string): Promise<LinkPreview> {
  const user = await requireUser();
  if (typeof url !== "string" || !url.trim()) return { ok: false, error: "Paste a profile URL." };
  if (await hitRateLimit(RATE_LIMITS.linkPreview, user.id)) return { ok: false, error: "Too many links read in a short time. Wait a few minutes, or just add the creator." };
  return previewCreatorLinkFor(url, allowed(user));
}

export async function addProfileToInfluencer(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser();
  const influencerId = field(formData, "influencerId");

  const parsed = parseProfileUrl(field(formData, "url"));
  if (!parsed.ok) return { error: parsed.error };
  const { platform, handle } = parsed.profile;
  const label = profileLabel(platform, handle);

  const scope = allowed(user);
  const influencer = await db.influencer.findFirst({ where: { id: influencerId, ...scope.influencers }, select: { id: true } });
  if (!influencer) return { error: "This influencer no longer exists." };

  // Handles are unique across all brands, so this lookup is deliberately not limited to one.
  const existing = await db.socialProfile.findUnique({
    where: { platform_handle: { platform, handle } },
    select: { influencerId: true },
  });
  if (existing) {
    if (existing.influencerId === influencerId) return { error: `${label} is already on this influencer.` };
    // Named only when this person may see them; otherwise it would give away another brand's creator.
    const owner = await db.influencer.findFirst({ where: { id: existing.influencerId, ...scope.influencers }, select: { name: true } });
    return { error: owner ? `${label} already belongs to ${owner.name}.` : `${label} already belongs to another creator in the portal.` };
  }

  const data = await enrichProfile(platform, handle);
  try {
    await db.$transaction(async (tx) => {
      await tx.socialProfile.create({ data: { influencerId, ...profileFields(data) } });
      await logActivity(tx, {
        userId: user.id,
        kind: "profile_added",
        influencerId,
        body: `Added profile ${label}.`,
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) return { error: `${label} was just added by someone else.` };
    throw error;
  }

  revalidatePath(`/influencers/${influencerId}`);
  return { message: `Added ${label}.` };
}

export async function updateInfluencer(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser();
  const influencerId = field(formData, "influencerId");

  const name = field(formData, "name");
  if (!name) return { error: "Name is required." };
  if (name.length > 120) return { error: "Name is too long." };

  const email = optionalField(formData, "email")?.toLowerCase() ?? null;
  if (email && !isEmail(email)) return { error: "Email is not valid." };

  const rawSignal = field(formData, "usSignal");
  const usSignal = rawSignal ? Number(rawSignal) : null;
  if (usSignal !== null && (!Number.isInteger(usSignal) || usSignal < 0 || usSignal > 100)) {
    return { error: "US signal must be a whole number from 0 to 100." };
  }

  const scope = allowed(user);
  const current = await db.influencer.findFirst({ where: { id: influencerId, ...scope.influencers } });
  if (!current) return { error: "This influencer no longer exists." };

  // 7 Dec 2026: the Amazon storefront handle; a form without the field leaves it as it is.
  let amazonHandle = current.amazonHandle;
  if (formData.has("amazonHandle")) {
    const checked = await checkAmazonHandleEdit(influencerId, field(formData, "amazonHandle"), scope);
    if (!checked.ok) return { error: checked.error };
    amazonHandle = checked.handle;
  }

  const next = {
    name,
    email,
    location: optionalField(formData, "location"),
    usSignal,
    notes: optionalField(formData, "notes"),
    affiliateQuote: optionalField(formData, "affiliateQuote"),
    amazonHandle,
  };

  const changed = (Object.keys(next) as (keyof typeof next)[]).filter(
    (key) => next[key] !== current[key],
  );
  if (changed.length === 0) return { message: "No changes to save." };

  await db.$transaction(async (tx) => {
    await tx.influencer.update({ where: { id: influencerId }, data: next });
    await logActivity(tx, {
      userId: user.id,
      kind: "influencer_updated",
      influencerId,
      body: `Edited ${changed.map((key) => (key === "usSignal" ? "US signal" : key === "amazonHandle" ? "Amazon handle" : key)).join(", ")}.`,
    });
  });

  revalidatePath(`/influencers/${influencerId}`);
  revalidatePath("/influencers");
  return { message: "Saved." };
}

/**
 * Creators are never hard-deleted; archiving (the Bin) hides them from the default list. Archiving hides the
 * creator from everyone, so someone tied to one brand may not do it to a creator another brand also works with;
 * a person who sees all brands can. The rule lives in src/lib/bin.ts, shared with the bin on the Creators list.
 */
export async function setInfluencerArchived(influencerId: string, archived: boolean): Promise<void> {
  const user = await requireUser();
  const result = await setCreatorBinned(typeof influencerId === "string" ? influencerId : "", archived === true, { userId: user.id, role: user.role, scope: allowed(user) });
  if (!result.ok) return;

  revalidatePath(`/influencers/${influencerId}`);
  revalidatePath("/influencers");
}

export async function addInfluencerToCampaign(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser();
  const influencerId = field(formData, "influencerId");
  const campaignId = field(formData, "campaignId");
  if (!campaignId) return { error: "Choose a campaign." };

  const scope = allowed(user);
  const [influencer, campaign] = await Promise.all([
    db.influencer.findFirst({ where: { id: influencerId, ...scope.influencers }, select: { id: true } }),
    db.campaign.findFirst({ where: { id: campaignId, ...scope.campaigns }, select: { id: true, name: true } }),
  ]);
  if (!influencer) return { error: "This influencer no longer exists." };
  if (!campaign) return { error: "That campaign no longer exists." };

  let created: boolean;
  try {
    created = await db.$transaction((tx) =>
      attachToCampaign(tx, {
        campaignId: campaign.id,
        campaignName: campaign.name,
        influencerId,
        userId: user.id,
      }),
    );
  } catch (error) {
    if (isUniqueViolation(error)) return { error: `Already in "${campaign.name}".` };
    throw error;
  }
  if (!created) return { error: `Already in "${campaign.name}".` };

  revalidatePath(`/influencers/${influencerId}`);
  revalidatePath(`/campaigns/${campaign.id}`);
  return { message: `Added to "${campaign.name}".` };
}
