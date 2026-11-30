import type { Prisma } from "@prisma/client";
import { connectionsTotals, type ConnectionsTotals } from "@/lib/creator-connections";
import { db } from "@/lib/db";

/**
 * Database reads for the Creator Connections figures typed in from Seller
 * Central (see creator-connections.ts). Kept apart from the pure helpers so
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
  updatedAt: true,
  influencer: { select: { name: true } },
  enteredBy: { select: { name: true } },
} as const satisfies Prisma.CreatorConnectionsMonthSelect;

type RawRow = Prisma.CreatorConnectionsMonthGetPayload<{ select: typeof CONNECTIONS_ROW_SELECT }>;
export type ConnectionsRow = Omit<RawRow, "salesUsd" | "commissionUsd"> & { salesUsd: number | null; commissionUsd: number | null };

export function plainRow(row: RawRow): ConnectionsRow {
  return { ...row, salesUsd: num(row.salesUsd), commissionUsd: num(row.commissionUsd) };
}

/** The latest months typed in for these brands, newest first, for the Amazon sales page. */
export async function recentConnectionsRows(brandIds: string[], take = 40): Promise<ConnectionsRow[]> {
  if (brandIds.length === 0) return [];
  const rows = await db.creatorConnectionsMonth.findMany({ where: { brandId: { in: brandIds } }, orderBy: [{ month: "desc" }, { amazonCreatorName: "asc" }], take, select: CONNECTIONS_ROW_SELECT });
  return rows.map(plainRow);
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
