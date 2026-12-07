"use server";

import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { campaignWithLinkedAdGroup, importAttribution, importAttributionProducts, importBusinessReport, countedAtOtherLevel, monthFromField, nestedCounted, reattachName, removeAttributionImport, type AttributionImportResult, type AttributionProductsImportResult, type BusinessImportResult } from "@/lib/amazon-import";
import { adGroupKey, MAX_REPORT_ROWS, parseAttributionUrl, parseDay, type Grid } from "@/lib/amazon-reports";
import type { CreatorChoice } from "@/lib/attribution-match";
import { allowed, brandsIn, withinBrand } from "@/lib/brand-scope";
import { removeConnectionsImport } from "@/lib/creator-connections-import";
import { brandName, isBrandId, type BrandId } from "@/lib/brands";
import { db, isUniqueViolation } from "@/lib/db";
import { unmatchedFromUploads } from "@/lib/report-status";
import { requireUser } from "@/lib/session";

/**
 * Holds one brand's Attribution names until the transaction ends, so two people saving or linking the same
 * name at once cannot both pass the "already used" check (a name-only link has no tag to make it unique).
 */
async function lockBrandNames(tx: Prisma.TransactionClient, brandId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attribution-names:${brandId}`}))`;
}

/** A check inside a transaction that failed with a message for the person. */
class Refused extends Error {}

/** The brand a person may import for: their own, or the one they choose when they have more than one. */
function importBrand(user: { brandId: string | null }, chosen: unknown): BrandId | null {
  if (user.brandId) return isBrandId(user.brandId) ? user.brandId : null;
  const value = String(chosen ?? "");
  return isBrandId(value) ? value : null;
}

/** The browser sends the file as rows of text; anything else is refused before it reaches the readers, and cut to the readers' row limit plus the header. */
function gridFrom(value: unknown): Grid | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.slice(0, MAX_REPORT_ROWS + 1).map((row) => (Array.isArray(row) ? row.slice(0, 80).map((cell) => String(cell ?? "").slice(0, 500)) : []));
}

/** Shown when a tag belongs to a creator the person may not see, or two people saved it at once. */
const TAG_IN_USE = "This tag is already in use. Each creator needs their own ad group in Amazon Attribution.";

/**
 * Saves the Amazon Attribution tag for a creator in a campaign. The tag is
 * checked (amazon.com, carries maas=..., not a search page), and the ad group
 * name is what Amazon's report will call it, so report rows find the creator.
 */
export async function saveAttributionLink(campaignCreatorId: string, rawUrl: string, rawAdGroup: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await requireUser();
  const creator = await db.campaignCreator.findFirst({ where: { id: String(campaignCreatorId ?? ""), ...allowed(user).creators }, select: { id: true, influencerId: true, campaign: { select: { name: true, brandId: true } } } });
  if (!creator) return { ok: false, error: "This creator is not in a campaign you can change." };
  const parsed = parseAttributionUrl(String(rawUrl ?? ""));
  if (!parsed.ok) return parsed;
  const adGroupName = String(rawAdGroup ?? "").trim().slice(0, 200);
  if (!adGroupName) return { ok: false, error: "Type the campaign or ad group name exactly as it is in Amazon Attribution." };

  // A tag belongs to the creator it was first saved for, removed or not: it carries that creator's sales
  // history, so it is never moved. Only the same creator may save it again.
  const taken = await db.attributionLink.findUnique({
    where: { maas: parsed.link.maas },
    select: { id: true, campaignCreatorId: true, archived: true, adGroupName: true, campaignCreator: { select: { campaign: { select: { brandId: true } }, influencer: { select: { name: true } } } } },
  });
  if (taken && taken.campaignCreatorId !== creator.id) {
    // The other creator's name is shown only inside the person's own brand.
    const visible = !taken.archived && allowed(user).includes(taken.campaignCreator.campaign.brandId);
    return { ok: false, error: visible ? `This tag is already saved for ${taken.campaignCreator.influencer.name}. Each creator needs their own ad group in Amazon Attribution.` : TAG_IN_USE };
  }
  const brandId = creator.campaign.brandId;
  try {
    await db.$transaction(async (tx) => {
      // Report rows find links by ad group name, so two links of one brand may not share one: not a live one, and not a
      // removed one either, since a removed link keeps the figures uploaded under its name. Checked under the brand's lock.
      await lockBrandNames(tx, brandId);
      const sameName = await tx.attributionLink.findMany({ where: { id: taken ? { not: taken.id } : undefined, campaignCreator: { campaign: { brandId } } }, select: { adGroupName: true, archived: true } });
      const clash = sameName.find((link) => adGroupKey(link.adGroupName) === adGroupKey(adGroupName));
      if (clash) {
        throw new Refused(
          clash.archived
            ? "A removed tracking link already uses this ad group name and keeps the sales uploaded under it. Give this creator their own ad group in Amazon Attribution."
            : "Another tracking link already uses this ad group name. Give each creator their own ad group in Amazon Attribution.",
        );
      }
      const nameKey = adGroupKey(adGroupName);
      let linkId = taken?.id ?? null;
      if (taken) await tx.attributionLink.update({ where: { id: taken.id }, data: { url: parsed.link.url, asin: parsed.link.asin, adGroupName, archived: false } });
      else linkId = (await tx.attributionLink.create({ data: { campaignCreatorId: creator.id, url: parsed.link.url, maas: parsed.link.maas, asin: parsed.link.asin, adGroupName, addedById: user.id } })).id;
      // A new link, or a saved one given a new name: figures already uploaded under the name (it matched no link
      // then) are attached now, with no new upload, and a "not a creator" mark on it comes off, so they never
      // count both for the creator and under Other.
      if (!taken || adGroupKey(taken.adGroupName) !== nameKey) {
        await reattachName(tx, { brandId, linkId: linkId!, nameKey });
        await tx.attributionNotCreator.updateMany({ where: { brandId, nameKey, removedAt: null }, data: { removedAt: new Date() } });
      }
      await tx.activity.create({
        data: {
          userId: user.id,
          campaignCreatorId: creator.id,
          influencerId: creator.influencerId,
          kind: "note",
          body: `Saved an Amazon tracking link for "${creator.campaign.name}" (ad group "${adGroupName}", ${parsed.link.asin ? `product ${parsed.link.asin}` : parsed.link.store ? "the Store page" : "an Amazon page"}).`,
        },
      });
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.message };
    // Two saves of the same new tag at once: the second loses to the unique tag.
    if (isUniqueViolation(error)) return { ok: false, error: TAG_IN_USE };
    throw error;
  }
  revalidatePath(`/influencers/${creator.influencerId}`);
  revalidatePath("/reports/amazon");
  return { ok: true };
}

/** Takes a tracking link off a creator. Its numbers stay in the reports; nothing is deleted. */
export async function archiveAttributionLink(linkId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await requireUser();
  const link = await db.attributionLink.findFirst({ where: { id: String(linkId ?? ""), archived: false, campaignCreator: allowed(user).creators }, select: { id: true, adGroupName: true, campaignCreatorId: true, campaignCreator: { select: { influencerId: true } } } });
  if (!link) return { ok: false, error: "That link is not available." };
  await db.$transaction([
    db.attributionLink.update({ where: { id: link.id }, data: { archived: true } }),
    db.activity.create({ data: { userId: user.id, campaignCreatorId: link.campaignCreatorId, influencerId: link.campaignCreator.influencerId, kind: "note", body: `Removed the Amazon tracking link "${link.adGroupName}" (its numbers are kept).` } }),
  ]);
  revalidatePath(`/influencers/${link.campaignCreator.influencerId}`);
  return { ok: true };
}

/** Uploads an Amazon Attribution report (the browser has turned the CSV or Excel file into rows). */
export async function uploadAttributionReport(input: { brandId?: string; rows: unknown; fileName: string; from?: string; to?: string; parent?: string }): Promise<AttributionImportResult> {
  const user = await requireUser();
  const brandId = importBrand(user, input?.brandId);
  if (!brandId) return { ok: false, error: "Choose the brand this report is for." };
  const grid = gridFrom(input?.rows);
  if (!grid) return { ok: false, error: "The file is empty or could not be read." };
  // The campaign an Ad groups file came from must be one of this brand's names (from its uploads or links).
  const parent = nameFrom(input?.parent);
  if (parent) {
    const links = await db.attributionLink.findMany({ where: { campaignCreator: { campaign: { brandId } } }, select: { adGroupName: true } });
    if (!links.some((link) => adGroupKey(link.adGroupName) === adGroupKey(parent)) && !(await knownBrandName(brandId, adGroupKey(parent)))) {
      return { ok: false, error: "That campaign is not in this brand's Attribution uploads or links." };
    }
  }
  try {
    const result = await importAttribution({ brandId, grid, fileName: String(input?.fileName ?? "Attribution report"), userId: user.id, from: parseDay(input?.from), to: parseDay(input?.to), parent: parent || null });
    if (result.ok) {
      revalidatePath("/reports/amazon");
      revalidatePath("/reports/performance");
    }
    return result;
  } catch (error) {
    console.error("Attribution import failed", error);
    return { ok: false, error: `The report could not be saved for ${brandName(brandId)}. Nothing was changed; try again.` };
  }
}

/** Uploads one month of the Seller Central Business Report. */
export async function uploadBusinessReport(input: { brandId?: string; rows: unknown; fileName: string; month: string }): Promise<BusinessImportResult> {
  const user = await requireUser();
  const brandId = importBrand(user, input?.brandId);
  if (!brandId) return { ok: false, error: "Choose the brand this report is for." };
  const month = monthFromField(String(input?.month ?? ""));
  if (!month) return { ok: false, error: "Choose the month the report covers (it cannot be in the future)." };
  const grid = gridFrom(input?.rows);
  if (!grid) return { ok: false, error: "The file is empty or could not be read." };
  try {
    const result = await importBusinessReport({ brandId, grid, month, fileName: String(input?.fileName ?? "Business Report"), userId: user.id });
    if (result.ok) revalidatePath("/reports/amazon");
    return result;
  } catch (error) {
    console.error("Business Report import failed", error);
    return { ok: false, error: `The report could not be saved for ${brandName(brandId)}. Nothing was changed; try again.` };
  }
}

// --- Names in the Attribution files: link to a creator, or mark as not a creator -------------------

/** The brand a person may act on for Attribution names: their own, or the one they chose; null outside what they may change. */
function namesBrand(user: { id: string; brandId: string | null; viewBrand: string | null }, chosen: unknown): BrandId | null {
  const brandId = importBrand(user, chosen);
  return brandId && withinBrand(allowed(user), brandId) ? brandId : null;
}

/** A name as typed or sent: trimmed, at most 200 characters (the longest an Attribution name is kept). */
const nameFrom = (value: unknown) => String(value ?? "").trim().slice(0, 200);

/**
 * Whether a name came from this brand's own Attribution uploads (kept rows, or the latest upload's
 * not-matched list), so a forged call cannot invent names or reach another brand's.
 */
async function knownBrandName(brandId: string, nameKey: string): Promise<boolean> {
  if (!nameKey) return false;
  const kept = await db.attributionNameStat.findFirst({ where: { brandId, nameKey }, select: { id: true } });
  return Boolean(kept) || (await unmatchedFromUploads(brandId)).some((row) => adGroupKey(row.adGroup) === nameKey);
}

/** Creators in one brand (inside what the person may change) whose name or handle contains the search, for "Link to a creator". */
export async function searchAttributionCreators(input: { brandId?: string; query?: string }): Promise<{ ok: true; creators: CreatorChoice[] } | { ok: false; error: string }> {
  const user = await requireUser();
  const brandId = namesBrand(user, input?.brandId);
  if (!brandId) return { ok: false, error: "Choose the brand first." };
  const scope = withinBrand(allowed(user), brandId)!;
  const query = String(input?.query ?? "").trim().replace(/^@/, "").slice(0, 80);
  if (query.length < 2) return { ok: false, error: "Type at least two letters of the creator's name or handle." };
  const rows = await db.campaignCreator.findMany({
    where: { ...scope.creators, influencer: { archived: false, OR: [{ name: { contains: query, mode: "insensitive" } }, { profiles: { some: { handle: { contains: query, mode: "insensitive" } } } }] } },
    orderBy: [{ influencer: { name: "asc" } }, { createdAt: "desc" }],
    take: 20,
    select: { id: true, influencerId: true, campaign: { select: { name: true } }, influencer: { select: { name: true, profiles: { select: { handle: true }, orderBy: { platform: "asc" }, take: 1 } } } },
  });
  return { ok: true, creators: rows.map((row) => ({ campaignCreatorId: row.id, influencerId: row.influencerId, name: row.influencer.name, handle: row.influencer.profiles[0]?.handle ?? null, campaign: row.campaign.name })) };
}

/**
 * Links an Attribution name (a campaign or ad group from the uploads) to a creator in a campaign, with no
 * tag link: saved as a link that holds only the name. The figures already uploaded for that name are
 * attached at once, so nothing needs uploading again. Only a person does this, after choosing the creator.
 */
export async function linkAttributionName(input: {
  brandId?: string;
  campaignCreatorId?: string;
  name?: string;
  /** The person read that the creator already has figures for these days from another level, and links anyway. */
  countBoth?: boolean;
}): Promise<{ ok: true; attached: number; purchases: number; productSales: number } | { ok: false; error: string; alreadyCounted?: string }> {
  const user = await requireUser();
  const brandId = namesBrand(user, input?.brandId);
  if (!brandId) return { ok: false, error: "Choose the brand first." };
  const scope = withinBrand(allowed(user), brandId)!;
  const creator = await db.campaignCreator.findFirst({ where: { id: String(input?.campaignCreatorId ?? ""), ...scope.creators }, select: { id: true, influencerId: true, influencer: { select: { name: true } }, campaign: { select: { name: true } } } });
  if (!creator) return { ok: false, error: "This creator is not in a campaign you can change." };
  const name = nameFrom(input?.name);
  const nameKey = adGroupKey(name);
  if (!(await knownBrandName(brandId, nameKey))) return { ok: false, error: "This name is not in this brand's Attribution uploads." };
  try {
    const attached = await db.$transaction(async (tx) => {
      // Under the brand's lock, so two people linking the same name at once cannot both pass.
      await lockBrandNames(tx, brandId);
      const sameName = await tx.attributionLink.findMany({ where: { campaignCreator: { campaign: { brandId } } }, select: { adGroupName: true, archived: true, campaignCreatorId: true } });
      const taken = sameName.find((link) => adGroupKey(link.adGroupName) === nameKey);
      if (taken) throw new Refused(taken.campaignCreatorId === creator.id && !taken.archived ? "This name is already linked to this creator." : "Another tracking link already uses this name. Each name can belong to one creator.");
      if (input?.countBoth !== true) {
        const other = await countedAtOtherLevel(tx, brandId, creator.influencerId, nameKey);
        if (other) throw new AlreadyCounted(other, creator.influencer.name);
        // One campaign and its own ad groups (by the campaign picked for each Ad groups upload) would both count.
        const nested = await nestedCounted(tx, brandId, nameKey);
        if (nested) throw new AlreadyCounted(name, creator.influencer.name, `${nested} Linking "${name}" too counts the same sales twice. Choose Link anyway only if they are separate.`);
      }
      const link = await tx.attributionLink.create({ data: { campaignCreatorId: creator.id, url: null, maas: null, asin: null, adGroupName: name, addedById: user.id } });
      const result = await reattachName(tx, { brandId, linkId: link.id, nameKey });
      // A name linked to a creator is a creator's, whatever it was marked before.
      await tx.attributionNotCreator.updateMany({ where: { brandId, nameKey, removedAt: null }, data: { removedAt: new Date() } });
      await tx.activity.create({
        data: {
          userId: user.id,
          campaignCreatorId: creator.id,
          influencerId: creator.influencerId,
          kind: "note",
          body: `Linked the Amazon Attribution name "${name}" to ${creator.influencer.name} for "${creator.campaign.name}" (no tracking link to copy)${result.rows ? `: ${result.purchases} ${result.purchases === 1 ? "order" : "orders"}, $${result.productSales.toFixed(2)} already uploaded` : ""}.`,
        },
      });
      return result;
    });
    revalidatePath("/reports/amazon");
    revalidatePath("/reports/performance");
    revalidatePath(`/influencers/${creator.influencerId}`);
    return { ok: true, attached: attached.rows, purchases: attached.purchases, productSales: attached.productSales };
  } catch (error) {
    if (error instanceof AlreadyCounted) {
      return {
        ok: false,
        alreadyCounted: error.linkName,
        error: error.text ?? `${error.creatorName} already has Amazon figures for the same days under "${error.linkName}". If one of the two is an ad group inside the other (a campaign), linking counts the same sales twice. Choose Link anyway only if they are separate.`,
      };
    }
    if (error instanceof Refused) return { ok: false, error: error.message };
    if (isUniqueViolation(error)) return { ok: false, error: "Another tracking link already uses this name. Each name can belong to one creator." };
    throw error;
  }
}

/** The creator already has figures for these days from another level (see countedAtOtherLevel). */
class AlreadyCounted extends Error {
  constructor(
    readonly linkName: string,
    readonly creatorName: string,
    readonly text: string | null = null,
  ) {
    super("already counted");
  }
}

/**
 * Marks an Attribution name as not a creator (an ad, a discount, another tool's campaign): it stops showing
 * as not matched, and its figures are added up apart, never as creator sales. `marked: false` takes the mark off.
 */
export async function markNotCreator(input: { brandId?: string; name?: string; marked?: boolean }): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await requireUser();
  const brandId = namesBrand(user, input?.brandId);
  if (!brandId) return { ok: false, error: "Choose the brand first." };
  const name = nameFrom(input?.name);
  const nameKey = adGroupKey(name);
  const marked = input?.marked !== false;
  if (!marked) {
    const result = await db.attributionNotCreator.updateMany({ where: { brandId, nameKey, removedAt: null }, data: { removedAt: new Date() } });
    if (result.count === 0) return { ok: false, error: "This name is not marked." };
    revalidatePath("/reports/amazon");
    return { ok: true };
  }
  if (!(await knownBrandName(brandId, nameKey))) return { ok: false, error: "This name is not in this brand's Attribution uploads." };
  const links = await db.attributionLink.findMany({ where: { campaignCreator: { campaign: { brandId } } }, select: { adGroupName: true } });
  if (links.some((link) => adGroupKey(link.adGroupName) === nameKey)) return { ok: false, error: "This name is linked to a creator, so it cannot be marked as not a creator." };
  // A campaign whose own ad groups count for creators: marking it would add the same sales to Other too.
  const nested = await campaignWithLinkedAdGroup(db, brandId, nameKey);
  if (nested) return { ok: false, error: `${nested} Marking this campaign Not a creator would count those sales twice (for the creator and under Other). Take that link off first, or leave this name as it is.` };
  await db.$transaction([
    db.attributionNotCreator.upsert({
      where: { brandId_nameKey: { brandId, nameKey } },
      create: { brandId, name, nameKey, markedById: user.id },
      update: { name, markedById: user.id, removedAt: null },
    }),
    db.activity.create({ data: { userId: user.id, kind: "note", body: `Marked the Amazon Attribution name "${name}" as not a creator for ${brandName(brandId)}.` } }),
  ]);
  revalidatePath("/reports/amazon");
  return { ok: true };
}

/**
 * Uploads one campaign's Products file (the browser has turned it into rows). The person picks which
 * campaign or creator link it belongs to and the dates they chose in Amazon; both must be this brand's.
 */
export async function uploadAttributionProducts(input: { brandId?: string; rows: unknown; fileName: string; name?: string; from?: string; to?: string }): Promise<AttributionProductsImportResult> {
  const user = await requireUser();
  const brandId = namesBrand(user, input?.brandId);
  if (!brandId) return { ok: false, error: "Choose the brand this file is for." };
  const scope = withinBrand(allowed(user), brandId)!;
  const name = nameFrom(input?.name);
  const nameKey = adGroupKey(name);
  if (!nameKey) return { ok: false, error: "Choose which campaign this file belongs to." };
  const from = parseDay(input?.from);
  const to = parseDay(input?.to);
  if (!from || !to) return { ok: false, error: "Choose the dates you picked in Amazon: the file has no dates in it." };
  // The name must be one of this brand's: a saved link (inside the person's scope) or a name from its uploads.
  const links = await db.attributionLink.findMany({ where: { archived: false, campaignCreator: scope.creators }, select: { adGroupName: true } });
  if (!links.some((link) => adGroupKey(link.adGroupName) === nameKey) && !(await knownBrandName(brandId, nameKey))) {
    return { ok: false, error: "This campaign is not in this brand's Attribution uploads or links." };
  }
  const grid = gridFrom(input?.rows);
  if (!grid) return { ok: false, error: "The file is empty or could not be read." };
  try {
    const result = await importAttributionProducts({ brandId, grid, fileName: String(input?.fileName ?? "Products file"), userId: user.id, name, from, to });
    if (result.ok) revalidatePath("/reports/amazon");
    return result;
  } catch (error) {
    console.error("Attribution products import failed", error);
    return { ok: false, error: `The file could not be saved for ${brandName(brandId)}. Nothing was changed; try again.` };
  }
}

/**
 * Takes one Attribution upload (or Products file, or Creator Connections file) back out, from the Recent imports list: for a file uploaded with
 * the wrong dates or under the wrong choice. Only an upload of a brand the person may change.
 */
export async function removeAttributionUpload(importId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await requireUser();
  const id = String(importId ?? "");
  const upload = await db.reportImport.findFirst({ where: { id, kind: { in: ["attribution", "attribution_products", "connections", "connections_content"] }, brandId: { in: brandsIn(allowed(user)).map((brand) => brand.id) } }, select: { brandId: true, kind: true } });
  const brandId = upload && isBrandId(upload.brandId) && withinBrand(allowed(user), upload.brandId) ? upload.brandId : null;
  if (!upload || !brandId) return { ok: false, error: "That upload is not available." };
  // A Creator Connections upload takes out only its own rows; the months it touched are added up again.
  const removed = upload.kind.startsWith("connections") ? await removeConnectionsImport({ importId: id, brandId, userId: user.id }) : await removeAttributionImport({ importId: id, brandId, userId: user.id });
  if (!removed) {
    // The upload exists (found above), so a Creator Connections upload was held back: another brand's rows still point at it.
    return { ok: false, error: upload.kind.startsWith("connections") ? "This upload still holds rows of another brand (My Whimsical Corner's, from before the brand move), so it was not taken out. Ask Claude to finish the brand move first." : "That upload is not available." };
  }
  revalidatePath("/reports/amazon");
  revalidatePath("/reports/performance");
  return { ok: true };
}
