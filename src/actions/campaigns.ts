"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { logActivity } from "@/lib/activity";
import { allowed } from "@/lib/brand-scope";
import { amazonShown, brandName, isBrandId } from "@/lib/brands";
import { setCampaignCreatorConnections } from "@/lib/campaign-flags";
import { deleteEmptyCampaign, setCampaignArchived as archiveOrRestore, type RemovalResult } from "@/lib/campaign-removal";
import { MAX_FEATURED } from "@/lib/campaign-messages";
import { db } from "@/lib/db";
import { MAX_PASTED_LINES, pastedLines, resolvePastedProducts } from "@/lib/featured-products";
import { field, splitKeywords, type FormState } from "@/lib/form";
import { requireUser } from "@/lib/session";
import { CAMPAIGN_STATUSES } from "@/lib/status";

const campaignSchema = z.object({
  name: z.string().min(2, "Name is required.").max(120, "Name is too long."),
  brandId: z.string().refine(isBrandId, "Choose a brand."),
  brief: z.string().min(1, "Brief is required.").max(10_000, "Brief is too long."),
  targetPosts: z.number().int().min(0).max(100_000).nullable(),
  deadline: z.date().nullable(),
  status: z.enum(CAMPAIGN_STATUSES),
});

/** Deletes a campaign with no creators in it (admins only). The rules are in src/lib/campaign-removal.ts. */
export async function deleteCampaign(campaignId: string): Promise<RemovalResult> {
  const user = await requireUser();
  const result = await deleteEmptyCampaign(typeof campaignId === "string" ? campaignId : "", { userId: user.id, role: user.role, scope: allowed(user) });
  if (result.ok) revalidatePath("/campaigns");
  return result;
}

/** Archives a campaign (the Bin), or restores it as Paused. Anyone on the team, inside their brand. Creators and their history always stay. */
export async function setCampaignArchived(campaignId: string, archived: boolean): Promise<RemovalResult> {
  const user = await requireUser();
  const result = await archiveOrRestore(typeof campaignId === "string" ? campaignId : "", archived === true, { userId: user.id, role: user.role, scope: allowed(user) });
  if (result.ok) {
    revalidatePath("/campaigns");
    revalidatePath(`/campaigns/${campaignId}`);
    revalidatePath("/today");
  }
  return result;
}

export async function createCampaign(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser();

  const rawTarget = field(formData, "targetPosts");
  const rawDeadline = field(formData, "deadline");
  const deadline = rawDeadline ? new Date(`${rawDeadline}T00:00:00Z`) : null;
  if (deadline && Number.isNaN(deadline.getTime())) return { error: "Deadline is not a valid date." };

  const parsed = campaignSchema.safeParse({
    name: field(formData, "name"),
    brandId: field(formData, "brandId"),
    brief: field(formData, "brief"),
    targetPosts: rawTarget ? Number(rawTarget) : null,
    deadline,
    status: field(formData, "status"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  if (!allowed(user).includes(parsed.data.brandId)) {
    return { error: `You work on ${brandName(user.brandId ?? "")}, so you can only create campaigns for that brand.` };
  }

  // Names are unique across all brands, so this check is deliberately not limited to one.
  const existing = await db.campaign.findFirst({
    where: { name: { equals: parsed.data.name, mode: "insensitive" } },
    select: { id: true },
  });
  if (existing) return { error: "A campaign with this name already exists." };

  // 8 Dec 2026: the products its selection link offers can be pasted here already (Amazon links or ASINs), the
  // same way as on the Products & messages tab; lines that do not match a product of this brand are left out.
  const lines = pastedLines(field(formData, "links"));
  if (lines.length > MAX_PASTED_LINES) return { error: `Paste at most ${MAX_PASTED_LINES} product links.` };
  const featuredProductIds = lines.length ? (await resolvePastedProducts(lines, parsed.data.brandId, [])).next.slice(0, MAX_FEATURED) : [];

  const campaign = await db.$transaction(async (tx) => {
    const created = await tx.campaign.create({
      data: {
        ...parsed.data,
        nicheKeywords: splitKeywords(field(formData, "nicheKeywords")),
        negativeKeywords: splitKeywords(field(formData, "negativeKeywords")),
        // 7 Dec 2026: an Amazon Creator Connections campaign, where Send message goes to Amazon first.
        // Never for a brand with no Amazon tools (Ridhi, 10 Dec 2026).
        creatorConnections: formData.get("creatorConnections") === "on" && amazonShown(parsed.data.brandId),
        featuredProductIds,
      },
    });
    await logActivity(tx, {
      userId: user.id,
      kind: "campaign_created",
      body: `Created campaign "${created.name}"${featuredProductIds.length ? ` with ${featuredProductIds.length} ${featuredProductIds.length === 1 ? "product" : "products"}` : ""}.`,
    });
    return created;
  });

  revalidatePath("/campaigns");
  // With pasted products: straight to its Products & messages tab, which says how many lines were added.
  redirect(lines.length ? `/campaigns/${campaign.id}?view=messages&pasted=${lines.length}&added=${featuredProductIds.length}` : `/campaigns/${campaign.id}`);
}

/**
 * Admin only: change a campaign's brief and keywords after it was created (30 Nov 2026: Discovery asked for
 * keywords that nobody could add). Only campaigns of the brands this person may see.
 */
export async function updateCampaignBrief(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser();
  if (user.role !== "admin") return { error: "Only an admin can change the brief and keywords." };
  const campaignId = field(formData, "campaignId");
  const campaign = await db.campaign.findFirst({ where: { AND: [{ id: campaignId }, allowed(user).campaigns] }, select: { id: true, name: true } });
  if (!campaign) return { error: "This campaign is not in your brand." };
  const brief = field(formData, "brief").trim();
  if (!brief) return { error: "The brief cannot be empty." };
  if (brief.length > 10_000) return { error: "The brief is too long." };
  const nicheKeywords = splitKeywords(field(formData, "nicheKeywords")).slice(0, 40);
  const negativeKeywords = splitKeywords(field(formData, "negativeKeywords")).slice(0, 40);
  await db.$transaction(async (tx) => {
    await tx.campaign.update({ where: { id: campaign.id }, data: { brief, nicheKeywords, negativeKeywords } });
    await logActivity(tx, { userId: user.id, kind: "campaign_created", body: `Brief and keywords of "${campaign.name}" changed: niche ${nicheKeywords.join(", ") || "none"}; avoid ${negativeKeywords.join(", ") || "none"}.` });
  });
  revalidatePath(`/campaigns/${campaign.id}`);
  return { message: "Saved." };
}

/**
 * 7 Dec 2026: marks a campaign as an Amazon Creator Connections campaign (Send message opens Amazon) or not.
 * Anyone who may change the campaign's other settings may set it, only for campaigns of their own brand.
 */
export async function saveCampaignCreatorConnections(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await requireUser();
  const campaignId = field(formData, "campaignId");
  const result = await setCampaignCreatorConnections(campaignId, formData.get("creatorConnections") === "on", { userId: user.id, scope: allowed(user) });
  if (!result.ok) return { error: result.error };
  revalidatePath(`/campaigns/${campaignId}`);
  revalidatePath("/today");
  return { message: "Saved." };
}
