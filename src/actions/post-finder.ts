"use server";

import { revalidatePath } from "next/cache";
import { allowed } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import { confirmPostCandidate, dismissPostCandidate } from "@/lib/post-finder";
import { requireUser } from "@/lib/session";

/** A suggestion this person may decide on: one of their brand's creators. Another brand's is reported as not found. */
async function inScope(candidateId: string) {
  const user = await requireUser();
  const candidate = await db.postCandidate.findFirst({
    where: { id: candidateId, campaignCreator: allowed(user).creators },
    select: { id: true, campaignCreator: { select: { influencerId: true, campaignId: true } } },
  });
  return { user, candidate };
}

function revalidate(where: { influencerId: string; campaignId: string }) {
  revalidatePath("/content");
  revalidatePath("/today");
  revalidatePath(`/influencers/${where.influencerId}`);
  revalidatePath(`/campaigns/${where.campaignId}`);
}

/** "Yes, that's it": the suggestion becomes the creator's post. */
export async function confirmSuggestedPost(candidateId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const { user, candidate } = await inScope(String(candidateId ?? ""));
  if (!candidate) return { ok: false, error: "Suggestion not found." };
  const result = await confirmPostCandidate(candidate.id, user.id);
  if (result.ok) revalidate(candidate.campaignCreator);
  return result;
}

/** "Not ours": never suggested again for this collaboration. */
export async function dismissSuggestedPost(candidateId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const { user, candidate } = await inScope(String(candidateId ?? ""));
  if (!candidate) return { ok: false, error: "Suggestion not found." };
  const result = await dismissPostCandidate(candidate.id, user.id);
  if (result.ok) revalidate(candidate.campaignCreator);
  return result;
}
