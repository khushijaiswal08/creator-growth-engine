"use server";

import { revalidatePath } from "next/cache";
import { allowed } from "@/lib/brand-scope";
import { previewCampaignBin, previewCreatorBin, setCreatorBinned, type BinPreview, type BinResult } from "@/lib/bin";
import { requireUser } from "@/lib/session";

/**
 * The bin at the end of each row on the Creators and Campaigns lists. Every check (signed in, inside the
 * person's brand; anyone on the team, 11 Dec 2026) is made here on the server; the rules are in src/lib/bin.ts.
 * Moving a campaign to the Bin and back uses setCampaignArchived in src/actions/campaigns.ts.
 */

const idOf = (value: unknown) => (typeof value === "string" ? value : "");

async function who() {
  const user = await requireUser();
  return { userId: user.id, role: user.role, scope: allowed(user) };
}

/** What moving this creator to the Bin affects, for the question asked first. */
export async function previewCreatorBinAction(influencerId: string): Promise<BinPreview> {
  return previewCreatorBin(idOf(influencerId), await who());
}

/** What moving this campaign to the Bin affects, for the question asked first. */
export async function previewCampaignBinAction(campaignId: string): Promise<BinPreview> {
  return previewCampaignBin(idOf(campaignId), await who());
}

/** Moves a creator to the Bin (true) or restores them (false). */
export async function setCreatorBinnedAction(influencerId: string, binned: boolean): Promise<BinResult> {
  const id = idOf(influencerId);
  const result = await setCreatorBinned(id, binned === true, await who());
  if (result.ok) {
    revalidatePath("/influencers");
    revalidatePath(`/influencers/${id}`);
  }
  return result;
}
