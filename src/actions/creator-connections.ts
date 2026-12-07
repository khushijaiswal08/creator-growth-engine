"use server";

import { revalidatePath } from "next/cache";
import { monthFromField } from "@/lib/amazon-import";
import { allowed, withinBrand } from "@/lib/brand-scope";
import { brandName, isBrandId, type BrandId } from "@/lib/brands";
import type { Grid } from "@/lib/amazon-reports";
import { formatPlainDay, formatPlainMonth, nameKey, parseUsdField, parseWholeField, plainDayFromField, type SuggestedMatch, suggestMatches } from "@/lib/creator-connections";
import { MAX_CONNECTIONS_ROWS } from "@/lib/creator-connections-file";
import { campaignCreatorFor, type ConnectionsImportResult, importConnectionsFile } from "@/lib/creator-connections-import";
import { db, isUniqueViolation } from "@/lib/db";
import { requireUser } from "@/lib/session";

type Result = { ok: true; message: string } | { ok: false; error: string };

/** The month typed in already came from an uploaded file. */
class FromFile extends Error {}

/** How many creators of a brand the match looks through. */
const MATCH_POOL = 5000;

/**
 * The brand a person types figures for: their own, or the one they choose
 * when they have more than one. Naming another brand than their own is refused, not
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

  const data = { campaignCreatorId: creator?.id ?? null, influencerId: creator?.influencerId ?? null, clicks, orders, salesUsd, commissionUsd, source: "typed", enteredById: user.id };
  const monthText = formatPlainMonth(month);
  const figures = [
    orders !== null ? `${orders.toLocaleString("en-US")} ${orders === 1 ? "order" : "orders"}` : null,
    salesUsd !== null ? `$${salesUsd.toLocaleString("en-US")} sales` : null,
    clicks !== null ? `${clicks.toLocaleString("en-US")} clicks` : null,
    commissionUsd !== null ? `$${commissionUsd.toLocaleString("en-US")} commission` : null,
  ].filter(Boolean);
  try {
    const replaced = await db.$transaction(async (tx) => {
      // The same month and name, however it was capitalised or spaced ("Test Creator A", "@testcreatora"), is the same row:
      // the uploaded files match names the same way, so a typed month never sits beside a file month for one person.
      const key = nameKey(amazonCreatorName);
      const sameName = (await tx.creatorConnectionsMonth.findMany({ where: { brandId, month }, select: { id: true, amazonCreatorName: true, source: true } })).filter((row) => nameKey(row.amazonCreatorName) === key);
      // A month added up from an uploaded file is changed by uploading again, so it always equals its day rows.
      if (sameName.some((row) => row.source === "file")) throw new FromFile();
      const existing = sameName.find((row) => row.amazonCreatorName.toLowerCase() === amazonCreatorName.toLowerCase()) ?? sameName[0] ?? null;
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
    if (error instanceof FromFile) return { ok: false, error: `${monthText} for ${amazonCreatorName} came from an uploaded Creator Connections file. Upload a newer file to change it, or remove that upload under Recent imports first.` };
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

// --- Uploaded Creator Connections files -------------------------------------------------------------

/**
 * The browser sends the file as rows of text; anything else is refused. It is
 * cut to the header, the reader's row limit and one row more, so the reader
 * still sees a file that is too long and refuses it rather than saving its first part.
 */
function connectionsGrid(value: unknown): Grid | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.slice(0, MAX_CONNECTIONS_ROWS + 2).map((row) => (Array.isArray(row) ? row.slice(0, 20).map((cell) => String(cell ?? "").slice(0, 1100)) : []));
}

/**
 * Uploads a Creator Connections download (the browser has turned the CSV into
 * rows): the performance file or the content file, found from its first row.
 * Only for a brand the person may change.
 */
export async function uploadConnectionsFile(input: { brandId?: string; rows: unknown; fileName: string }): Promise<ConnectionsImportResult> {
  const user = await requireUser();
  const brandId = entryBrand(user, input?.brandId);
  if (!brandId || !withinBrand(allowed(user), brandId)) return { ok: false, error: "Choose the brand this file is for." };
  const fileName = String(input?.fileName ?? "Creator Connections file");
  if (!/\.csv$/i.test(fileName)) return { ok: false, error: "Upload the CSV file. If Seller Central gave you a .zip, unzip it first and upload the result_....csv inside." };
  const grid = connectionsGrid(input?.rows);
  if (!grid) return { ok: false, error: "The file is empty or could not be read." };
  try {
    const result = await importConnectionsFile({ brandId, grid, fileName, userId: user.id });
    if (result.ok) {
      revalidatePath("/reports/amazon");
      revalidatePath("/reports/performance");
    }
    return result;
  } catch (error) {
    console.error("Creator Connections import failed", error);
    return { ok: false, error: `The file could not be saved for ${brandName(brandId)}. Nothing was changed; try again.` };
  }
}

/** Whether a name is in this brand's uploaded Creator Connections rows, so a forged call cannot invent names or reach another brand's. */
async function knownConnectionsName(brandId: string, creatorKey: string): Promise<boolean> {
  if (!creatorKey) return false;
  const [day, content] = await Promise.all([
    db.creatorConnectionsDay.findFirst({ where: { brandId, creatorKey }, select: { id: true } }),
    db.creatorConnectionsContent.findFirst({ where: { brandId, creatorKey }, select: { id: true } }),
  ]);
  return Boolean(day || content);
}

/**
 * Creators of one brand (inside what the person may change) whose name or
 * handle contains the search, for linking an Amazon name that looks nothing
 * like them. Nothing is saved: a person picks one and presses Link.
 */
export async function searchConnectionsCreators(input: { brandId?: string; query?: string }): Promise<{ ok: true; matches: SuggestedMatch[] } | { ok: false; error: string }> {
  const user = await requireUser();
  const brandId = entryBrand(user, input?.brandId);
  const scope = brandId ? withinBrand(allowed(user), brandId) : null;
  if (!brandId || !scope) return { ok: false, error: "Choose the brand first." };
  const query = text(input?.query, 80).replace(/^@/, "");
  if (query.length < 2) return { ok: false, error: "Type at least two letters of the creator's name or handle." };
  const rows = await db.influencer.findMany({
    where: { archived: false, ...scope.influencers, OR: [{ name: { contains: query, mode: "insensitive" } }, { profiles: { some: { handle: { contains: query, mode: "insensitive" } } } }] },
    orderBy: { name: "asc" },
    take: 20,
    select: { id: true, name: true, profiles: { select: { handle: true }, orderBy: { platform: "asc" }, take: 1 } },
  });
  return { ok: true, matches: rows.map((row) => ({ influencerId: row.id, name: row.name, handle: row.profiles[0]?.handle ?? null, reason: "Found by search", score: 0 })) };
}

/**
 * Links an Amazon creator name from the uploaded files to one of the brand's
 * creators, after a person chose them: every month, day and content link of
 * that name in this brand follows. Creators are never merged or created.
 */
export async function linkConnectionsName(input: { brandId?: string; name?: string; influencerId?: string }): Promise<Result> {
  const user = await requireUser();
  const brandId = entryBrand(user, input?.brandId);
  const scope = brandId ? withinBrand(allowed(user), brandId) : null;
  if (!brandId || !scope) return { ok: false, error: "Choose the brand first." };
  const name = text(input?.name, 120);
  const creatorKey = nameKey(name);
  if (!(await knownConnectionsName(brandId, creatorKey))) return { ok: false, error: "This name is not in this brand's Creator Connections uploads." };
  const creator = await db.influencer.findFirst({ where: { id: String(input?.influencerId ?? ""), archived: false, ...scope.influencers }, select: { id: true, name: true } });
  if (!creator) return { ok: false, error: "That creator is not one of this brand's. Refresh the page and choose again." };
  const months = await db.$transaction(async (tx) => {
    await tx.creatorConnectionsName.upsert({
      where: { brandId_creatorKey: { brandId, creatorKey } },
      create: { brandId, creatorKey, amazonCreatorName: name, influencerId: creator.id, notCreator: false, decidedById: user.id },
      update: { amazonCreatorName: name, influencerId: creator.id, notCreator: false, decidedById: user.id },
    });
    // Every month of this name in this brand, typed or from a file, now belongs to the creator.
    const rows = (await tx.creatorConnectionsMonth.findMany({ where: { brandId }, select: { id: true, month: true, amazonCreatorName: true } })).filter((row) => nameKey(row.amazonCreatorName) === creatorKey);
    for (const row of rows) {
      await tx.creatorConnectionsMonth.update({ where: { id: row.id }, data: { influencerId: creator.id, campaignCreatorId: await campaignCreatorFor(tx, brandId, creator.id, row.month) } });
    }
    await tx.activity.create({
      data: { userId: user.id, influencerId: creator.id, campaignCreatorId: await campaignCreatorFor(tx, brandId, creator.id, new Date()), kind: "note", body: `Linked the Amazon Creator Connections name "${name}" to ${creator.name} for ${brandName(brandId)}.` },
    });
    return rows.length;
  });
  revalidatePath("/reports/amazon");
  revalidatePath("/reports/performance");
  revalidatePath(`/influencers/${creator.id}`);
  return { ok: true, message: `Linked "${name}" to ${creator.name}${months ? ` (${months} ${months === 1 ? "month" : "months"} of figures)` : ""}.` };
}

/**
 * Marks an Amazon creator name from the uploaded files as not one of our
 * creators, so it stops asking to be linked (marked: false takes the mark off
 * again, from the "Marked as not ours" list). Its figures stay either way.
 */
export async function markConnectionsNotCreator(input: { brandId?: string; name?: string; marked?: boolean }): Promise<Result> {
  const user = await requireUser();
  const brandId = entryBrand(user, input?.brandId);
  if (!brandId || !withinBrand(allowed(user), brandId)) return { ok: false, error: "Choose the brand first." };
  const name = text(input?.name, 120);
  const creatorKey = nameKey(name);
  if (!(await knownConnectionsName(brandId, creatorKey))) return { ok: false, error: "This name is not in this brand's Creator Connections uploads." };
  const current = await db.creatorConnectionsName.findUnique({ where: { brandId_creatorKey: { brandId, creatorKey } }, select: { influencerId: true, notCreator: true } });
  if (input?.marked === false) {
    if (!current?.notCreator) return { ok: true, message: `"${name}" is not marked as not one of our creators.` };
    await db.$transaction([
      db.creatorConnectionsName.update({ where: { brandId_creatorKey: { brandId, creatorKey } }, data: { notCreator: false, decidedById: user.id } }),
      db.activity.create({ data: { userId: user.id, kind: "note", body: `Took the "not one of our creators" mark off the Amazon Creator Connections name "${name}" for ${brandName(brandId)}.` } }),
    ]);
    revalidatePath("/reports/amazon");
    return { ok: true, message: `"${name}" is back in Names to link.` };
  }
  if (current?.influencerId) return { ok: false, error: "This name is linked to a creator, so it cannot be marked as not one of ours." };
  await db.$transaction([
    db.creatorConnectionsName.upsert({
      where: { brandId_creatorKey: { brandId, creatorKey } },
      create: { brandId, creatorKey, amazonCreatorName: name, influencerId: null, notCreator: true, decidedById: user.id },
      update: { amazonCreatorName: name, influencerId: null, notCreator: true, decidedById: user.id },
    }),
    db.activity.create({ data: { userId: user.id, kind: "note", body: `Marked the Amazon Creator Connections name "${name}" as not one of our creators for ${brandName(brandId)}.` } }),
  ]);
  revalidatePath("/reports/amazon");
  return { ok: true, message: `Marked "${name}" as not one of our creators. Its figures stay; Undo is under Marked as not ours.` };
}
