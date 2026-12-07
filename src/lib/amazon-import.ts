import { Prisma } from "@prisma/client";
import { adGroupKey, type AttributionLevel, codeInAdGroup, creatorCode, type Grid, readAttributionProducts, readAttributionReport, readBusinessReport } from "@/lib/amazon-reports";
import { brandName, isBrandId, sellerAccountOf, type BrandId } from "@/lib/brands";
import { db } from "@/lib/db";
import { DAY_MS, isoDay } from "@/lib/format";

type UnmatchedAdGroup = { adGroup: string; campaign: string; clicks: number; purchases: number };

export type AttributionImportResult =
  | {
      ok: true;
      rows: number;
      matchedRows: number;
      creators: number;
      from: string;
      to: string;
      unmatched: UnmatchedAdGroup[];
      /** Which level the file was: the Campaigns tab ("campaign") or ad groups ("adGroup"). */
      level: AttributionLevel;
      /** Rows skipped because Amazon had no data for them (every figure empty). */
      noData: number;
      /** Rows added into another row of the same name. */
      merged: number;
      /** Names marked "not a creator" (ads, other tools): kept apart, never counted as creator sales. */
      otherCampaigns: number;
      /** Earlier totals that reached past this file's dates, now kept for the days outside them only. */
      trimmed: number;
      /** For one campaign's Ad groups file: the campaign picked for it, and a plain warning when it and its ad groups would both count. */
      parent: string | null;
      warning: string | null;
      /** Rows of the brand sharing this seller account (CPC and My Whimsical Corner): left out, for the same file uploaded under that brand. */
      otherBrandRows: number;
      otherBrandName: string | null;
    }
  | { ok: false; error: string };

type Figures = { clicks: number; detailPageViews: number; addToCarts: number; purchases: number; unitsSold: number; productSales: number; brandReferralBonus: number | null };
const NO_FIGURES: Figures = { clicks: 0, detailPageViews: 0, addToCarts: 0, purchases: 0, unitsSold: 0, productSales: 0, brandReferralBonus: null };

function addFigures(sum: Figures, row: Figures): Figures {
  return {
    clicks: sum.clicks + row.clicks,
    detailPageViews: sum.detailPageViews + row.detailPageViews,
    addToCarts: sum.addToCarts + row.addToCarts,
    purchases: sum.purchases + row.purchases,
    unitsSold: sum.unitsSold + row.unitsSold,
    productSales: Math.round((sum.productSales + row.productSales) * 100) / 100,
    brandReferralBonus: row.brandReferralBonus === null ? sum.brandReferralBonus : Math.round(((sum.brandReferralBonus ?? 0) + row.brandReferralBonus) * 100) / 100,
  };
}

/** The names a brand marked "not a creator", by name key. */
export async function notCreatorKeys(brandId: string): Promise<Set<string>> {
  const marks = await db.attributionNotCreator.findMany({ where: { brandId, removedAt: null }, select: { nameKey: true } });
  return new Set(marks.map((mark) => mark.nameKey));
}

const COUNT_FIELDS = ["clicks", "detailPageViews", "addToCarts", "purchases", "unitsSold"] as const;
const MONEY_FIELDS = ["productSales", "brandReferralBonus"] as const;

type Period = { periodStart: Date; periodEnd: Date };
type FigureField = (typeof COUNT_FIELDS)[number] | (typeof MONEY_FIELDS)[number];
type Part = Period & Partial<Record<FigureField, number | null>>;
type SplittableRow = Period & Partial<Record<(typeof COUNT_FIELDS)[number], number>> & Partial<Record<(typeof MONEY_FIELDS)[number], Prisma.Decimal | number | null>>;

/**
 * What is left of an earlier summary row (one total over several days) outside a new file's days [from, to]:
 * the days before and the days after, each with its share of the figures. A summary is spread evenly over its
 * days, exactly as the pages already show it, so the days kept show the same figures as before. Counts stay
 * whole numbers and money whole cents; the parts are rounded together so they never add up to more than the whole.
 * Only the figure fields the row has are returned (Products rows have no clicks or units).
 */
export function partsOutside(row: SplittableRow, from: Date, to: Date): Part[] {
  const days = Math.round((row.periodEnd.getTime() - row.periodStart.getTime()) / DAY_MS) + 1;
  if (days <= 0) return [];
  const before = Math.max(0, Math.min(days, Math.round((from.getTime() - row.periodStart.getTime()) / DAY_MS)));
  const after = Math.max(0, Math.min(days - before, Math.round((row.periodEnd.getTime() - to.getTime()) / DAY_MS)));
  if (before === 0 && after === 0) return [];
  // The first part's share, then the second's as what the two hold together less the first.
  const split = (whole: number): [number, number] => {
    const first = Math.round((whole * before) / days);
    return [first, Math.round((whole * (before + after)) / days) - first];
  };
  const parts: [Part, Part] = [
    { periodStart: row.periodStart, periodEnd: new Date(from.getTime() - DAY_MS) },
    { periodStart: new Date(to.getTime() + DAY_MS), periodEnd: row.periodEnd },
  ];
  for (const field of COUNT_FIELDS) {
    const value = row[field];
    if (typeof value !== "number") continue;
    [parts[0][field], parts[1][field]] = split(value);
  }
  for (const field of MONEY_FIELDS) {
    const value = row[field];
    if (value === undefined) continue;
    if (value === null) {
      parts[0][field] = null;
      parts[1][field] = null;
      continue;
    }
    const [first, second] = split(Math.round(Number(value) * 100));
    parts[0][field] = first / 100;
    parts[1][field] = second / 100;
  }
  return [...(before > 0 ? [parts[0]] : []), ...(after > 0 ? [parts[1]] : [])];
}

/** Rows that touch [from, to] but start before it or end after it: earlier summaries a new file cuts into. */
const reachingPast = (from: Date, to: Date) => ({ periodStart: { lte: to }, periodEnd: { gte: from }, OR: [{ periodStart: { lt: from } }, { periodEnd: { gt: to } }] });

/**
 * Imports an Amazon Attribution report for one brand: the daily report, a
 * campaign's ad groups, or the Campaigns tab (one row per campaign). Each row
 * is matched to a creator link of that brand by its name (the ad group, or the
 * campaign in a campaign-level file) exactly as saved on the link (case,
 * spaces and punctuation ignored), or by the creator code at the end of the
 * suggested name ("IG_@emma_k3v9x2"). Nothing is guessed: a name two links
 * share, or a row that matches neither way, is listed back as not matched.
 * Rows that match no link are kept by name, so a person can link the name to
 * a creator later without uploading again; names marked "not a creator" are
 * kept apart and never listed as not matched.
 *
 * A file that mostly matches another brand's links is refused, since an
 * admin picks the brand by hand. Rows of a brand on the same seller account
 * (CPC and My Whimsical Corner share one, so one Attribution download holds
 * both) are not refused: they are left out of this brand's figures and its
 * not-matched list, and counted back so the person uploads the file under
 * that brand too. The file replaces what an earlier import said
 * about the same links (and names) and days, so uploading a range twice never
 * counts anything twice. An earlier summary that reaches past the new file's
 * days (a rolling "last 30 days", or dates typed wrong and uploaded again) is
 * cut to the days outside them with its share of the figures, so no day is
 * counted twice and none is dropped.
 */
export async function importAttribution(args: { brandId: BrandId; grid: Grid; fileName: string; userId: string; from?: Date | null; to?: Date | null; parent?: string | null }): Promise<AttributionImportResult> {
  const read = readAttributionReport(args.grid);
  if (!read.ok) return read;
  if (!read.daily && (!args.from || !args.to)) {
    return { ok: false, error: `This file has no dates in it (no Date column), so they need typing in. Choose "Campaigns, or one campaign's ad groups" above and type the first and last day that were picked in Amazon.` };
  }
  if (!read.daily && args.from! > args.to!) return { ok: false, error: "The first day is after the last day." };

  // Every link, all brands, removed ones too: removed links still own their past rows.
  const [links, notCreator] = await Promise.all([
    db.attributionLink.findMany({ select: { id: true, adGroupName: true, archived: true, campaignCreatorId: true, campaignCreator: { select: { campaign: { select: { brandId: true } } } } } }),
    notCreatorKeys(args.brandId),
  ]);
  const own = links.filter((link) => link.campaignCreator.campaign.brandId === args.brandId);
  // 7 Dec 2026: links of a brand on the same seller account (CPC and My Whimsical Corner) are that brand's rows
  // in the same download, not a sign of the wrong file; only links on another seller account can refuse it.
  const sharing = links.filter((link) => link.campaignCreator.campaign.brandId !== args.brandId && onAccountOf(args.brandId, link.campaignCreator.campaign.brandId));
  const others = links.filter((link) => !onAccountOf(args.brandId, link.campaignCreator.campaign.brandId));
  // A key that two links share names nobody (null).
  const index = <K>(list: typeof links, key: (link: (typeof links)[number]) => K) => {
    const map = new Map<K, (typeof links)[number] | null>();
    for (const link of list) {
      const k = key(link);
      map.set(k, map.has(k) && map.get(k)?.id !== link.id ? null : link);
    }
    return map;
  };
  const byName = index(own, (link) => adGroupKey(link.adGroupName));
  // By code only for a creator with exactly one live link, so a second landing page never takes the first one's numbers.
  const byCode = index(own.filter((link) => !link.archived), (link) => creatorCode(link.campaignCreatorId));
  const otherNames = new Set(others.map((link) => adGroupKey(link.adGroupName)));
  const otherCodes = new Set(others.map((link) => creatorCode(link.campaignCreatorId)));
  const sharingNames = new Set(sharing.map((link) => adGroupKey(link.adGroupName)));
  const sharingCodes = new Set(sharing.map((link) => creatorCode(link.campaignCreatorId)));
  const linkFor = (name: string) => {
    const key = adGroupKey(name);
    if (byName.has(key)) return byName.get(key) ?? null;
    const code = codeInAdGroup(name);
    return code ? (byCode.get(code) ?? null) : null;
  };
  // A row this brand cannot place but whose name or code is a link of the brand sharing the seller account.
  const sharingRow = (name: string) => !linkFor(name) && (sharingNames.has(adGroupKey(name)) || sharingCodes.has(codeInAdGroup(name) ?? ""));
  // 7 Dec 2026: a guest brand (My Whimsical Corner on CPC's seller account) keeps only the rows of its own links, as
  // the Business Report upload does. The same download is uploaded under CPC too, so a row MWC cannot place (a name
  // no link has yet, a promotion campaign, a name marked Not a creator) stays with the account's owner alone: kept
  // under CPC and MWC alike it would count twice in the all-brands totals and be listed as not matched twice.
  const owner = sellerAccountOf(args.brandId);
  const guest = owner !== args.brandId;
  const leftOutRow = (name: string) => sharingRow(name) || (guest && !linkFor(name));
  const sharingRows = read.rows.filter((row) => sharingRow(row.name));
  const otherBrandRows = read.rows.filter((row) => leftOutRow(row.name)).length;
  // The brand of the first link in list that a row's name (or the creator code at its end) points to.
  const brandNamed = (list: typeof links, name: string) => list.find((link) => adGroupKey(link.adGroupName) === adGroupKey(name) || creatorCode(link.campaignCreatorId) === codeInAdGroup(name))?.campaignCreator.campaign.brandId;
  const otherBrandName = otherBrandRows === 0 ? null : guest ? brandName(owner) : brandName(brandNamed(sharing, sharingRows[0].name)!);

  // Rows that only make sense as another seller account's brand: refused when they outnumber this brand's.
  const ownHits = read.rows.filter((row) => linkFor(row.name)).length;
  const otherRows = read.rows.filter((row) => !linkFor(row.name) && !sharingRow(row.name) && (otherNames.has(adGroupKey(row.name)) || otherCodes.has(codeInAdGroup(row.name) ?? "")));
  const otherHits = otherRows.length;
  if (otherHits >= 3 && otherHits > ownHits) {
    // Named after the brand the rows point to (not whichever link came first), since MWC and CPC now share a file.
    const other = brandNamed(others, otherRows[0].name);
    return { ok: false, error: `Most rows in this file belong to ${other ? brandName(other) : "another brand"}'s creators, not ${brandName(args.brandId)}'s. Check the brand and upload it again.` };
  }
  if (otherBrandRows > 0 && otherBrandRows === read.rows.length) {
    return {
      ok: false,
      error: guest
        ? `None of the rows in this file match ${brandName(args.brandId)}'s creator links: they stay with ${otherBrandName}, whose seller account the file comes from. Upload it under ${otherBrandName}, or link ${brandName(args.brandId)}'s creators first.`
        : `Every row in this file belongs to ${otherBrandName}'s creators, not ${brandName(args.brandId)}'s. Choose ${otherBrandName} and upload it again.`,
    };
  }

  type Sum = Figures & { linkId: string; periodStart: Date; periodEnd: Date };
  type NameSum = Figures & { name: string; nameKey: string; periodStart: Date; periodEnd: Date };
  const sums = new Map<string, Sum>();
  const nameSums = new Map<string, NameSum>();
  const unmatched = new Map<string, UnmatchedAdGroup>();
  const otherNamesSeen = new Set<string>();
  let matchedRows = 0;
  for (const row of read.rows) {
    const start = read.daily ? row.date! : args.from!;
    const end = read.daily ? row.date! : args.to!;
    // The sharing brand's creators (and, for a guest brand, every row not its own): neither summed here nor
    // listed as not matched (the upload under the brand they belong to keeps them).
    if (leftOutRow(row.name)) continue;
    const link = linkFor(row.name);
    if (!link) {
      const nameKey = adGroupKey(row.name);
      // Kept by name and period, so the figures can be attached to a creator later, or added up as "other".
      const key = `${nameKey}|${isoDay(start)}|${isoDay(end)}`;
      const kept = nameSums.get(key) ?? { ...NO_FIGURES, name: row.name.slice(0, 200), nameKey, periodStart: start, periodEnd: end };
      nameSums.set(key, { ...kept, ...addFigures(kept, row) });
      if (notCreator.has(nameKey)) {
        otherNamesSeen.add(nameKey);
        continue;
      }
      const listKey = `${row.campaign}|${row.name}`;
      const seen = unmatched.get(listKey) ?? { adGroup: row.name, campaign: read.level === "campaign" ? "" : row.campaign, clicks: 0, purchases: 0 };
      seen.clicks += row.clicks;
      seen.purchases += row.purchases;
      unmatched.set(listKey, seen);
      continue;
    }
    matchedRows += 1;
    const key = `${link.id}|${isoDay(start)}|${isoDay(end)}`;
    // One link can appear on several rows for the same day (per publisher or channel): they add up.
    const sum = sums.get(key) ?? { ...NO_FIGURES, linkId: link.id, periodStart: start, periodEnd: end };
    sums.set(key, { ...sum, ...addFigures(sum, row) });
  }

  const days = read.daily ? read.rows.map((row) => row.date!.getTime()) : [args.from!.getTime(), args.to!.getTime()];
  const from = new Date(Math.min(...days));
  const to = new Date(Math.max(...days));
  const linkIds = [...new Set([...sums.values()].map((sum) => sum.linkId))];
  const nameKeys = [...new Set([...nameSums.values()].map((sum) => sum.nameKey))];
  const creators = new Set(own.filter((link) => linkIds.includes(link.id)).map((link) => link.campaignCreatorId)).size;
  const unmatchedList = [...unmatched.values()].sort((a, b) => b.clicks - a.clicks);

  // One campaign's Ad groups file: which campaign it came from, as the person picked it (the file does not say).
  const parentName = read.level === "adGroup" && !read.daily ? String(args.parent ?? "").trim().slice(0, 200) : "";
  const parentKey = adGroupKey(parentName);
  let warning: string | null = null;
  if (parentKey && matchedRows > 0) {
    const counted = await parentCounted(db, args.brandId, parentKey);
    if (counted) {
      warning = `The campaign "${parentName}" already ${counted}, and ${matchedRows} of its ad groups ${matchedRows === 1 ? "is" : "are"} linked to creators too, so the same sales count twice. Take the link (or the Not a creator mark) off one of the two.`;
    }
  }

  const levelWords = read.level === "campaign" ? "campaigns" : "ad groups";
  let trimmed = 0;
  await db.$transaction(async (tx) => {
    trimmed = 0;
    const created = await tx.reportImport.create({
      data: {
        brandId: args.brandId,
        kind: "attribution",
        level: read.level,
        noDataRows: read.noData,
        parentName: parentKey ? parentName : null,
        parentKey: parentKey || null,
        fileName: args.fileName.slice(0, 200),
        periodStart: from,
        periodEnd: to,
        rows: read.rows.length,
        matched: matchedRows,
        unmatched: unmatchedList.length > 0 ? (unmatchedList as unknown as Prisma.InputJsonArray) : Prisma.DbNull,
        importedById: args.userId,
      },
    });
    if (linkIds.length > 0) {
      // Earlier summaries reaching past these days keep only the days outside them, with their share of the figures.
      const cut = await tx.attributionStat.findMany({ where: { linkId: { in: linkIds }, ...reachingPast(from, to) } });
      if (cut.length > 0) {
        trimmed += cut.length;
        await tx.attributionStat.deleteMany({ where: { id: { in: cut.map((row) => row.id) } } });
        await tx.attributionStat.createMany({ data: cut.flatMap((row) => partsOutside(row, from, to).map((part) => ({ ...part, linkId: row.linkId, importId: row.importId }) as Prisma.AttributionStatCreateManyInput)) });
      }
      // The newest file wins for the days it covers.
      await tx.attributionStat.deleteMany({ where: { linkId: { in: linkIds }, periodStart: { gte: from }, periodEnd: { lte: to } } });
      await tx.attributionStat.createMany({ data: [...sums.values()].map((sum) => ({ ...sum, importId: created.id })) });
    }
    if (nameKeys.length > 0) {
      // The same for names no creator link has yet: the newest file's figures replace the older ones for these days.
      const cut = await tx.attributionNameStat.findMany({ where: { brandId: args.brandId, nameKey: { in: nameKeys }, ...reachingPast(from, to) } });
      if (cut.length > 0) {
        trimmed += cut.length;
        await tx.attributionNameStat.deleteMany({ where: { id: { in: cut.map((row) => row.id) } } });
        await tx.attributionNameStat.createMany({
          data: cut.flatMap((row) => partsOutside(row, from, to).map((part) => ({ ...part, brandId: row.brandId, name: row.name, nameKey: row.nameKey, level: row.level, importId: row.importId }) as Prisma.AttributionNameStatCreateManyInput)),
        });
      }
      await tx.attributionNameStat.deleteMany({ where: { brandId: args.brandId, nameKey: { in: nameKeys }, periodStart: { gte: from }, periodEnd: { lte: to } } });
      await tx.attributionNameStat.createMany({ data: [...nameSums.values()].map((sum) => ({ ...sum, brandId: args.brandId, level: read.level, importId: created.id })) });
    }
    await tx.activity.create({
      data: {
        userId: args.userId,
        kind: "csv_import",
        body: `Imported an Amazon Attribution report for ${brandName(args.brandId)} (${levelWords}, ${isoDay(from)} to ${isoDay(to)}): ${read.rows.length} rows, ${matchedRows} matched to ${creators} ${creators === 1 ? "creator" : "creators"}${unmatchedList.length ? `, ${unmatchedList.length} ${unmatchedList.length === 1 ? "name" : "names"} not matched` : ""}${otherNamesSeen.size ? `, ${otherNamesSeen.size} not a creator` : ""}${read.noData ? `, ${read.noData} with no data` : ""}${otherBrandRows ? `, ${otherBrandRows} of ${otherBrandName}'s left out` : ""}${trimmed ? `; ${trimmed} earlier ${trimmed === 1 ? "total" : "totals"} reaching past these dates kept for the other days only` : ""}.`,
      },
    });
  });
  return {
    ok: true,
    rows: read.rows.length,
    matchedRows,
    creators,
    from: isoDay(from),
    to: isoDay(to),
    unmatched: unmatchedList.slice(0, 50),
    level: read.level,
    noData: read.noData,
    merged: read.merged,
    otherCampaigns: otherNamesSeen.size,
    trimmed,
    parent: parentKey ? parentName : null,
    warning,
    otherBrandRows,
    otherBrandName,
  };
}

type NamesClient = Pick<Prisma.TransactionClient, "attributionLink" | "attributionNotCreator" | "attributionNameStat" | "attributionStat" | "reportImport">;

/**
 * What a campaign (by name key) already counts as in one brand: "counts for <creator>" when a link uses its
 * name, "counts as Other (marked Not a creator)" when it is marked; null when neither.
 */
export async function parentCounted(client: NamesClient, brandId: string, campaignKey: string): Promise<string | null> {
  if (!campaignKey) return null;
  const links = await client.attributionLink.findMany({ where: { campaignCreator: { campaign: { brandId } } }, select: { adGroupName: true, campaignCreator: { select: { influencer: { select: { name: true } } } } } });
  const link = links.find((entry) => adGroupKey(entry.adGroupName) === campaignKey);
  if (link) return `counts for ${link.campaignCreator.influencer.name}`;
  const mark = await client.attributionNotCreator.findFirst({ where: { brandId, nameKey: campaignKey, removedAt: null }, select: { id: true } });
  return mark ? "counts as Other (marked Not a creator)" : null;
}

/**
 * Whether linking or marking a name would count one campaign and its own ad groups both (the same sales twice),
 * using the campaign picked for each Ad groups upload. For an ad group: its campaign is linked or marked. For a
 * campaign: one of its ad groups is linked to a creator. Returns a plain sentence saying so, or null.
 */
export async function nestedCounted(client: NamesClient, brandId: string, nameKey: string): Promise<string | null> {
  return (await adGroupOfCounted(client, brandId, nameKey)) ?? (await campaignWithLinkedAdGroup(client, brandId, nameKey));
}

/** As an ad group: its campaign (picked for its Ad groups upload) is linked to a creator or marked Not a creator. */
async function adGroupOfCounted(client: NamesClient, brandId: string, nameKey: string): Promise<string | null> {
  if (!nameKey) return null;
  // As an ad group: the campaigns its Ad groups uploads were picked under.
  const asAdGroup = await client.attributionNameStat.findMany({ where: { brandId, nameKey, import: { parentKey: { not: null } } }, select: { import: { select: { parentKey: true, parentName: true } } } });
  for (const parent of new Map(asAdGroup.map((row) => [row.import.parentKey!, row.import.parentName ?? row.import.parentKey!])).entries()) {
    const counted = await parentCounted(client, brandId, parent[0]);
    if (counted) return `It is an ad group inside the campaign "${parent[1]}", which already ${counted}.`;
  }
  return null;
}

/** As a campaign: one of its ad groups (from the Ad groups uploads picked under it) is linked to a creator. */
export async function campaignWithLinkedAdGroup(client: NamesClient, brandId: string, nameKey: string): Promise<string | null> {
  if (!nameKey) return null;
  // As a campaign: its ad groups (from the Ad groups uploads picked under it) that are linked to a creator.
  const uploads = await client.reportImport.findMany({ where: { brandId, kind: "attribution", parentKey: nameKey }, select: { id: true } });
  if (uploads.length === 0) return null;
  const linked = await client.attributionStat.findFirst({ where: { importId: { in: uploads.map((upload) => upload.id) }, link: { campaignCreator: { campaign: { brandId } } } }, select: { link: { select: { adGroupName: true, campaignCreator: { select: { influencer: { select: { name: true } } } } } } } });
  if (linked) return `Its ad group "${linked.link.adGroupName}" already counts for ${linked.link.campaignCreator.influencer.name}.`;
  const linkNames = await client.attributionLink.findMany({ where: { campaignCreator: { campaign: { brandId } } }, select: { adGroupName: true } });
  const linkKeys = new Set(linkNames.map((link) => adGroupKey(link.adGroupName)));
  const kept = await client.attributionNameStat.findMany({ where: { importId: { in: uploads.map((upload) => upload.id) } }, select: { name: true, nameKey: true } });
  const hit = kept.find((row) => linkKeys.has(row.nameKey));
  return hit ? `Its ad group "${hit.name}" is already linked to a creator.` : null;
}

/**
 * Gives a new link the figures kept for its name, so they show without
 * uploading the file again. The newest import that had the name always
 * counts; older imports count for the days the newer ones do not reach.
 * Runs inside the transaction that creates the link; returns the rows attached.
 */
export async function reattachName(tx: Prisma.TransactionClient, args: { brandId: string; linkId: string; nameKey: string }): Promise<{ rows: number; purchases: number; productSales: number }> {
  // Another link of the brand with this name (live or removed) already holds these figures: never copied twice.
  const sameBrand = await tx.attributionLink.findMany({ where: { id: { not: args.linkId }, campaignCreator: { campaign: { brandId: args.brandId } } }, select: { adGroupName: true } });
  if (sameBrand.some((link) => adGroupKey(link.adGroupName) === args.nameKey)) return { rows: 0, purchases: 0, productSales: 0 };
  const kept = await tx.attributionNameStat.findMany({
    where: { brandId: args.brandId, nameKey: args.nameKey },
    orderBy: [{ import: { createdAt: "desc" } }, { periodStart: "asc" }],
    select: { periodStart: true, periodEnd: true, clicks: true, detailPageViews: true, addToCarts: true, purchases: true, unitsSold: true, productSales: true, brandReferralBonus: true, importId: true },
  });
  const taken: typeof kept = [];
  for (const row of kept) {
    const overlaps = taken.some((other) => other.periodStart <= row.periodEnd && other.periodEnd >= row.periodStart);
    if (!overlaps) taken.push(row);
  }
  if (taken.length === 0) return { rows: 0, purchases: 0, productSales: 0 };
  await tx.attributionStat.createMany({ data: taken.map((row) => ({ ...row, linkId: args.linkId })), skipDuplicates: true });
  return {
    rows: taken.length,
    purchases: taken.reduce((sum, row) => sum + row.purchases, 0),
    productSales: Math.round(taken.reduce((sum, row) => sum + Number(row.productSales), 0) * 100) / 100,
  };
}

/**
 * Takes one Attribution upload (an Attribution file or a Products file) of one brand back out of the reports,
 * for a file uploaded with the wrong dates or under the wrong choice: its figures, the figures it gave linked
 * names, and the upload itself. Figures it replaced from earlier uploads do not come back; the activity log
 * keeps a line. Returns null when the upload is not this brand's Attribution upload.
 */
export async function removeAttributionImport(args: { importId: string; brandId: BrandId; userId: string }): Promise<{ fileName: string; periodStart: Date; periodEnd: Date } | null> {
  const found = await db.reportImport.findFirst({ where: { id: args.importId, brandId: args.brandId, kind: { in: ["attribution", "attribution_products"] } }, select: { id: true, kind: true, fileName: true, periodStart: true, periodEnd: true } });
  if (!found) return null;
  await db.$transaction(async (tx) => {
    await tx.attributionStat.deleteMany({ where: { importId: found.id } });
    await tx.attributionNameStat.deleteMany({ where: { importId: found.id } });
    await tx.attributionProductStat.deleteMany({ where: { importId: found.id } });
    await tx.reportImport.delete({ where: { id: found.id } });
    await tx.activity.create({
      data: { userId: args.userId, kind: "note", body: `Removed the Amazon ${found.kind === "attribution_products" ? "Products file" : "Attribution upload"} "${found.fileName}" for ${brandName(args.brandId)} (${isoDay(found.periodStart)} to ${isoDay(found.periodEnd)}): its figures are out of the reports.` },
    });
  });
  return { fileName: found.fileName, periodStart: found.periodStart, periodEnd: found.periodEnd };
}

/**
 * Whether linking a name to this creator would count the same sales twice: the creator already has a link in
 * this brand with figures for the same days from the other level (an ad group inside a campaign, or the
 * campaign holding it). Older imports with no level were ad groups. Returns that link's name, or null.
 */
export async function countedAtOtherLevel(tx: Prisma.TransactionClient, brandId: string, influencerId: string, nameKey: string): Promise<string | null> {
  const kept = await tx.attributionNameStat.findMany({ where: { brandId, nameKey }, select: { level: true, periodStart: true, periodEnd: true } });
  for (const level of new Set(kept.map((row) => row.level))) {
    const days = kept.filter((row) => row.level === level).map((row) => ({ periodStart: { lte: row.periodEnd }, periodEnd: { gte: row.periodStart } }));
    const otherLevel: Prisma.ReportImportWhereInput = level === "campaign" ? { OR: [{ level: { not: "campaign" } }, { level: null }] } : { level: "campaign" };
    const hit = await tx.attributionStat.findFirst({ where: { link: { campaignCreator: { influencerId, campaign: { brandId } } }, import: otherLevel, OR: days }, select: { link: { select: { adGroupName: true } } } });
    if (hit) return hit.link.adGroupName;
  }
  return null;
}

/** Whether a product's brand is on the same Amazon seller account as this brand (itself, or CPC and My Whimsical Corner). */
function onAccountOf(brandId: BrandId, productBrand: string): boolean {
  return isBrandId(productBrand) && sellerAccountOf(productBrand) === sellerAccountOf(brandId);
}

export type AttributionProductsImportResult =
  | { ok: true; name: string; from: string; to: string; products: number; matched: number; purchases: number; sales: number; noData: number; unmatched: string[] }
  | { ok: false; error: string };

/**
 * Imports one campaign's (or ad group's) Products file for one brand. The
 * file names neither the campaign nor the dates, so both come from the
 * person uploading it. Each product is joined to the brand's catalogue by
 * ASIN (then SKU). Uploading the same name and dates again replaces them.
 * A file that is mostly another brand's products is refused.
 */
export async function importAttributionProducts(args: { brandId: BrandId; grid: Grid; fileName: string; userId: string; name: string; from: Date; to: Date }): Promise<AttributionProductsImportResult> {
  const read = readAttributionProducts(args.grid);
  if (!read.ok) return read;
  if (args.from > args.to) return { ok: false, error: "The first day is after the last day." };
  const nameKey = adGroupKey(args.name);
  if (!nameKey) return { ok: false, error: "Choose the campaign this file belongs to." };

  const ids = read.rows.map((row) => row.asin);
  const products = await db.product.findMany({ where: { OR: [{ asin: { in: ids } }, { sku: { in: ids } }] }, select: { brandId: true, asin: true, sku: true } });
  const own = products.filter((product) => product.brandId === args.brandId);
  const ownIds = new Set(own.flatMap((product) => [product.asin?.toUpperCase(), product.sku.toUpperCase()]).filter((id): id is string => Boolean(id)));
  // Products of a brand on the same seller account (CPC and My Whimsical Corner) do not make the file another account's.
  const otherIds = new Set(products.filter((product) => !onAccountOf(args.brandId, product.brandId)).flatMap((product) => [product.asin?.toUpperCase(), product.sku.toUpperCase()]).filter((id): id is string => Boolean(id)));
  const ownHits = read.rows.filter((row) => ownIds.has(row.asin.toUpperCase())).length;
  const otherHits = read.rows.filter((row) => otherIds.has(row.asin.toUpperCase()) && !ownIds.has(row.asin.toUpperCase())).length;
  if (otherHits >= 3 && otherHits > ownHits) {
    const other = products.find((product) => !onAccountOf(args.brandId, product.brandId))?.brandId;
    return { ok: false, error: `Most products in this file belong to ${other ? brandName(other) : "another brand"}, not ${brandName(args.brandId)}. Check the brand and upload it again.` };
  }
  const unmatched = read.rows.filter((row) => !ownIds.has(row.asin.toUpperCase())).map((row) => row.asin);
  const name = args.name.trim().slice(0, 200);
  const days = Math.round((args.to.getTime() - args.from.getTime()) / DAY_MS) + 1;

  await db.$transaction(async (tx) => {
    const created = await tx.reportImport.create({
      data: {
        brandId: args.brandId,
        kind: "attribution_products",
        fileName: args.fileName.slice(0, 200),
        periodStart: args.from,
        periodEnd: args.to,
        rows: read.rows.length,
        matched: read.rows.length - unmatched.length,
        noDataRows: read.noData,
        unmatched: unmatched.length > 0 ? (unmatched as unknown as Prisma.InputJsonArray) : Prisma.DbNull,
        importedById: args.userId,
      },
    });
    // An earlier file for this name reaching past these days keeps only the days outside them (its share of the figures),
    // and the same name over the same days (or days inside them) is replaced, so overlapping files never count twice.
    const cut = await tx.attributionProductStat.findMany({ where: { brandId: args.brandId, nameKey, ...reachingPast(args.from, args.to) } });
    if (cut.length > 0) {
      await tx.attributionProductStat.deleteMany({ where: { id: { in: cut.map((row) => row.id) } } });
      await tx.attributionProductStat.createMany({
        data: cut.flatMap((row) => partsOutside(row, args.from, args.to).map((part) => ({ ...part, brandId: row.brandId, name: row.name, nameKey: row.nameKey, asin: row.asin, title: row.title, importId: row.importId }) as Prisma.AttributionProductStatCreateManyInput)),
      });
    }
    await tx.attributionProductStat.deleteMany({ where: { brandId: args.brandId, nameKey, periodStart: { gte: args.from }, periodEnd: { lte: args.to } } });
    await tx.attributionProductStat.createMany({
      data: read.rows.map((row) => ({ ...row, brandId: args.brandId, name, nameKey, periodStart: args.from, periodEnd: args.to, importId: created.id })),
    });
    await tx.activity.create({
      data: {
        userId: args.userId,
        kind: "csv_import",
        body: `Imported the products of "${name}" for ${brandName(args.brandId)} (${isoDay(args.from)} to ${isoDay(args.to)}, ${days} ${days === 1 ? "day" : "days"}): ${read.rows.length} products, ${read.totals.purchases} purchases, $${read.totals.productSales.toLocaleString("en-US", { minimumFractionDigits: 2 })} sales.`,
      },
    });
  });
  return { ok: true, name, from: isoDay(args.from), to: isoDay(args.to), products: read.rows.length, matched: read.rows.length - unmatched.length, purchases: read.totals.purchases, sales: read.totals.productSales, noData: read.noData, unmatched: unmatched.slice(0, 50) };
}

export type BusinessImportResult =
  | { ok: true; month: string; products: number; matched: number; units: number; sales: number; unmatched: string[]; otherBrandRows: number; otherBrandName: string | null }
  | { ok: false; error: string };

/** "2026-10" -> 1 October 2026 (UTC); null when not a real month or in the future. */
export function monthFromField(value: string, now = new Date()): Date | null {
  const match = /^(\d{4})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const month = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  if (month.getUTCMonth() !== Number(match[2]) - 1 || month.getTime() > now.getTime()) return null;
  return month;
}

/**
 * Imports one month of the Business Report for one brand. The month comes
 * from the form (the file has none) and uploading the same month again
 * replaces it. Each ASIN is matched to the brand's catalogue, by ASIN then
 * SKU. A file that is mostly another brand's products is refused, since
 * each brand is its own seller account and a mix-up would be easy to miss.
 * A brand listed on another brand's seller account (My Whimsical Corner on
 * CPC's) keeps only the rows of its own products: the rest of that account's
 * report, unknown ASINs included, stays with the account's owner.
 */
export async function importBusinessReport(args: { brandId: BrandId; grid: Grid; month: Date; fileName: string; userId: string }): Promise<BusinessImportResult> {
  const read = readBusinessReport(args.grid);
  if (!read.ok) return read;

  const products = await db.product.findMany({ where: { OR: [{ asin: { in: read.rows.map((row) => row.childAsin) } }, { sku: { in: read.rows.flatMap((row) => (row.sku ? [row.sku] : [])) } }] }, select: { id: true, brandId: true, asin: true, sku: true } });
  const own = products.filter((product) => product.brandId === args.brandId);
  const otherBrand = products.filter((product) => !onAccountOf(args.brandId, product.brandId));
  // My Whimsical Corner's products sit on CPC's seller account, so one Business Report holds both: each brand
  // keeps its own products' rows, and the other's wait for the same file uploaded under that brand.
  const sharing = products.filter((product) => product.brandId !== args.brandId && onAccountOf(args.brandId, product.brandId));
  const ownAsins = new Map(own.flatMap((product) => (product.asin ? [[product.asin.toUpperCase(), product.id] as const] : [])));
  const sharingAsins = new Set(sharing.flatMap((product) => (product.asin && !ownAsins.has(product.asin.toUpperCase()) ? [product.asin.toUpperCase()] : [])));
  const ownSkus = new Map(own.map((product) => [product.sku, product.id] as const));
  const otherAsins = new Set(otherBrand.flatMap((product) => (product.asin ? [product.asin.toUpperCase()] : [])));
  const sharingSkus = new Set(sharing.flatMap((product) => (ownSkus.has(product.sku) ? [] : [product.sku])));
  const ownHits = read.rows.filter((row) => ownAsins.has(row.childAsin)).length;
  const otherHits = read.rows.filter((row) => otherAsins.has(row.childAsin) && !ownAsins.has(row.childAsin)).length;
  if (otherHits >= 3 && otherHits > ownHits) {
    const other = otherBrand[0]?.brandId;
    return { ok: false, error: `Most products in this file belong to ${other ? brandName(other) : "another brand"}, not ${brandName(args.brandId)}. Check the brand and upload it again.` };
  }

  const placed = read.rows.map((row) => ({ ...row, productId: ownAsins.get(row.childAsin) ?? (row.sku ? ownSkus.get(row.sku) : undefined) ?? null }));
  const sharingRow = (row: (typeof placed)[number]) => !row.productId && (sharingAsins.has(row.childAsin) || (row.sku ? sharingSkus.has(row.sku) : false));
  // 7 Dec 2026: a guest brand (My Whimsical Corner on CPC's seller account) keeps only its own products' rows. The
  // same file is uploaded under CPC too, so a row it cannot place (an ASIN no catalogue has) stays with the account's
  // owner alone; kept under CPC and MWC alike it would count twice in the all-brands totals.
  const guest = sellerAccountOf(args.brandId) !== args.brandId;
  const leftOut = placed.filter((row) => sharingRow(row) || (guest && !row.productId));
  const otherBrandRows = leftOut.length;
  const firstSharing = leftOut.find(sharingRow);
  const otherBrandName =
    otherBrandRows === 0
      ? null
      : guest
        ? brandName(sellerAccountOf(args.brandId))
        : brandName(sharing.find((product) => (product.asin && product.asin.toUpperCase() === firstSharing?.childAsin) || product.sku === firstSharing?.sku)!.brandId);
  if (otherBrandRows > 0 && otherBrandRows === read.rows.length) {
    return {
      ok: false,
      error: guest
        ? `None of the products in this file are ${brandName(args.brandId)}'s: they stay with ${otherBrandName}, whose seller account lists them. Upload it under ${otherBrandName}, or load ${brandName(args.brandId)}'s products first.`
        : `Every product in this file is ${otherBrandName}'s, not ${brandName(args.brandId)}'s. Choose ${otherBrandName} and upload it again.`,
    };
  }
  const rows = placed.filter((row) => !leftOut.includes(row));
  const end = new Date(Date.UTC(args.month.getUTCFullYear(), args.month.getUTCMonth() + 1, 1) - DAY_MS);
  const units = rows.reduce((sum, row) => sum + row.unitsOrdered, 0);
  const sales = Math.round(rows.reduce((sum, row) => sum + row.orderedProductSales, 0) * 100) / 100;
  const unmatched = rows.filter((row) => !row.productId).map((row) => row.childAsin);
  const matched = rows.length - unmatched.length;
  const monthLabel = isoDay(args.month).slice(0, 7);

  await db.$transaction(async (tx) => {
    const created = await tx.reportImport.create({
      data: {
        brandId: args.brandId,
        kind: "business",
        fileName: args.fileName.slice(0, 200),
        periodStart: args.month,
        periodEnd: end,
        rows: rows.length,
        matched,
        unmatched: unmatched.length > 0 ? (unmatched as unknown as Prisma.InputJsonArray) : Prisma.DbNull,
        importedById: args.userId,
      },
    });
    // The month is replaced as a whole, so a product missing from the new file does not keep old numbers.
    await tx.productMonthlySales.deleteMany({ where: { brandId: args.brandId, month: args.month } });
    await tx.productMonthlySales.createMany({
      data: rows.map((row) => ({
        brandId: args.brandId,
        month: args.month,
        childAsin: row.childAsin,
        parentAsin: row.parentAsin,
        sku: row.sku,
        title: row.title,
        productId: row.productId,
        unitsOrdered: row.unitsOrdered,
        unitsOrderedB2B: row.unitsOrderedB2B,
        orderedProductSales: row.orderedProductSales,
        totalOrderItems: row.totalOrderItems,
        sessions: row.sessions,
        pageViews: row.pageViews,
        importId: created.id,
      })),
    });
    await tx.activity.create({
      data: { userId: args.userId, kind: "csv_import", body: `Imported the Business Report for ${brandName(args.brandId)}, ${monthLabel}: ${rows.length} products, ${units.toLocaleString("en-US")} units, $${sales.toLocaleString("en-US", { minimumFractionDigits: 2 })} ordered sales.` },
    });
  });
  return { ok: true, month: monthLabel, products: rows.length, matched, units, sales, unmatched: unmatched.slice(0, 50), otherBrandRows, otherBrandName };
}
