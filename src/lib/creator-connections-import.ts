import { Prisma } from "@prisma/client";
import type { Grid } from "@/lib/amazon-reports";
import { brandName, type BrandId } from "@/lib/brands";
import { nameKey } from "@/lib/creator-connections";
import { type ConnectionsDayRow, monthOf, readConnectionsFile, sumConnectionsMonths } from "@/lib/creator-connections-file";
import { db } from "@/lib/db";
import { DAY_MS, isoDay } from "@/lib/format";

/**
 * Saving the Creator Connections downloads (see creator-connections-file.ts):
 * day rows from the performance file, content links from the content file,
 * and the month rows added up from the day rows. Each upload is one
 * ReportImport, so it can be taken back out from Recent imports. Creators are
 * never created, merged or changed here: a name is linked to a creator only
 * by a person (linkConnectionsName).
 */

/** A big file is saved in one go; give the database time for it. */
const LONG_TRANSACTION = { maxWait: 10_000, timeout: 120_000 };

export type ConnectionsImportResult =
  | {
      ok: true;
      shape: "performance";
      from: string;
      to: string;
      days: number;
      rows: number;
      creators: number;
      clicks: number;
      orders: number;
      salesUsd: number;
      commissionUsd: number;
      merged: number;
      skipped: number;
      /** Rows from earlier uploads for the same days and campaigns, replaced by this file. */
      replaced: number;
      /** Amazon names in this file not linked to one of our creators yet (and not marked as not ours). */
      unlinked: string[];
    }
  | { ok: true; shape: "content"; rows: number; added: number; alreadyHad: number; creators: number; merged: number; skipped: number; unlinked: string[] }
  | { ok: false; error: string };

type Client = Prisma.TransactionClient | typeof db;

/**
 * The Amazon names of one brand a person has decided about, by name key: the
 * creator it is (influencerId) or not one of ours (null). Names on months typed
 * in with a confirmed match count as linked to that creator.
 */
export async function decidedNames(client: Client, brandId: string): Promise<Map<string, string | null>> {
  const [names, months] = await Promise.all([
    client.creatorConnectionsName.findMany({ where: { brandId }, select: { creatorKey: true, influencerId: true, notCreator: true } }),
    client.creatorConnectionsMonth.findMany({ where: { brandId, influencerId: { not: null } }, select: { amazonCreatorName: true, influencerId: true }, orderBy: { month: "desc" } }),
  ]);
  const decided = new Map<string, string | null>();
  for (const month of months) {
    const key = nameKey(month.amazonCreatorName);
    if (key && !decided.has(key)) decided.set(key, month.influencerId);
  }
  // A person's decision on the name itself wins over a match typed on one month.
  for (const name of names) if (name.influencerId || name.notCreator) decided.set(name.creatorKey, name.notCreator ? null : name.influencerId);
  return decided;
}

/** The creator's campaign with the brand that holds a month: the latest one started before the month ended, else their latest. */
export async function campaignCreatorFor(client: Client, brandId: string, influencerId: string, month: Date): Promise<string | null> {
  const monthEnd = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
  const where = { influencerId, campaign: { brandId } };
  const link =
    (await client.campaignCreator.findFirst({ where: { ...where, createdAt: { lt: monthEnd } }, orderBy: { createdAt: "desc" }, select: { id: true } })) ??
    (await client.campaignCreator.findFirst({ where, orderBy: { createdAt: "desc" }, select: { id: true } }));
  return link?.id ?? null;
}

const touchKey = (month: Date, creatorKey: string) => `${month.getTime()}|${creatorKey}`;

/** A month typed in by hand, kept on the file month that stands in for it (typedBefore). */
export type TypedMonth = {
  amazonCreatorName: string;
  clicks: number | null;
  orders: number | null;
  salesUsd: number | null;
  commissionUsd: number | null;
  influencerId: string | null;
  campaignCreatorId: string | null;
  enteredById: string;
};

/** The typed months kept on a file month; anything that is not one is left out. */
export function typedMonthsFrom(value: Prisma.JsonValue | null | undefined): TypedMonth[] {
  if (!Array.isArray(value)) return [];
  const numberOrNull = (entry: unknown) => (typeof entry === "number" && Number.isFinite(entry) ? entry : null);
  const textOrNull = (entry: unknown) => (typeof entry === "string" && entry ? entry : null);
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    const amazonCreatorName = textOrNull(row.amazonCreatorName);
    const enteredById = textOrNull(row.enteredById);
    if (!amazonCreatorName || !enteredById) return [];
    return [{ amazonCreatorName, clicks: numberOrNull(row.clicks), orders: numberOrNull(row.orders), salesUsd: numberOrNull(row.salesUsd), commissionUsd: numberOrNull(row.commissionUsd), influencerId: textOrNull(row.influencerId), campaignCreatorId: textOrNull(row.campaignCreatorId), enteredById }];
  });
}

type MonthRow = {
  id: string;
  month: Date;
  amazonCreatorName: string;
  influencerId: string | null;
  campaignCreatorId: string | null;
  source: string;
  clicks: number | null;
  orders: number | null;
  salesUsd: Prisma.Decimal | null;
  commissionUsd: Prisma.Decimal | null;
  enteredById: string;
  typedBefore: Prisma.JsonValue | null;
};

const asTyped = (row: MonthRow): TypedMonth => ({
  amazonCreatorName: row.amazonCreatorName,
  clicks: row.clicks,
  orders: row.orders,
  salesUsd: row.salesUsd === null ? null : row.salesUsd.toNumber(),
  commissionUsd: row.commissionUsd === null ? null : row.commissionUsd.toNumber(),
  influencerId: row.influencerId,
  campaignCreatorId: row.campaignCreatorId,
  enteredById: row.enteredById,
});

/**
 * Adds the day rows up again for every (month, creator) touched, into the
 * month rows (source "file"). A file month stands in for a typed month of the
 * same name, so nothing counts twice; the typed figures are kept on it
 * (typedBefore) and put back when its upload is taken out. The creator a month
 * was already linked to is kept. A file month with no day rows left goes, and
 * the typed months it stood in for come back.
 */
export async function refreshConnectionsMonths(tx: Prisma.TransactionClient, brandId: string, touched: { month: Date; creatorKey: string }[], userId: string): Promise<number> {
  const wanted = new Map(touched.map((entry) => [touchKey(entry.month, entry.creatorKey), entry]));
  if (wanted.size === 0) return 0;
  const months = [...new Set([...wanted.values()].map((entry) => entry.month.getTime()))].map((time) => new Date(time));
  const keys = [...new Set([...wanted.values()].map((entry) => entry.creatorKey))];
  const dayRows = await tx.creatorConnectionsDay.findMany({
    where: { brandId, creatorKey: { in: keys }, OR: months.map((month) => ({ day: { gte: month, lt: new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)) } })) },
    select: { day: true, creatorKey: true, amazonCreatorName: true, clicks: true, orders: true, salesUsd: true, commissionUsd: true },
  });
  const sums = new Map(
    sumConnectionsMonths(dayRows.map((row) => ({ ...row, salesUsd: row.salesUsd.toNumber(), commissionUsd: row.commissionUsd.toNumber() })))
      .filter((sum) => wanted.has(touchKey(sum.month, sum.creatorKey)))
      .map((sum) => [touchKey(sum.month, sum.creatorKey), sum]),
  );
  const existing: MonthRow[] = await tx.creatorConnectionsMonth.findMany({
    where: { brandId, month: { in: months } },
    select: { id: true, month: true, amazonCreatorName: true, influencerId: true, campaignCreatorId: true, source: true, clicks: true, orders: true, salesUsd: true, commissionUsd: true, enteredById: true, typedBefore: true },
  });
  const byKey = new Map<string, MonthRow[]>();
  for (const row of existing) {
    const key = touchKey(row.month, nameKey(row.amazonCreatorName));
    if (wanted.has(key)) byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  // A name a person linked (or matched on a typed month) carries its creator to new months.
  const linkedTo = await decidedNames(tx, brandId);

  let changed = 0;
  for (const [key, entry] of wanted) {
    const rows = byKey.get(key) ?? [];
    const fileRows = rows.filter((row) => row.source === "file");
    const typedRows = rows.filter((row) => row.source !== "file");
    const sum = sums.get(key);
    if (!sum) {
      // No day rows left: the file month goes, and the typed months it stood in for come back as they were typed.
      for (const row of fileRows) {
        const [first, ...rest] = typedMonthsFrom(row.typedBefore);
        if (!first) {
          await tx.creatorConnectionsMonth.delete({ where: { id: row.id } });
        } else {
          // A creator linked since the month was typed stays linked.
          const link = row.influencerId ? { influencerId: row.influencerId, campaignCreatorId: row.campaignCreatorId } : { influencerId: first.influencerId, campaignCreatorId: first.campaignCreatorId };
          await tx.creatorConnectionsMonth.update({ where: { id: row.id }, data: { ...first, ...link, source: "typed", typedBefore: Prisma.DbNull } });
          for (const typed of rest) await tx.creatorConnectionsMonth.create({ data: { ...typed, brandId, month: entry.month, source: "typed" } });
        }
        changed += 1;
      }
      continue;
    }
    // One file month per name and month; the typed months of the same name are kept on it (typedBefore), not counted beside it.
    const primary = fileRows[0] ?? typedRows.find((row) => row.influencerId) ?? typedRows[0] ?? null;
    const kept = [...fileRows.flatMap((row) => typedMonthsFrom(row.typedBefore)), ...typedRows.map(asTyped)];
    const others = rows.filter((row) => row !== primary).map((row) => row.id);
    if (others.length > 0) await tx.creatorConnectionsMonth.deleteMany({ where: { id: { in: others } } });
    const influencerId = primary?.influencerId ?? rows.find((row) => row.influencerId)?.influencerId ?? linkedTo.get(entry.creatorKey) ?? null;
    const campaignCreatorId = primary?.influencerId ? primary.campaignCreatorId : influencerId ? await campaignCreatorFor(tx, brandId, influencerId, entry.month) : null;
    const data = {
      amazonCreatorName: sum.amazonCreatorName,
      clicks: sum.clicks,
      orders: sum.orders,
      salesUsd: sum.salesUsd,
      commissionUsd: sum.commissionUsd,
      source: "file",
      enteredById: userId,
      influencerId,
      campaignCreatorId,
      typedBefore: kept.length > 0 ? (kept as unknown as Prisma.InputJsonArray) : Prisma.DbNull,
    };
    if (primary) await tx.creatorConnectionsMonth.update({ where: { id: primary.id }, data });
    else await tx.creatorConnectionsMonth.create({ data: { ...data, brandId, month: entry.month } });
    changed += 1;
  }
  return changed;
}

const dollars = (value: number) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const cents = (value: number) => Math.round(value * 100) / 100;

/** How many rows go into one database call. */
const CHUNK = 5000;

/** The ids of the saved content links that are these rows (same campaign, name and link). */
async function contentIdsOf(tx: Prisma.TransactionClient, brandId: string, rows: { campaignName: string; creatorKey: string; url: string }[]): Promise<string[]> {
  const wanted = new Set(rows.map((row) => `${row.campaignName}|${row.creatorKey}|${row.url}`));
  const urls = [...new Set(rows.map((row) => row.url))];
  const ids: string[] = [];
  for (let start = 0; start < urls.length; start += CHUNK) {
    const found = await tx.creatorConnectionsContent.findMany({ where: { brandId, url: { in: urls.slice(start, start + CHUNK) } }, select: { id: true, campaignName: true, creatorKey: true, url: true } });
    for (const row of found) if (wanted.has(`${row.campaignName}|${row.creatorKey}|${row.url}`)) ids.push(row.id);
  }
  return ids;
}

/** Saves one Creator Connections download for one brand; which download it is comes from its first row. */
export async function importConnectionsFile(args: { brandId: BrandId; grid: Grid; fileName: string; userId: string }): Promise<ConnectionsImportResult> {
  const read = readConnectionsFile(args.grid);
  if (!read.ok) return read;
  const fileName = args.fileName.slice(0, 200);
  const decided = await decidedNames(db, args.brandId);
  const unlinkedNames = (rows: { creatorKey: string; amazonCreatorName: string }[]) => [...new Map(rows.filter((row) => !decided.has(row.creatorKey)).map((row) => [row.creatorKey, row.amazonCreatorName])).values()];
  const creators = (rows: { creatorKey: string }[]) => new Set(rows.map((row) => row.creatorKey)).size;

  if (read.shape === "content") {
    const unlinked = unlinkedNames(read.rows);
    const matched = read.rows.filter((row) => decided.get(row.creatorKey)).length;
    const today = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
    let added = 0;
    await db.$transaction(async (tx) => {
      const created = await tx.reportImport.create({
        data: { brandId: args.brandId, kind: "connections_content", fileName, periodStart: today, periodEnd: today, rows: read.rows.length, matched, unmatched: unlinked.length ? (unlinked.slice(0, 200) as unknown as Prisma.InputJsonArray) : Prisma.DbNull, importedById: args.userId },
      });
      // A link already saved for the same campaign and creator stays as it was (with the day it was first seen).
      const result = await tx.creatorConnectionsContent.createMany({
        data: read.rows.map((row) => ({ brandId: args.brandId, campaignName: row.campaignName, amazonCreatorName: row.amazonCreatorName, creatorKey: row.creatorKey, url: row.url, kind: row.kind, importId: created.id })),
        skipDuplicates: true,
      });
      // Every link in this file, new or already saved, is noted as in this upload: taking an older upload out keeps them.
      const ids = await contentIdsOf(tx, args.brandId, read.rows);
      for (let start = 0; start < ids.length; start += CHUNK) {
        await tx.creatorConnectionsContentImport.createMany({ data: ids.slice(start, start + CHUNK).map((contentId) => ({ contentId, importId: created.id })), skipDuplicates: true });
      }
      added = result.count;
      await tx.activity.create({
        data: { userId: args.userId, kind: "csv_import", body: `Imported a Creator Connections content file for ${brandName(args.brandId)}: ${read.rows.length} links from ${creators(read.rows)} creators, ${added} new.` },
      });
    }, LONG_TRANSACTION);
    return { ok: true, shape: "content", rows: read.rows.length, added, alreadyHad: read.rows.length - added, creators: creators(read.rows), merged: read.merged, skipped: read.skipped, unlinked: unlinked.slice(0, 50) };
  }

  // Each brand is its own seller account: a file that is mostly the other brand's products is refused.
  const asins = [...new Set(read.rows.map((row) => row.asin))];
  const products = await db.product.findMany({ where: { asin: { in: asins } }, select: { brandId: true, asin: true } });
  const own = new Set(products.filter((product) => product.brandId === args.brandId).map((product) => product.asin!.toUpperCase()));
  const other = products.filter((product) => product.brandId !== args.brandId && !own.has(product.asin!.toUpperCase()));
  const otherAsins = new Set(other.map((product) => product.asin!.toUpperCase()));
  if (otherAsins.size >= 3 && otherAsins.size > own.size) {
    return { ok: false, error: `Most products in this file belong to ${brandName(other[0].brandId)}, not ${brandName(args.brandId)}. Check the brand and upload it again.` };
  }

  const rows: ConnectionsDayRow[] = read.rows;
  const times = rows.map((row) => row.day.getTime());
  const from = new Date(Math.min(...times));
  const to = new Date(Math.max(...times));
  const unlinked = unlinkedNames(rows);
  const matched = rows.filter((row) => decided.get(row.creatorKey)).length;
  let replaced = 0;
  await db.$transaction(async (tx) => {
    const created = await tx.reportImport.create({
      data: { brandId: args.brandId, kind: "connections", fileName, periodStart: from, periodEnd: to, rows: rows.length, matched, unmatched: unlinked.length ? (unlinked.slice(0, 200) as unknown as Prisma.InputJsonArray) : Prisma.DbNull, importedById: args.userId },
    });
    // The newest file wins for the days and campaigns it has: earlier rows for them go first, so nothing counts twice.
    const touched = new Map(rows.map((row) => [touchKey(monthOf(row.day), row.creatorKey), { month: monthOf(row.day), creatorKey: row.creatorKey }]));
    const daysByCampaign = new Map<string, Set<number>>();
    for (const row of rows) daysByCampaign.set(row.campaignName, (daysByCampaign.get(row.campaignName) ?? new Set()).add(row.day.getTime()));
    for (const [campaignName, days] of daysByCampaign) {
      // The same campaign however it was capitalised in an earlier file.
      const where: Prisma.CreatorConnectionsDayWhereInput = { brandId: args.brandId, campaignName: { equals: campaignName, mode: "insensitive" }, day: { in: [...days].map((time) => new Date(time)) } };
      const before = await tx.creatorConnectionsDay.findMany({ where, select: { day: true, creatorKey: true } });
      for (const row of before) touched.set(touchKey(monthOf(row.day), row.creatorKey), { month: monthOf(row.day), creatorKey: row.creatorKey });
      replaced += (await tx.creatorConnectionsDay.deleteMany({ where })).count;
    }
    for (let start = 0; start < rows.length; start += CHUNK) {
      await tx.creatorConnectionsDay.createMany({
        data: rows.slice(start, start + CHUNK).map((row) => ({ ...row, brandId: args.brandId, importId: created.id })),
      });
    }
    await refreshConnectionsMonths(tx, args.brandId, [...touched.values()], args.userId);
    const totals = { orders: rows.reduce((sum, row) => sum + row.orders, 0), sales: cents(rows.reduce((sum, row) => sum + row.salesUsd, 0)) };
    await tx.activity.create({
      data: {
        userId: args.userId,
        kind: "csv_import",
        body: `Imported a Creator Connections performance file for ${brandName(args.brandId)} (${isoDay(from)} to ${isoDay(to)}): ${rows.length} rows, ${creators(rows)} creators, ${totals.orders} orders, ${dollars(totals.sales)} sales${replaced ? `; ${replaced} earlier rows for the same days replaced` : ""}.`,
      },
    });
  }, LONG_TRANSACTION);
  return {
    ok: true,
    shape: "performance",
    from: isoDay(from),
    to: isoDay(to),
    days: Math.round((to.getTime() - from.getTime()) / DAY_MS) + 1,
    rows: rows.length,
    creators: creators(rows),
    clicks: rows.reduce((sum, row) => sum + row.clicks, 0),
    orders: rows.reduce((sum, row) => sum + row.orders, 0),
    salesUsd: cents(rows.reduce((sum, row) => sum + row.salesUsd, 0)),
    commissionUsd: cents(rows.reduce((sum, row) => sum + row.commissionUsd, 0)),
    merged: read.merged,
    skipped: read.skipped,
    replaced,
    unlinked: unlinked.slice(0, 50),
  };
}

/**
 * Takes one Creator Connections upload back out: only its own rows go (they
 * can be uploaded again from the file), and the months it touched are added up
 * again: a month typed in by hand that a file month stood in for comes back.
 * A content link another upload still has stays. Creators are never touched.
 */
export async function removeConnectionsImport(args: { importId: string; brandId: BrandId; userId: string }): Promise<boolean> {
  const found = await db.reportImport.findFirst({ where: { id: args.importId, brandId: args.brandId, kind: { in: ["connections", "connections_content"] } }, select: { id: true, kind: true, fileName: true, periodStart: true, periodEnd: true } });
  if (!found) return false;
  await db.$transaction(async (tx) => {
    if (found.kind === "connections") {
      const rows = await tx.creatorConnectionsDay.findMany({ where: { importId: found.id }, select: { day: true, creatorKey: true } });
      const touched = new Map(rows.map((row) => [touchKey(monthOf(row.day), row.creatorKey), { month: monthOf(row.day), creatorKey: row.creatorKey }]));
      await tx.creatorConnectionsDay.deleteMany({ where: { importId: found.id } });
      await refreshConnectionsMonths(tx, args.brandId, [...touched.values()], args.userId);
    } else {
      await removeContentImport(tx, found.id);
    }
    await tx.reportImport.delete({ where: { id: found.id } });
    await tx.activity.create({
      data: {
        userId: args.userId,
        kind: "note",
        body:
          found.kind === "connections"
            ? `Removed the Creator Connections performance upload "${found.fileName}" for ${brandName(args.brandId)} (${isoDay(found.periodStart)} to ${isoDay(found.periodEnd)}): its figures are out of the reports.`
            : `Removed the Creator Connections content upload "${found.fileName}" for ${brandName(args.brandId)}: links no other upload has are out of the lists.`,
      },
    });
  }, LONG_TRANSACTION);
  return true;
}

/**
 * Takes one content upload's links out: a link another upload still has stays
 * (and, when this upload first brought it, now counts as that upload's); the
 * rest go.
 */
async function removeContentImport(tx: Prisma.TransactionClient, importId: string): Promise<void> {
  const ids = (await tx.creatorConnectionsContentImport.findMany({ where: { importId }, select: { contentId: true } })).map((row) => row.contentId);
  await tx.creatorConnectionsContentImport.deleteMany({ where: { importId } });
  // The newest other upload that has each link (oldest first, so the last one seen wins).
  const keptBy = new Map<string, string>();
  for (let start = 0; start < ids.length; start += CHUNK) {
    const others = await tx.creatorConnectionsContentImport.findMany({ where: { contentId: { in: ids.slice(start, start + CHUNK) } }, select: { contentId: true, importId: true }, orderBy: { import: { createdAt: "asc" } } });
    for (const row of others) keptBy.set(row.contentId, row.importId);
  }
  const gone = ids.filter((id) => !keptBy.has(id));
  for (let start = 0; start < gone.length; start += CHUNK) await tx.creatorConnectionsContent.deleteMany({ where: { id: { in: gone.slice(start, start + CHUNK) } } });
  const byTarget = new Map<string, string[]>();
  for (const row of await tx.creatorConnectionsContent.findMany({ where: { importId }, select: { id: true } })) {
    const target = keptBy.get(row.id);
    if (target) byTarget.set(target, [...(byTarget.get(target) ?? []), row.id]);
  }
  for (const [target, list] of byTarget) {
    for (let start = 0; start < list.length; start += CHUNK) await tx.creatorConnectionsContent.updateMany({ where: { id: { in: list.slice(start, start + CHUNK) } }, data: { importId: target } });
  }
  // Anything still pointing at this upload is in no other upload.
  await tx.creatorConnectionsContent.deleteMany({ where: { importId } });
}
