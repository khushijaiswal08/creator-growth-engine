"use server";

import { revalidatePath } from "next/cache";
import { monthFromField } from "@/lib/amazon-import";
import { allowed, withinBrand } from "@/lib/brand-scope";
import { brandName, isBrandId, type BrandId } from "@/lib/brands";
import { formatPlainDay, formatPlainMonth, parseUsdField, parseWholeField, plainDayFromField, type SuggestedMatch, suggestMatches } from "@/lib/creator-connections";
import { db, isUniqueViolation } from "@/lib/db";
import { requireUser } from "@/lib/session";

type Result = { ok: true; message: string } | { ok: false; error: string };

/** How many creators of a brand the match looks through. */
const MATCH_POOL = 5000;

/**
 * The brand a person types figures for: their own, or the one they choose
 * when they have both. Naming another brand than their own is refused, not
 * quietly turned into their own: a mix-up here would be hard to spot later.
 */
function entryBrand(user: { brandId: string | null }, chosen: unknown): BrandId | null {
  const value = String(chosen ?? "");
  if (user.brandId) return isBrandId(user.brandId) && (value === "" || value === user.brandId) ? user.brandId : null;
  return isBrandId(value) ? value : null;
}

const text = (value: unknown, max: number) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);

/**
 * Creators of the brand whose name or handle looks like the name Amazon
 * shows. Nothing is saved: a person picks one (or none) in the form.
 */
export async function suggestConnectionsMatch(input: { brandId?: string; name?: string }): Promise<{ ok: true; matches: SuggestedMatch[] } | { ok: false; error: string }> {
  const user = await requireUser();
  const brandId = entryBrand(user, input?.brandId);
  if (!brandId) return { ok: false, error: "Choose the brand these figures are for." };
  const scope = withinBrand(allowed(user), brandId);
  if (!scope) return { ok: false, error: "Choose the brand these figures are for." };
  const name = text(input?.name, 120);
  if (name.length < 2) return { ok: false, error: "Type the creator's name as Amazon shows it." };
  const creators = await db.influencer.findMany({
    where: { archived: false, ...scope.influencers },
    select: { id: true, name: true, profiles: { select: { handle: true }, orderBy: { platform: "asc" } } },
    take: MATCH_POOL,
  });
  return { ok: true, matches: suggestMatches(name, creators.map((row) => ({ influencerId: row.id, name: row.name, handles: row.profiles.map((profile) => profile.handle) }))) };
}

/**
 * Saves one creator's month of Creator Connections figures for one brand.
 * The creator match is the one a person confirmed in the form (or none).
 * Typing the same month and Amazon name again replaces that month.
 */
export async function saveConnectionsMonth(input: {
  brandId?: string;
  month?: string;
  amazonCreatorName?: string;
  influencerId?: string | null;
  clicks?: string;
  orders?: string;
  salesUsd?: string;
  commissionUsd?: string;
}): Promise<Result> {
  const user = await requireUser();
  if (!input || typeof input !== "object") return { ok: false, error: "Nothing to save." };
  const brandId = entryBrand(user, input.brandId);
  if (!brandId) return { ok: false, error: "Choose the brand these figures are for." };
  const scope = withinBrand(allowed(user), brandId);
  if (!scope) return { ok: false, error: "Choose the brand these figures are for." };
  const month = monthFromField(String(input.month ?? ""));
  if (!month) return { ok: false, error: "Choose the month the figures are for (it cannot be in the future)." };
  const amazonCreatorName = text(input.amazonCreatorName, 120);
  if (amazonCreatorName.length < 2) return { ok: false, error: "Type the creator's name as Amazon shows it." };

  const clicks = parseWholeField(input.clicks);
  const orders = parseWholeField(input.orders);
  const salesUsd = parseUsdField(input.salesUsd);
  const commissionUsd = parseUsdField(input.commissionUsd);
  if (clicks === "bad" || orders === "bad") return { ok: false, error: "Clicks and orders: whole numbers only." };
  if (salesUsd === "bad" || commissionUsd === "bad") return { ok: false, error: "Sales and commission: a dollar amount, like 96 or 96.50." };
  if (clicks === null && orders === null && salesUsd === null && commissionUsd === null) return { ok: false, error: "Enter at least one figure." };

  // The confirmed creator must be one of this brand's; their latest campaign with the brand holds the row.
  const influencerId = input.influencerId ? String(input.influencerId) : null;
  let creator: { id: string; influencerId: string; name: string } | null = null;
  if (influencerId) {
    const found = await db.influencer.findFirst({ where: { id: influencerId, ...scope.influencers }, select: { id: true, name: true } });
    if (!found) return { ok: false, error: "That creator is not one of this brand's. Find the match again." };
    const monthEnd = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
    const link =
      (await db.campaignCreator.findFirst({ where: { influencerId: found.id, ...scope.creators, createdAt: { lt: monthEnd } }, orderBy: { createdAt: "desc" }, select: { id: true } })) ??
      (await db.campaignCreator.findFirst({ where: { influencerId: found.id, ...scope.creators }, orderBy: { createdAt: "desc" }, select: { id: true } }));
    if (!link) return { ok: false, error: "That creator is not one of this brand's. Find the match again." };
    creator = { id: link.id, influencerId: found.id, name: found.name };
  }

  const data = { campaignCreatorId: creator?.id ?? null, influencerId: creator?.influencerId ?? null, clicks, orders, salesUsd, commissionUsd, enteredById: user.id };
  const monthText = formatPlainMonth(month);
  const figures = [
    orders !== null ? `${orders.toLocaleString("en-US")} ${orders === 1 ? "order" : "orders"}` : null,
    salesUsd !== null ? `$${salesUsd.toLocaleString("en-US")} sales` : null,
    clicks !== null ? `${clicks.toLocaleString("en-US")} clicks` : null,
    commissionUsd !== null ? `$${commissionUsd.toLocaleString("en-US")} commission` : null,
  ].filter(Boolean);
  try {
    const replaced = await db.$transaction(async (tx) => {
      // The same month and name, however it was capitalised, is the same row.
      const existing = await tx.creatorConnectionsMonth.findFirst({ where: { brandId, month, amazonCreatorName: { equals: amazonCreatorName, mode: "insensitive" } }, select: { id: true } });
      if (existing) await tx.creatorConnectionsMonth.update({ where: { id: existing.id }, data: { ...data, amazonCreatorName } });
      else await tx.creatorConnectionsMonth.create({ data: { ...data, brandId, month, amazonCreatorName } });
      if (creator) {
        await tx.activity.create({
          data: { userId: user.id, campaignCreatorId: creator.id, influencerId: creator.influencerId, kind: "note", body: `Creator Connections figures for ${monthText} (${brandName(brandId)}) typed in from Seller Central: ${figures.join(", ")}.` },
        });
      }
      return existing !== null;
    });
    revalidatePath("/reports/amazon");
    revalidatePath("/reports/performance");
    if (creator) revalidatePath(`/influencers/${creator.influencerId}`);
    return { ok: true, message: `${replaced ? "Replaced" : "Saved"} ${monthText} for ${amazonCreatorName}${creator ? `, matched to ${creator.name}` : ", not matched to a creator"}.` };
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, error: "Someone saved this month for this name a moment ago. Refresh the page and check it." };
    throw error;
  }
}

/**
 * The creator's Amazon tier and average monthly sales on Amazon, as checked
 * on a given day. These change month to month, so the day is kept with them.
 * An empty tier or amount clears it.
 */
export async function saveAmazonCreatorDetails(influencerId: string, input: { tier?: string; gmvUsd?: string; asOf?: string }): Promise<Result> {
  const user = await requireUser();
  if (!input || typeof input !== "object") return { ok: false, error: "Nothing to save." };
  const current = await db.influencer.findFirst({ where: { id: String(influencerId ?? ""), ...allowed(user).influencers }, select: { id: true, amazonTier: true, amazonMonthlyGmvUsd: true, amazonGmvAsOf: true } });
  if (!current) return { ok: false, error: "This creator is not one you can change." };
  const tier = text(input.tier, 40) || null;
  const gmv = parseUsdField(input.gmvUsd);
  if (gmv === "bad") return { ok: false, error: "Monthly sales: a dollar amount, like 2500." };
  const asOf = tier === null && gmv === null ? null : plainDayFromField(input.asOf);
  if ((tier !== null || gmv !== null) && !asOf) return { ok: false, error: "Choose the day you checked these on Amazon (not in the future)." };

  const before = { tier: current.amazonTier, gmv: current.amazonMonthlyGmvUsd === null ? null : current.amazonMonthlyGmvUsd.toNumber(), asOf: current.amazonGmvAsOf?.getTime() ?? null };
  if (before.tier === tier && before.gmv === gmv && before.asOf === (asOf?.getTime() ?? null)) return { ok: true, message: "No changes to save." };
  await db.$transaction([
    db.influencer.update({ where: { id: current.id }, data: { amazonTier: tier, amazonMonthlyGmvUsd: gmv, amazonGmvAsOf: asOf } }),
    db.activity.create({
      data: {
        userId: user.id,
        influencerId: current.id,
        kind: "influencer_updated",
        body: tier === null && gmv === null ? "Cleared the Amazon tier and monthly sales." : `Amazon details: ${[tier ? `${tier} tier` : "no tier", gmv !== null ? `$${gmv.toLocaleString("en-US")} a month` : "monthly sales not known"].join(", ")}, as of ${formatPlainDay(asOf!)}.`,
      },
    }),
  ]);
  revalidatePath(`/influencers/${current.id}`);
  revalidatePath("/influencers/ranking");
  return { ok: true, message: "Saved." };
}
