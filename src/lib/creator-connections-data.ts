import type { Prisma } from "@prisma/client";
import { BRANDS } from "@/lib/brands";
import { connectionsTotals, type ConnectionsTotals, type SuggestedMatch, suggestMatches } from "@/lib/creator-connections";
import { type ContentKind, linkHost } from "@/lib/creator-connections-file";
import { decidedNames } from "@/lib/creator-connections-import";
import { db } from "@/lib/db";

/**
 * Database reads for the Creator Connections figures from Seller Central,
 * typed in or uploaded (see creator-connections.ts and
 * creator-connections-file.ts). Kept apart from the pure helpers so
 * the client components that use those never pull in the database client.
 */

const num = (value: { toNumber(): number } | null) => (value === null ? null : value.toNumber());

export const CONNECTIONS_ROW_SELECT = {
  id: true,
  brandId: true,
  month: true,
  amazonCreatorName: true,
  influencerId: true,
  clicks: true,
  orders: true,
  salesUsd: true,
  commissionUsd: true,
  source: true,
  updatedAt: true,
  influencer: { select: { name: true } },
  enteredBy: { select: { name: true } },
} as const satisfies Prisma.CreatorConnectionsMonthSelect;

type RawRow = Prisma.CreatorConnectionsMonthGetPayload<{ select: typeof CONNECTIONS_ROW_SELECT }>;
export type ConnectionsRow = Omit<RawRow, "salesUsd" | "commissionUsd"> & { salesUsd: number | null; commissionUsd: number | null };

export function plainRow(row: RawRow): ConnectionsRow {
  return { ...row, salesUsd: num(row.salesUsd), commissionUsd: num(row.commissionUsd) };
}

/**
 * Which of these (brand, creator) pairs are inside the brand: the creator is in
 * one of its campaigns (the scope rule of brand-scope.ts). Keyed "brandId|influencerId".
 */
async function creatorsInBrand(pairs: { brandId: string; influencerId: string | null }[]): Promise<Set<string>> {
  const wanted = pairs.filter((pair): pair is { brandId: string; influencerId: string } => pair.influencerId !== null);
  if (wanted.length === 0) return new Set();
  const links = await db.campaignCreator.findMany({
    where: { influencerId: { in: [...new Set(wanted.map((pair) => pair.influencerId))] }, campaign: { brandId: { in: [...new Set(wanted.map((pair) => pair.brandId))] } } },
    select: { influencerId: true, campaign: { select: { brandId: true } } },
  });
  return new Set(links.map((link) => `${link.campaign.brandId}|${link.influencerId}`));
}

/**
 * The latest months (typed in or from a file) for these brands, newest first, for the Amazon sales page.
 * 7 Dec 2026: a month linked to a creator who is in none of the month's brand's campaigns shows as not
 * matched, so a brand's page never names another brand's creator.
 */
export async function recentConnectionsRows(brandIds: string[], take = 40): Promise<ConnectionsRow[]> {
  if (brandIds.length === 0) return [];
  const rows = await db.creatorConnectionsMonth.findMany({ where: { brandId: { in: brandIds } }, orderBy: [{ month: "desc" }, { amazonCreatorName: "asc" }], take, select: CONNECTIONS_ROW_SELECT });
  const inside = await creatorsInBrand(rows);
  return rows.map((row) => plainRow(row.influencerId && !inside.has(`${row.brandId}|${row.influencerId}`) ? { ...row, influencerId: null, influencer: null } : row));
}

/**
 * One brand's Creator Connections months among `months`. With a campaign
 * chosen, only rows matched to a creator in that campaign count (an unmatched
 * row belongs to no campaign).
 */
export async function connectionsFor(brandId: string, months: Date[], campaign: Prisma.CampaignWhereInput | null): Promise<ConnectionsTotals> {
  const rows = months.length
    ? await db.creatorConnectionsMonth.findMany({
        where: { brandId, month: { in: months }, ...(campaign ? { campaignCreator: { campaign } } : {}) },
        select: { month: true, clicks: true, orders: true, salesUsd: true, commissionUsd: true },
      })
    : [];
  return connectionsTotals(rows.map((row) => ({ ...row, salesUsd: num(row.salesUsd), commissionUsd: num(row.commissionUsd) })));
}

// --- Uploaded Creator Connections files ----------------------------------------------------------------

/** How many creators of a brand the name suggestions look through. */
const MATCH_POOL = 5000;
/** How many not-linked names the Amazon page lists per brand. */
const NAMES_SHOWN = 30;

export type NameToLink = {
  brandId: string;
  amazonCreatorName: string;
  creatorKey: string;
  orders: number;
  salesUsd: number;
  links: number;
  suggestions: SuggestedMatch[];
};

/**
 * One brand's Amazon creator names from the uploaded files that nobody has
 * linked to a creator (or marked as not ours) yet, most sales first, with the
 * creators whose name or handle looks alike. Only suggestions: a person picks.
 */
export async function namesToLink(brandId: string, influencers: Prisma.InfluencerWhereInput): Promise<{ names: NameToLink[]; total: number }> {
  const [decided, days, content] = await Promise.all([
    decidedNames(db, brandId),
    db.creatorConnectionsDay.groupBy({ by: ["creatorKey", "amazonCreatorName"], where: { brandId }, _sum: { orders: true, salesUsd: true } }),
    db.creatorConnectionsContent.groupBy({ by: ["creatorKey", "amazonCreatorName"], where: { brandId }, _count: { _all: true } }),
  ]);
  const byKey = new Map<string, Omit<NameToLink, "suggestions">>();
  const entryFor = (creatorKey: string, amazonCreatorName: string) => byKey.get(creatorKey) ?? { brandId, amazonCreatorName, creatorKey, orders: 0, salesUsd: 0, links: 0 };
  for (const row of days) {
    if (decided.has(row.creatorKey)) continue;
    const entry = entryFor(row.creatorKey, row.amazonCreatorName);
    entry.orders += row._sum.orders ?? 0;
    entry.salesUsd = Math.round((entry.salesUsd + (row._sum.salesUsd?.toNumber() ?? 0)) * 100) / 100;
    byKey.set(row.creatorKey, entry);
  }
  for (const row of content) {
    if (decided.has(row.creatorKey)) continue;
    const entry = entryFor(row.creatorKey, row.amazonCreatorName);
    entry.links += row._count._all;
    byKey.set(row.creatorKey, entry);
  }
  const all = [...byKey.values()].sort((a, b) => b.salesUsd - a.salesUsd || b.orders - a.orders || b.links - a.links || a.amazonCreatorName.localeCompare(b.amazonCreatorName));
  if (all.length === 0) return { names: [], total: 0 };
  const creators = await db.influencer.findMany({
    where: { archived: false, ...influencers },
    select: { id: true, name: true, profiles: { select: { handle: true }, orderBy: { platform: "asc" } } },
    take: MATCH_POOL,
  });
  const candidates = creators.map((row) => ({ influencerId: row.id, name: row.name, handles: row.profiles.map((profile) => profile.handle) }));
  return { names: all.slice(0, NAMES_SHOWN).map((entry) => ({ ...entry, suggestions: suggestMatches(entry.amazonCreatorName, candidates, 3) })), total: all.length };
}

/** One brand's Amazon names from the uploads marked as not one of our creators, A to Z, so the mark can be taken off. */
export async function markedNotOurs(brandId: string): Promise<string[]> {
  const rows = await db.creatorConnectionsName.findMany({ where: { brandId, notCreator: true }, orderBy: { amazonCreatorName: "asc" }, take: 100, select: { amazonCreatorName: true } });
  return rows.map((row) => row.amazonCreatorName);
}

export type ContentLinkRow = {
  id: string;
  brandId: string;
  campaignName: string;
  amazonCreatorName: string;
  url: string;
  host: string;
  kind: ContentKind;
  firstSeenAt: Date;
  /** The creator the name is linked to, when it is. */
  influencer: { id: string; name: string } | null;
};

type RawContent = { id: string; brandId: string; campaignName: string; amazonCreatorName: string; url: string; kind: string; firstSeenAt: Date };

function contentRow(row: RawContent, influencer: { id: string; name: string } | null): ContentLinkRow {
  const kind = (["amazon_shop", "amazon_video", "instagram", "pinterest"] as const).find((value) => value === row.kind) ?? "other";
  return { id: row.id, brandId: row.brandId, campaignName: row.campaignName, amazonCreatorName: row.amazonCreatorName, url: row.url, firstSeenAt: row.firstSeenAt, kind, host: linkHost(row.url), influencer };
}

/**
 * The latest content links from the uploaded files for these brands, newest first, and how many there are in all.
 * 7 Dec 2026: the creator is named only when they are in one of the link's brand's campaigns.
 */
export async function recentContentLinks(brandIds: string[], take = 30): Promise<{ rows: ContentLinkRow[]; total: number }> {
  if (brandIds.length === 0) return { rows: [], total: 0 };
  const where = { brandId: { in: brandIds } };
  const [rows, total] = await Promise.all([
    db.creatorConnectionsContent.findMany({
      where,
      orderBy: [{ firstSeenAt: "desc" }, { campaignName: "asc" }, { amazonCreatorName: "asc" }],
      take,
      select: { id: true, brandId: true, campaignName: true, amazonCreatorName: true, creatorKey: true, url: true, kind: true, firstSeenAt: true },
    }),
    db.creatorConnectionsContent.count({ where }),
  ]);
  const decided = new Map(await Promise.all([...new Set(rows.map((row) => row.brandId))].map(async (brandId) => [brandId, await decidedNames(db, brandId)] as const)));
  const inside = await creatorsInBrand(rows.map((row) => ({ brandId: row.brandId, influencerId: decided.get(row.brandId)?.get(row.creatorKey) ?? null })));
  const linkedId = (row: { brandId: string; creatorKey: string }) => {
    const id = decided.get(row.brandId)?.get(row.creatorKey) ?? null;
    return id && inside.has(`${row.brandId}|${id}`) ? id : null;
  };
  const ids = [...new Set(rows.map(linkedId).filter((id): id is string => id !== null))];
  const names = new Map((await db.influencer.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((row) => [row.id, row]));
  return {
    rows: rows.map((row) => {
      const id = linkedId(row);
      return contentRow(row, id ? (names.get(id) ?? null) : null);
    }),
    total,
  };
}

/**
 * One creator's content links from the uploaded files, inside the brands the
 * scope covers (brandId null: all), newest first.
 */
export async function contentLinksOf(influencerId: string, brandId: string | null, take = 20): Promise<{ rows: ContentLinkRow[]; total: number }> {
  const brands = brandId ? [brandId] : BRANDS.map((brand) => brand.id as string);
  const keysByBrand = await Promise.all(
    brands.map(async (brand) => {
      const decided = await decidedNames(db, brand);
      return { brandId: brand, keys: [...decided].filter(([, id]) => id === influencerId).map(([key]) => key) };
    }),
  );
  const or = keysByBrand.filter((entry) => entry.keys.length > 0).map((entry) => ({ brandId: entry.brandId, creatorKey: { in: entry.keys } }));
  if (or.length === 0) return { rows: [], total: 0 };
  const [rows, total, influencer] = await Promise.all([
    db.creatorConnectionsContent.findMany({ where: { OR: or }, orderBy: [{ firstSeenAt: "desc" }, { campaignName: "asc" }], take, select: { id: true, brandId: true, campaignName: true, amazonCreatorName: true, url: true, kind: true, firstSeenAt: true } }),
    db.creatorConnectionsContent.count({ where: { OR: or } }),
    db.influencer.findUnique({ where: { id: influencerId }, select: { id: true, name: true } }),
  ]);
  return { rows: rows.map((row) => contentRow(row, influencer)), total };
}

export type ConnectionsCampaignRow = { brandId: string; campaignName: string; firstDay: Date | null; lastDay: Date | null; creators: number; clicks: number; orders: number; salesUsd: number; commissionUsd: number };

/** Every Creator Connections campaign in the uploads, brand by brand, with its totals over all the days uploaded. Best-selling first. */
export async function connectionsCampaigns(brandIds: string[]): Promise<ConnectionsCampaignRow[]> {
  if (brandIds.length === 0) return [];
  const where = { brandId: { in: brandIds } };
  const [sums, creators] = await Promise.all([
    db.creatorConnectionsDay.groupBy({ by: ["brandId", "campaignName"], where, _sum: { clicks: true, orders: true, salesUsd: true, commissionUsd: true }, _min: { day: true }, _max: { day: true } }),
    db.creatorConnectionsDay.groupBy({ by: ["brandId", "campaignName", "creatorKey"], where }),
  ]);
  const people = new Map<string, number>();
  for (const row of creators) people.set(`${row.brandId}|${row.campaignName}`, (people.get(`${row.brandId}|${row.campaignName}`) ?? 0) + 1);
  return sums
    .map((row) => ({
      brandId: row.brandId,
      campaignName: row.campaignName,
      firstDay: row._min.day,
      lastDay: row._max.day,
      creators: people.get(`${row.brandId}|${row.campaignName}`) ?? 0,
      clicks: row._sum.clicks ?? 0,
      orders: row._sum.orders ?? 0,
      salesUsd: num(row._sum.salesUsd) ?? 0,
      commissionUsd: num(row._sum.commissionUsd) ?? 0,
    }))
    .sort((a, b) => b.salesUsd - a.salesUsd || a.campaignName.localeCompare(b.campaignName));
}
