import { logActivity } from "@/lib/activity";
import type { BrandScope } from "@/lib/brand-scope";
import { amazonShown } from "@/lib/brands";
import { db } from "@/lib/db";

/**
 * 7 Dec 2026: turns a campaign's "Amazon Creator Connections campaign" setting on or off. Only a campaign inside
 * the person's brand scope is found (the same rule as the campaign's timers and products); another brand's
 * campaign is "no longer there".
 */
export async function setCampaignCreatorConnections(
  campaignId: string,
  on: boolean,
  who: { userId: string; scope: BrandScope },
): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  const campaign = await db.campaign.findFirst({ where: { id: campaignId, ...who.scope.campaigns }, select: { id: true, name: true, brandId: true, creatorConnections: true } });
  if (!campaign) return { ok: false, error: "This campaign no longer exists." };
  // A brand with no Amazon tools (Ridhi, 10 Dec 2026) never runs a Creator Connections campaign.
  if (on && !amazonShown(campaign.brandId)) return { ok: false, error: "This brand does not use Amazon Creator Connections." };
  if (campaign.creatorConnections === on) return { ok: true, changed: false };
  await db.$transaction(async (tx) => {
    await tx.campaign.update({ where: { id: campaign.id }, data: { creatorConnections: on } });
    await logActivity(tx, {
      userId: who.userId,
      kind: "note",
      body: on ? `"${campaign.name}" marked as an Amazon Creator Connections campaign.` : `"${campaign.name}" is no longer marked as an Amazon Creator Connections campaign.`,
    });
  });
  return { ok: true, changed: true };
}
