import type { Prisma } from "@prisma/client";
import { adGroupKey } from "@/lib/amazon-reports";
import { type AttributionTotals, EMPTY_TOTALS, shareInside } from "@/lib/amazon-stats";
import { db } from "@/lib/db";
import { type CreatorChoice, namePrefix, type ProductFileOption, suggestCreators, toolHint } from "@/lib/attribution-match";
import { dayValueInZone } from "@/lib/format";
import { unmatchedFromUploads } from "@/lib/report-status";

/**
 * Names in the Amazon Attribution files that are not (yet) a creator's link:
 * the ones the latest upload could not match, the ones a person marked "not a
 * creator" (ads, discounts, other creator tools), and the figures of the
 * latter, kept apart from creator sales. Everything here is one brand's.
 */

export type UnmatchedName = {
  name: string;
  campaign: string;
  clicks: number;
  purchases: number;
  productSales: number | null;
  hint: string | null;
  suggestions: CreatorChoice[];
};

export type BrandNames = {
  brandId: string;
  /** The latest Attribution upload of any level, or null. */
  latest: { level: string | null; periodStart: Date; periodEnd: Date } | null;
  unmatched: UnmatchedName[];
  /** Names marked "not a creator", newest first. */
  notCreator: { name: string; markedAt: Date }[];
};

/** The name keys a brand's links use (live or removed: a removed link still owns its name's rows). */
async function linkedKeys(brandId: string): Promise<Set<string>> {
  const links = await db.attributionLink.findMany({ where: { campaignCreator: { campaign: { brandId } } }, select: { adGroupName: true } });
  return new Set(links.map((link) => adGroupKey(link.adGroupName)));
}

/**
 * One brand's names from its Attribution uploads (the latest Campaigns file and the ad group files since it, see
 * namesUploads) that match no creator link and are not marked "not a creator", with suggestions from the brand's
 * creators inside `creators` (the viewer's scope).
 */
export async function brandNames(brandId: string, creators: Prisma.CampaignCreatorWhereInput): Promise<BrandNames> {
  const [latest, stored, marks, linked] = await Promise.all([
    db.reportImport.findFirst({ where: { brandId, kind: "attribution" }, orderBy: { createdAt: "desc" }, select: { level: true, periodStart: true, periodEnd: true } }),
    unmatchedFromUploads(brandId),
    db.attributionNotCreator.findMany({ where: { brandId, removedAt: null }, orderBy: { createdAt: "desc" }, select: { name: true, nameKey: true, createdAt: true } }),
    linkedKeys(brandId),
  ]);
  const marked = new Set(marks.map((mark) => mark.nameKey));
  const listed = stored.filter((row) => !marked.has(adGroupKey(row.adGroup)) && !linked.has(adGroupKey(row.adGroup)));

  // Sales come from the rows kept for each name by the upload it is listed from (older uploads kept none: unknown here).
  const importIds = [...new Set(listed.map((row) => row.importId))];
  const kept = importIds.length ? await db.attributionNameStat.findMany({ where: { brandId, importId: { in: importIds } }, select: { nameKey: true, importId: true, productSales: true } }) : [];
  const sales = new Map<string, number>();
  for (const row of kept) {
    const key = `${row.importId}|${row.nameKey}`;
    sales.set(key, Math.round(((sales.get(key) ?? 0) + Number(row.productSales)) * 100) / 100);
  }

  const prefixes = [...new Set(listed.map((row) => namePrefix(row.adGroup)).filter((prefix): prefix is string => Boolean(prefix)))];
  const candidates = prefixes.length
    ? await db.campaignCreator.findMany({
        where: {
          AND: [creators, { campaign: { brandId } }],
          influencer: { archived: false, OR: prefixes.flatMap((prefix) => [{ name: { equals: prefix, mode: "insensitive" as const } }, { name: { startsWith: `${prefix} `, mode: "insensitive" as const } }]) },
        },
        take: 200,
        select: { id: true, influencerId: true, campaign: { select: { name: true } }, influencer: { select: { name: true, profiles: { select: { handle: true }, orderBy: { platform: "asc" }, take: 1 } } } },
      })
    : [];
  const choices: CreatorChoice[] = candidates.map((row) => ({ campaignCreatorId: row.id, influencerId: row.influencerId, name: row.influencer.name, handle: row.influencer.profiles[0]?.handle ?? null, campaign: row.campaign.name }));

  return {
    brandId,
    latest: latest ? { level: latest.level, periodStart: latest.periodStart, periodEnd: latest.periodEnd } : null,
    unmatched: listed.map((row) => ({
      name: row.adGroup,
      campaign: row.campaign,
      clicks: row.clicks,
      purchases: row.purchases,
      productSales: sales.get(`${row.importId}|${adGroupKey(row.adGroup)}`) ?? null,
      hint: toolHint(row.adGroup),
      suggestions: suggestCreators(row.adGroup, choices).slice(0, 3),
    })),
    notCreator: marks.map((mark) => ({ name: mark.name, markedAt: mark.createdAt })),
  };
}

/** The calendar day (a plain date at UTC midnight) an instant falls on, on the team's clock. */
const zoneDay = (instant: Date) => new Date(`${dayValueInZone(instant)}T00:00:00Z`);

export type OtherCampaigns = { totals: AttributionTotals; names: { name: string; totals: AttributionTotals }[] };

/**
 * What the campaigns marked "not a creator" counted in a period (ads, discounts, other creator tools),
 * from campaign-level uploads only, so an ad group is never counted on top of its own campaign.
 * Summary rows are spread over their days, as for creator links. Never part of creator sales.
 */
export async function otherCampaigns(brandId: string, period: { from: Date; to: Date }): Promise<OtherCampaigns> {
  const fromDay = zoneDay(period.from);
  const toDay = zoneDay(period.to);
  const [allMarks, linked] = await Promise.all([db.attributionNotCreator.findMany({ where: { brandId, removedAt: null }, select: { nameKey: true, name: true } }), linkedKeys(brandId)]);
  // A name a link uses is a creator's: its figures count for the creator, never under Other as well.
  const marks = allMarks.filter((mark) => !linked.has(mark.nameKey));
  if (marks.length === 0) return { totals: { ...EMPTY_TOTALS }, names: [] };
  const rows = await db.attributionNameStat.findMany({
    where: { brandId, level: "campaign", nameKey: { in: marks.map((mark) => mark.nameKey) }, periodStart: { lt: toDay }, periodEnd: { gte: fromDay } },
    select: { name: true, nameKey: true, periodStart: true, periodEnd: true, clicks: true, detailPageViews: true, addToCarts: true, purchases: true, unitsSold: true, productSales: true, brandReferralBonus: true },
  });
  const cents = (value: number) => Math.round(value * 100) / 100;
  const add = (sum: AttributionTotals, row: (typeof rows)[number], share: number): AttributionTotals => ({
    clicks: sum.clicks + row.clicks * share,
    detailPageViews: sum.detailPageViews + row.detailPageViews * share,
    addToCarts: sum.addToCarts + row.addToCarts * share,
    purchases: sum.purchases + row.purchases * share,
    unitsSold: sum.unitsSold + row.unitsSold * share,
    productSales: sum.productSales + Number(row.productSales) * share,
    brandReferralBonus: row.brandReferralBonus === null ? sum.brandReferralBonus : (sum.brandReferralBonus ?? 0) + Number(row.brandReferralBonus) * share,
  });
  const round = (sum: AttributionTotals): AttributionTotals => ({
    clicks: Math.round(sum.clicks),
    detailPageViews: Math.round(sum.detailPageViews),
    addToCarts: Math.round(sum.addToCarts),
    purchases: Math.round(sum.purchases),
    unitsSold: Math.round(sum.unitsSold),
    productSales: cents(sum.productSales),
    brandReferralBonus: sum.brandReferralBonus === null ? null : cents(sum.brandReferralBonus),
  });
  let totals = { ...EMPTY_TOTALS };
  const byName = new Map<string, { name: string; totals: AttributionTotals }>();
  const displayName = new Map(marks.map((mark) => [mark.nameKey, mark.name]));
  for (const row of rows) {
    const share = shareInside(row, fromDay, toDay);
    if (share <= 0) continue;
    totals = add(totals, row, share);
    const entry = byName.get(row.nameKey) ?? { name: displayName.get(row.nameKey) ?? row.name, totals: { ...EMPTY_TOTALS } };
    entry.totals = add(entry.totals, row, share);
    byName.set(row.nameKey, entry);
  }
  return {
    totals: round(totals),
    names: [...byName.values()].map((entry) => ({ name: entry.name, totals: round(entry.totals) })).sort((a, b) => b.totals.productSales - a.totals.productSales || b.totals.clicks - a.totals.clicks || a.name.localeCompare(b.name)),
  };
}

/**
 * The names a Products file can belong to, for one brand: every name in the latest campaign-level upload
 * (with its purchases and sales there, to compare with the file's totals) and every live link's name
 * inside `creators` (the person's scope).
 */
export async function productFileOptions(brandId: string, creators: Prisma.CampaignCreatorWhereInput): Promise<ProductFileOption[]> {
  const latest = await db.reportImport.findFirst({ where: { brandId, kind: "attribution", level: "campaign" }, orderBy: { createdAt: "desc" }, select: { id: true, periodStart: true, periodEnd: true } });
  const [links, matched, kept] = await Promise.all([
    db.attributionLink.findMany({ where: { archived: false, campaignCreator: { AND: [creators, { campaign: { brandId } }] } }, select: { id: true, adGroupName: true, campaignCreator: { select: { influencer: { select: { name: true } } } } } }),
    latest ? db.attributionStat.findMany({ where: { importId: latest.id, link: { campaignCreator: { AND: [creators, { campaign: { brandId } }] } } }, select: { linkId: true, purchases: true, productSales: true } }) : [],
    latest ? db.attributionNameStat.findMany({ where: { importId: latest.id, brandId }, select: { name: true, nameKey: true, purchases: true, productSales: true } }) : [],
  ]);
  const day = (date: Date | undefined) => (date ? date.toISOString().slice(0, 10) : null);
  const options = new Map<string, ProductFileOption>();
  const add = (name: string, creator: string | null, purchases: number | null, sales: number | null) => {
    const key = adGroupKey(name);
    const known = options.get(key);
    if (known) {
      known.creator ??= creator;
      if (purchases !== null) {
        known.purchases = (known.purchases ?? 0) + purchases;
        known.productSales = Math.round(((known.productSales ?? 0) + (sales ?? 0)) * 100) / 100;
        // A saved link's name found in the upload takes that upload's dates too.
        known.from ??= day(latest?.periodStart);
        known.to ??= day(latest?.periodEnd);
      }
      return;
    }
    const inUpload = purchases !== null;
    options.set(key, { name, creator, purchases, productSales: sales, from: inUpload ? day(latest?.periodStart) : null, to: inUpload ? day(latest?.periodEnd) : null });
  };
  const linkById = new Map(links.map((link) => [link.id, link]));
  for (const link of links) add(link.adGroupName, link.campaignCreator.influencer.name, null, null);
  for (const row of matched) {
    const link = linkById.get(row.linkId);
    if (link) add(link.adGroupName, link.campaignCreator.influencer.name, row.purchases, Number(row.productSales));
  }
  // A name linked since the upload has its kept rows copied onto the link (counted from `matched` above when the
  // link is in scope); counting them again here would double its orders and sales and lose the totals match.
  const linked = await linkedKeys(brandId);
  for (const row of kept) if (!linked.has(row.nameKey)) add(row.name, null, row.purchases, Number(row.productSales));
  return [...options.values()].sort((a, b) => (b.productSales ?? -1) - (a.productSales ?? -1) || a.name.localeCompare(b.name));
}
