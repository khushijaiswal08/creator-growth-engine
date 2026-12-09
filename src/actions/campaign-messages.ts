"use server";

import { TemplatePurpose } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { logActivity } from "@/lib/activity";
import { allowed } from "@/lib/brand-scope";
import { MAX_FEATURED } from "@/lib/campaign-messages";
import { MAX_PASTED_LINES, pastedLines, resolvePastedProducts, type ProductLineReport } from "@/lib/featured-products";
import { db, isUniqueViolation } from "@/lib/db";
import { field, type FormState } from "@/lib/form";
import { requireUser } from "@/lib/session";

/**
 * A campaign's own messages and products (5 Dec 2026). Whoever may change the campaign's settings may change
 * these: anyone signed in, for campaigns of their own brand (the same rule as saveCampaignAutomation).
 */
async function campaignInScope(campaignId: string) {
  const user = await requireUser();
  if (typeof campaignId !== "string" || !campaignId) return null;
  const campaign = await db.campaign.findFirst({
    where: { AND: [{ id: campaignId }, allowed(user).campaigns] },
    select: { id: true, name: true, brandId: true, featuredProductIds: true },
  });
  return campaign ? { user, campaign } : null;
}

const NOT_YOURS = "This campaign is not in your brand.";

/* ------------------------------------------------------------------ products */

export type { ProductLineReport };
export type AddProductsState = (FormState & { lines?: ProductLineReport[] }) | null;

/** Adds the products behind pasted Amazon links or ASINs, and says what happened to each line. */
export async function addFeaturedProducts(_prev: AddProductsState, formData: FormData): Promise<AddProductsState> {
  const scoped = await campaignInScope(field(formData, "campaignId"));
  if (!scoped) return { error: NOT_YOURS };
  const { user, campaign } = scoped;

  const lines = pastedLines(field(formData, "links"));
  if (lines.length === 0) return { error: "Paste at least one Amazon link or ASIN." };
  if (lines.length > MAX_PASTED_LINES) return { error: `Paste at most ${MAX_PASTED_LINES} lines at a time.` };
  const { next, report } = await resolvePastedProducts(lines, campaign.brandId, campaign.featuredProductIds);

  const added = next.length - campaign.featuredProductIds.length;
  if (added > 0) {
    await db.$transaction(async (tx) => {
      await tx.campaign.update({ where: { id: campaign.id }, data: { featuredProductIds: next.slice(0, MAX_FEATURED) } });
      await logActivity(tx, { userId: user.id, kind: "note", body: `Added ${added} ${added === 1 ? "product" : "products"} to the products of "${campaign.name}".` });
    });
    revalidatePath(`/campaigns/${campaign.id}`);
  }
  return { message: added > 0 ? `${added} added.` : "Nothing new was added.", lines: report };
}

/** Takes one product off the campaign's list (the product itself is untouched). */
export async function removeFeaturedProduct(campaignId: string, productId: string): Promise<void> {
  const scoped = await campaignInScope(campaignId);
  if (!scoped || !scoped.campaign.featuredProductIds.includes(productId)) return;
  const { user, campaign } = scoped;
  await db.$transaction(async (tx) => {
    await tx.campaign.update({ where: { id: campaign.id }, data: { featuredProductIds: campaign.featuredProductIds.filter((id) => id !== productId) } });
    await logActivity(tx, { userId: user.id, kind: "note", body: `Removed a product from the products of "${campaign.name}".` });
  });
  revalidatePath(`/campaigns/${campaign.id}`);
}

/** Moves one product up or down the list; the order is the order messages list them in. */
export async function moveFeaturedProduct(campaignId: string, productId: string, direction: "up" | "down"): Promise<void> {
  const scoped = await campaignInScope(campaignId);
  if (!scoped) return;
  const ids = [...scoped.campaign.featuredProductIds];
  const from = ids.indexOf(productId);
  const to = direction === "up" ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= ids.length) return;
  [ids[from], ids[to]] = [ids[to], ids[from]];
  await db.campaign.update({ where: { id: scoped.campaign.id }, data: { featuredProductIds: ids } });
  revalidatePath(`/campaigns/${scoped.campaign.id}`);
}

/* ------------------------------------------------------------------ messages */

const PURPOSES: readonly TemplatePurpose[] = Object.values(TemplatePurpose);

/**
 * Starts this campaign's version of a general template, its text copied from the general one, ready to edit.
 * A version set aside earlier comes back as it was, edits included.
 */
export async function writeCampaignVersion(campaignId: string, generalId: string): Promise<void> {
  const scoped = await campaignInScope(campaignId);
  if (!scoped) return;
  const { user, campaign } = scoped;
  const general = await db.template.findFirst({ where: { id: generalId, campaignId: null, archived: false }, select: { id: true, name: true, purpose: true, body: true } });
  if (!general) return;
  const existing = await db.template.findFirst({ where: { campaignId: campaign.id, replacesId: general.id }, orderBy: { updatedAt: "desc" }, select: { id: true, archived: true } });
  await db.$transaction(async (tx) => {
    if (existing) {
      if (existing.archived) await tx.template.update({ where: { id: existing.id }, data: { archived: false } });
    } else {
      // The general name, unless a campaign-only message already uses it.
      const taken = await tx.template.findFirst({ where: { campaignId: campaign.id, name: general.name }, select: { id: true } });
      const name = taken ? `${general.name} (${campaign.name})`.slice(0, 80) : general.name;
      await tx.template.create({ data: { name, purpose: general.purpose, body: general.body, campaignId: campaign.id, replacesId: general.id } });
    }
    await logActivity(tx, { userId: user.id, kind: "template_saved", body: `Started the "${campaign.name}" version of "${general.name}".` });
  });
  revalidatePath(`/campaigns/${campaign.id}`);
}

/** Sets a campaign message aside (archived, never deleted): the general message is used in this campaign again. */
export async function setCampaignTemplateArchived(campaignId: string, templateId: string, archived: boolean): Promise<void> {
  const scoped = await campaignInScope(campaignId);
  if (!scoped) return;
  const { user, campaign } = scoped;
  const template = await db.template.findFirst({ where: { id: templateId, campaignId: campaign.id }, select: { id: true, name: true, archived: true, replacesId: true } });
  if (!template || template.archived === archived) return;
  await db.$transaction(async (tx) => {
    await tx.template.update({ where: { id: template.id }, data: { archived } });
    // Only say the general text is back when it still exists: an archived general message stays archived.
    const generalBack = archived && template.replacesId
      ? (await tx.template.count({ where: { id: template.replacesId, campaignId: null, archived: false } })) > 0
      : false;
    await logActivity(tx, {
      userId: user.id,
      kind: "template_saved",
      body: archived
        ? `Set aside the "${campaign.name}" message "${template.name}"${generalBack ? "; the general message is used again" : ""}.`
        : `Brought back the "${campaign.name}" message "${template.name}".`,
    });
  });
  revalidatePath(`/campaigns/${campaign.id}`);
}

/** Saves a campaign message (its own version of a general one, or a campaign-only extra), or adds an extra. */
export async function saveCampaignTemplate(_prev: FormState, formData: FormData): Promise<FormState> {
  const scoped = await campaignInScope(field(formData, "campaignId"));
  if (!scoped) return { error: NOT_YOURS };
  const { user, campaign } = scoped;

  const id = field(formData, "id");
  const name = field(formData, "name");
  const purpose = field(formData, "purpose") as TemplatePurpose;
  const body = field(formData, "body");
  if (name.length < 2 || name.length > 80) return { error: "Give the message a name of 2 to 80 characters." };
  if (!PURPOSES.includes(purpose)) return { error: "Choose what the message is for." };
  if (body.length < 10) return { error: "The message is too short." };
  if (body.length > 5000) return { error: "The message is too long." };

  try {
    const saved = await db.$transaction(async (tx) => {
      if (id) {
        // Only this campaign's own messages; a general template is never changed from here.
        const { count } = await tx.template.updateMany({ where: { id, campaignId: campaign.id }, data: { name, purpose, body } });
        if (count === 0) return false;
      } else {
        await tx.template.create({ data: { name, purpose, body, campaignId: campaign.id } });
      }
      await logActivity(tx, { userId: user.id, kind: "template_saved", body: `${id ? "Edited" : "Added"} the "${campaign.name}" message "${name}".` });
      return true;
    });
    if (!saved) return { error: "This message is not part of this campaign." };
  } catch (error) {
    if (isUniqueViolation(error)) return { error: "This campaign already has a message with that name." };
    throw error;
  }
  revalidatePath(`/campaigns/${campaign.id}`);
  return { message: id ? "Saved." : `Added "${name}".` };
}
