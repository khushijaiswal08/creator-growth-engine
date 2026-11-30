import { type BrandScope, brandsIn, withinBrand } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import { DAY_MS, dayValueInZone } from "@/lib/format";

/**
 * What the report pages are built from, brand by brand: which Amazon files
 * have been uploaded, how many gifted creators have a tracking tag, the ad
 * groups the latest Attribution file could not match, and the creators who
 * posted but still have no tag. Each brand is read on its own and never added
 * to the other: they are separate seller accounts.
 */

/** How many "make a tag" names a brand's strip lists. */
export const MAKE_A_TAG_SHOWN = 10;

export type BrandDataStatus = {
  brandId: string;
  brandName: string;
  /** The latest Attribution upload, or null when none was ever uploaded. Dates are plain calendar days. */
  attribution: { periodStart: Date; periodEnd: Date; uploadedAt: Date } | null;
  /** The latest Business Report upload: the month it holds (its first day), or null. */
  business: { month: Date; uploadedAt: Date } | null;
  /** Creators (people) who had a gift delivered in this brand. */
  deliveredCreators: number;
  /** Of those, how many have a live tracking tag in this brand. */
  taggedDelivered: number;
  /** Ad group names in the latest Attribution upload that matched no creator's tag. */
  unmatchedAdGroups: string[];
  /** Creators with at least one post in this brand and no live tag, first names alphabetically. */
  needsTag: { id: string; name: string }[];
  needsTagCount: number;
};

/**
 * The ad group names stored on an Attribution import (ReportImport.unmatched),
 * de-duplicated, in the stored order. The import writes a list of
 * { adGroup, campaign, clicks, purchases }; anything else is ignored.
 */
export function unmatchedAdGroupNames(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  const names: string[] = [];
  for (const entry of stored) {
    const name = typeof entry === "string" ? entry : entry && typeof entry === "object" && "adGroup" in entry ? (entry as { adGroup: unknown }).adGroup : null;
    if (typeof name === "string" && name.trim() && !names.includes(name.trim())) names.push(name.trim());
  }
  return names;
}

/** Whether an Amazon Attribution file was ever uploaded for this brand. */
export function hasAttribution(status: Pick<BrandDataStatus, "attribution"> | undefined): boolean {
  return Boolean(status?.attribution);
}

/**
 * Whether a brand's link sales can be shown for a period:
 *   no_file        no Attribution file was ever uploaded for the brand
 *   not_covered    files exist, but none reaches this period: the sales are unknown, not zero
 *   partly_covered the files cover some of the period's days (the figure is a floor)
 *   covered        every day of the period is covered
 */
export type LinkSalesState = "no_file" | "not_covered" | "partly_covered" | "covered";

export function linkSalesState(uploaded: boolean, coverage: { covered: number; days: number } | null): LinkSalesState {
  if (!uploaded) return "no_file";
  if (!coverage || coverage.covered <= 0) return "not_covered";
  return coverage.covered < coverage.days ? "partly_covered" : "covered";
}

/** Whether link sales may be shown as a figure (a dash and a sentence otherwise). */
export const linkSalesKnown = (state: LinkSalesState) => state === "covered" || state === "partly_covered";

/** The sentence shown instead of a link sales figure, or null when the figure can be shown. */
export function linkSalesGap(state: LinkSalesState): string | null {
  if (state === "no_file") return "No Attribution report uploaded yet";
  if (state === "not_covered") return "No Attribution report covers this period yet";
  return null;
}

/** A short note when the uploaded files cover only part of the period, else null. */
export function partialCoverageNote(coverage: { covered: number; days: number } | null): string | null {
  if (!coverage || coverage.covered <= 0 || coverage.covered >= coverage.days) return null;
  return `The uploaded Attribution reports cover ${coverage.covered} of the ${coverage.days} days`;
}

/**
 * One brand's three Amazon cells in a CSV row (orders, units, sales): the figures when a file reaches the period,
 * else the reason in words, never 0 for an unknown. A partly covered period keeps its figures (the page notes it).
 */
export function amazonCsvCells(state: LinkSalesState, totals: { purchases: number; unitsSold: number; productSales: number }): (string | number)[] {
  if (state === "no_file") return ["no Attribution report uploaded", "", ""];
  if (state === "not_covered") return ["no Attribution report covers this period", "", ""];
  return [totals.purchases, totals.unitsSold, totals.productSales.toFixed(2)];
}

/** "5 of 12", or null when no gift was delivered yet (nothing to cover). */
export function tagCoverage(status: Pick<BrandDataStatus, "deliveredCreators" | "taggedDelivered">): { tagged: number; of: number; percent: number } | null {
  if (status.deliveredCreators <= 0) return null;
  const tagged = Math.min(status.taggedDelivered, status.deliveredCreators);
  return { tagged, of: status.deliveredCreators, percent: Math.round((tagged / status.deliveredCreators) * 100) };
}

/**
 * How many calendar days of [fromDay, toDay) (plain dates at UTC midnight, the end day left out) the
 * uploaded Attribution files cover between them. Files that overlap count each day once.
 */
export function daysCovered(files: { periodStart: Date; periodEnd: Date }[], fromDay: Date, toDay: Date): { covered: number; days: number } {
  const days = Math.max(0, Math.round((toDay.getTime() - fromDay.getTime()) / DAY_MS));
  let covered = 0;
  for (let index = 0; index < days; index += 1) {
    const day = fromDay.getTime() + index * DAY_MS;
    if (files.some((file) => file.periodStart.getTime() <= day && file.periodEnd.getTime() >= day)) covered += 1;
  }
  return { covered, days };
}

/** The calendar day (a plain date at UTC midnight) an instant falls on, on the team's clock. */
const zoneDay = (instant: Date) => new Date(`${dayValueInZone(instant)}T00:00:00Z`);

/**
 * How much of a period one brand's Attribution uploads cover: { covered: 0 } means no file reaches it, so
 * its link sales are unknown rather than zero. Only this brand's files are read.
 */
export async function attributionCoverage(brandId: string, range: { from: Date; to: Date }): Promise<{ covered: number; days: number }> {
  const fromDay = zoneDay(range.from);
  const toDay = zoneDay(range.to);
  const files = await db.reportImport.findMany({
    where: { brandId, kind: "attribution", periodStart: { lt: toDay }, periodEnd: { gte: fromDay } },
    select: { periodStart: true, periodEnd: true },
  });
  return daysCovered(files, fromDay, toDay);
}

/** One brand's status, inside the given scope. */
async function statusOf(scope: BrandScope, brand: { id: string; name: string }): Promise<BrandDataStatus> {
  const live = { archived: false };
  const deliveredGift = { giftOrders: { some: { deliveredAt: { not: null }, status: { not: "cancelled" as const } } } };
  const liveTag = { attributionLinks: { some: { archived: false } } };
  const withPost = { posts: { some: {} } };
  const noTag = { NOT: { campaigns: { some: { ...scope.creators, ...liveTag } } } };
  const postedNoTag = { ...live, campaigns: { some: { ...scope.creators, ...withPost } }, ...noTag };

  const [attribution, business, deliveredCreators, taggedDelivered, needsTag, needsTagCount] = await Promise.all([
    db.reportImport.findFirst({ where: { brandId: brand.id, kind: "attribution" }, orderBy: { createdAt: "desc" }, select: { periodStart: true, periodEnd: true, createdAt: true, unmatched: true } }),
    db.reportImport.findFirst({ where: { brandId: brand.id, kind: "business" }, orderBy: { createdAt: "desc" }, select: { periodStart: true, createdAt: true } }),
    db.influencer.count({ where: { ...live, campaigns: { some: { ...scope.creators, ...deliveredGift } } } }),
    db.influencer.count({ where: { ...live, AND: [{ campaigns: { some: { ...scope.creators, ...deliveredGift } } }, { campaigns: { some: { ...scope.creators, ...liveTag } } }] } }),
    db.influencer.findMany({ where: postedNoTag, orderBy: { name: "asc" }, take: MAKE_A_TAG_SHOWN, select: { id: true, name: true } }),
    db.influencer.count({ where: postedNoTag }),
  ]);

  return {
    brandId: brand.id,
    brandName: brand.name,
    attribution: attribution ? { periodStart: attribution.periodStart, periodEnd: attribution.periodEnd, uploadedAt: attribution.createdAt } : null,
    business: business ? { month: business.periodStart, uploadedAt: business.createdAt } : null,
    deliveredCreators,
    taggedDelivered,
    unmatchedAdGroups: attribution ? unmatchedAdGroupNames(attribution.unmatched) : [],
    needsTag,
    needsTagCount,
  };
}

/**
 * The status of every brand the person is looking at (viewed(user)), one
 * entry per brand in the portal's order. A brand outside the scope never
 * appears.
 */
export async function reportStatusFor(view: BrandScope): Promise<BrandDataStatus[]> {
  const brands = brandsIn(view);
  return Promise.all(
    brands.map((brand) => {
      const scope = withinBrand(view, brand.id);
      // brandsIn only lists brands inside the scope, so this is always set.
      return scope ? statusOf(scope, brand) : Promise.reject(new Error(`Brand ${brand.id} is outside the scope`));
    }),
  );
}
