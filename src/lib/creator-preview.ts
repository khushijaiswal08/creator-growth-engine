import type { Platform } from "@prisma/client";
import type { BrandScope } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import { enrichInstagramProfile } from "@/lib/fetching/adapters/meta-free";
import { clip } from "@/lib/fetching/adapters/shared";
import { parseProfileUrl, profileLabel } from "@/lib/profile-url";

/** How long the preview may wait for Instagram: the person is watching the form. */
const PREVIEW_BUDGET_MS = 5_000;

export const PERSONAL_ACCOUNT_NOTE = "Instagram only shares numbers for business or creator accounts. Type the followers if you know them.";
const OTHER_PLATFORM_NOTE = "Setu reads followers from Instagram links only. Type them if you know them.";
const NOT_READ_NOTE = "Instagram could not be read just now. Type the followers if you know them; Setu tries again when you add.";

export type LinkPreview =
  | { ok: false; error: string }
  | {
      ok: true;
      platform: Platform;
      handle: string;
      label: string;
      /** Display name on the profile, for the Name box. */
      name: string | null;
      followers: number | null;
      /** The first part of the bio, for a glance. */
      bio: string | null;
      /** True when Instagram read it as a business or creator account; null when it was not asked. */
      professional: boolean | null;
      /** Plain words for the team when numbers are missing. */
      note: string | null;
      /**
       * The creator is already in the person's own brand: "mine" (with a link); null otherwise. A creator only another
       * brand works with shows as null, the same as a new one (9 Dec 2026: the brands share creators, so that is
       * never a warning). The same brand-scoped check as /influencers/new.
       */
      known: { kind: "mine"; id: string; name: string } | null;
    };

/**
 * What the Add creator form shows while a link is being pasted (9 Dec 2026): name and followers from Instagram's
 * Business Discovery, plus whether Setu already knows them. Nothing is written. Another brand's creator is never
 * named and their stored figures are never read; Instagram's own public figures are shown for anyone.
 */
export async function previewCreatorLinkFor(rawUrl: string, scope: BrandScope): Promise<LinkPreview> {
  const parsed = parseProfileUrl(typeof rawUrl === "string" ? rawUrl.slice(0, 500) : "");
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const { platform, handle } = parsed.profile;
  const label = profileLabel(platform, handle);

  const stored = await db.socialProfile.findUnique({ where: { platform_handle: { platform, handle } }, select: { influencerId: true, followers: true } });
  const mine = stored ? await db.influencer.findFirst({ where: { id: stored.influencerId, ...scope.influencers }, select: { id: true, name: true } }) : null;
  const known: Extract<LinkPreview, { ok: true }>["known"] = mine ? { kind: "mine", id: mine.id, name: mine.name } : null;
  const base = { ok: true as const, platform, handle, label, known, bio: null, professional: null };

  // Already in this person's brand with a figure: no need to ask Instagram again.
  if (mine && stored?.followers !== null && stored?.followers !== undefined) return { ...base, name: mine.name, followers: stored.followers, note: null };
  if (platform !== "instagram") return { ...base, name: null, followers: null, note: OTHER_PLATFORM_NOTE };

  const { profile, outcome } = await enrichInstagramProfile(handle, PREVIEW_BUDGET_MS);
  if (outcome === "found") {
    return { ...base, name: profile.name, followers: profile.followers, bio: profile.bio ? clip(profile.bio, 140) : null, professional: true, note: profile.followers === null ? "Instagram did not share the follower count." : null };
  }
  if (outcome === "not_professional") return { ...base, name: null, followers: null, professional: false, note: PERSONAL_ACCOUNT_NOTE };
  if (outcome === "not_configured") return { ...base, name: null, followers: null, note: "Instagram is not connected yet, so followers cannot be read. Type them if you know them." };
  return { ...base, name: null, followers: null, note: NOT_READ_NOTE };
}
