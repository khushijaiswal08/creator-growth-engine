import { Prisma, type PrismaClient } from "@prisma/client";
import { nameKey } from "@/lib/creator-connections";
import { monthOf, sumConnectionsMonths } from "@/lib/creator-connections-file";
import { campaignBrands, campaignCreatorFor, typedMonthsFrom } from "@/lib/creator-connections-import";

/**
 * Deploy day (Dec 2026): My Whimsical Corner becomes a brand of its own (src/lib/brands.ts). Until now its
 * products and Creator Connections figures were stored under Cotton Print Club, because its Amazon listings
 * sit on CPC's seller account. This moves them to "my-whimsical-corner" (run by scripts/move-mwc-to-own-brand.ts;
 * kept here so the tests can run it on a test database):
 *
 *   (a) products whose Amazon name says "Whimsical Corner" (as words, any capitals): CPC -> MWC. Live ones are
 *       offered to creators (they were switched off only as "another label" of CPC). Ridhi is never touched.
 *   (b) Creator Connections rows of MWC's campaigns: day rows and content links move to MWC; the month rows
 *       follow their days (a month that mixes CPC and MWC is split: CPC keeps its part, MWC gets a new row);
 *       the names a person decided are copied to MWC; Business Report rows of MWC products move.
 *       Which campaigns are MWC's is decided exactly as an upload decides a campaign it has never saved
 *       (campaignBrands in creator-connections-import.ts, with ignoreSaved since everything is under CPC
 *       today), on the stored rows and the products as they are after (a).
 *   (c) 7 Dec 2026: a creator stays linked under MWC only when they are in one of MWC's campaigns (the scope rule
 *       of brand-scope.ts, as linkConnectionsName checks it). Any other copied name or moved month is left
 *       not linked, so an MWC teammate links it to one of MWC's creators.
 *   (d) 7 Dec 2026: the CPC uploads (ReportImport) that hold moved rows get a copy under MWC (same file name,
 *       days, kind and time), and the moved day rows, content links and their upload links point at the copy,
 *       so MWC sees and can take out its own part. The CPC upload stays for CPC's rows. The same for Business
 *       Report uploads ("business"), so MWC's report status finds its Business Report.
 *   (e) MWC needs no BrandSettings row: the portal works with defaults until someone saves MWC's settings.
 *
 * Nothing is deleted. With apply, every change is made in one transaction: all of it or none of it. A second
 * run finds nothing to change.
 */

const CPC = "cotton-print-club";
const MWC = "my-whimsical-corner";
const WORDS = /\bwhimsical corner\b/i;
/** The move reads and writes a lot in one go; give the database time for it. */
const MOVE_TRANSACTION = { maxWait: 30_000, timeout: 600_000 };

export type MwcMoveSummary = {
  products: number;
  switchedOn: number;
  campaigns: string[];
  dayRows: number;
  contentLinks: number;
  monthsMoved: number;
  monthsSplit: number;
  namesCopied: number;
  /** Copied names (and moved months) whose creator is in no MWC campaign, left for an MWC teammate to link. */
  namesLeftUnlinked: number;
  monthsLeftUnlinked: number;
  businessRows: number;
  /** CPC uploads that hold MWC rows, and how many of their MWC copies already existed. */
  uploadsCopied: number;
  uploadsAlreadyCopied: number;
  dayRowsRepointed: number;
  /** 7 Dec 2026: moved Business Report rows now pointing at MWC's copy of their CPC upload. */
  salesRepointed: number;
  contentRepointed: number;
  uploadLinksRepointed: number;
};

type Tx = Prisma.TransactionClient;

/** Shows (apply false) or makes (apply true, in one transaction) the move. */
export async function moveMwcToOwnBrand(client: PrismaClient, options: { apply: boolean; log?: (line: string) => void }): Promise<MwcMoveSummary> {
  const log = options.log ?? (() => {});
  if (!options.apply) return plan(client, false, log);
  return client.$transaction((tx) => plan(tx, true, log), MOVE_TRANSACTION);
}

async function plan(c: Tx, apply: boolean, log: (line: string) => void): Promise<MwcMoveSummary> {
  const writes: (() => Promise<unknown>)[] = [];
  const would = (done: string, todo: string) => (apply ? done : todo);

  // (a) Products.
  const cpcProducts = await c.product.findMany({ where: { brandId: CPC }, select: { id: true, sku: true, asin: true, listingName: true, giftable: true, archived: true } });
  const products = cpcProducts.filter((product) => WORDS.test(product.listingName ?? ""));
  const switchOn = products.filter((product) => !product.archived && !product.giftable);
  log(`\n(a) ${products.length} CPC products say Whimsical Corner and ${would("were", "would be")} moved to MWC (${switchOn.length} live ones switched on for creators):`);
  for (const product of products) log(`    ${product.sku}  ${product.listingName}${product.archived ? "  (hidden)" : ""}`);
  const movedIds = products.map((product) => product.id);
  const movedProductIds = new Set(movedIds);
  const mwcProducts = await c.product.findMany({ where: { brandId: MWC }, select: { asin: true } });
  const mwcAsins = new Set([...products, ...mwcProducts].flatMap((product) => (product.asin ? [product.asin.toUpperCase()] : [])));
  // The products of the seller account as they are once (a) is done, for the campaign decision below.
  const productsAfter = [...cpcProducts.map((product) => ({ asin: product.asin, brandId: movedProductIds.has(product.id) ? MWC : CPC })), ...mwcProducts.map((product) => ({ asin: product.asin, brandId: MWC }))];
  const featuring = await c.campaign.findMany({ where: { brandId: CPC, featuredProductIds: { hasSome: movedIds.length > 0 ? movedIds : ["-"] } }, select: { name: true } });
  if (featuring.length > 0) log(`    Note: CPC campaigns that feature some of them (check by hand): ${featuring.map((campaign) => campaign.name).join(", ")}`);
  writes.push(() => c.product.updateMany({ where: { id: { in: movedIds }, brandId: CPC }, data: { brandId: MWC } }));
  writes.push(() => c.product.updateMany({ where: { id: { in: switchOn.map((product) => product.id) } }, data: { giftable: true } }));

  // (b) Creator Connections: which of CPC's campaigns are MWC's, decided as an upload decides it.
  const campaignAsins = await c.creatorConnectionsDay.groupBy({ by: ["campaignName", "asin"], where: { brandId: CPC }, _count: { _all: true } });
  const contentCampaigns = await c.creatorConnectionsContent.groupBy({ by: ["campaignName"], where: { brandId: CPC } });
  const brandOf = await campaignBrands(
    CPC,
    [...campaignAsins.map((row) => ({ campaignName: row.campaignName, asin: row.asin, weight: row._count._all })), ...contentCampaigns.map((row) => ({ campaignName: row.campaignName }))],
    // 7 Dec 2026: ignoreSaved, since uploads now keep a campaign where it is saved and every row here is saved
    // under CPC: the move decides by products, then the name, then the owner, as an upload of a new campaign does.
    { client: c, products: productsAfter, ignoreSaved: true },
  );
  const campaigns = [...new Set([...campaignAsins, ...contentCampaigns].map((row) => row.campaignName))].filter((name) => brandOf.get(name.toLowerCase()) === MWC).sort();
  log(`\n(b) Creator Connections campaigns that are MWC's: ${campaigns.length ? campaigns.map((name) => `"${name}"`).join(", ") : "none"}`);

  const days = await c.creatorConnectionsDay.findMany({ where: { brandId: CPC, campaignName: { in: campaigns } } });
  const takenDays = new Set(
    (await c.creatorConnectionsDay.findMany({ where: { brandId: MWC, campaignName: { in: campaigns } }, select: { day: true, campaignName: true, creatorKey: true, asin: true } })).map((row) => `${row.day.getTime()}|${row.campaignName}|${row.creatorKey}|${row.asin}`),
  );
  const dayMoves = days.filter((row) => !takenDays.has(`${row.day.getTime()}|${row.campaignName}|${row.creatorKey}|${row.asin}`));
  const content = await c.creatorConnectionsContent.findMany({ where: { brandId: CPC, campaignName: { in: campaigns } } });
  const takenContent = new Set((await c.creatorConnectionsContent.findMany({ where: { brandId: MWC }, select: { campaignName: true, creatorKey: true, url: true } })).map((row) => `${row.campaignName}|${row.creatorKey}|${row.url}`));
  const contentMoves = content.filter((row) => !takenContent.has(`${row.campaignName}|${row.creatorKey}|${row.url}`));
  log(`    ${dayMoves.length} day rows and ${contentMoves.length} content links ${would("were", "would be")} moved to MWC.`);
  if (days.length > dayMoves.length || content.length > contentMoves.length) {
    log(`    ${days.length - dayMoves.length} day rows and ${content.length - contentMoves.length} content links are already under MWC as well; the CPC copies were left as they are (check by hand).`);
  }
  writes.push(() => c.creatorConnectionsDay.updateMany({ where: { id: { in: dayMoves.map((row) => row.id) }, brandId: CPC }, data: { brandId: MWC } }));
  writes.push(() => c.creatorConnectionsContent.updateMany({ where: { id: { in: contentMoves.map((row) => row.id) }, brandId: CPC }, data: { brandId: MWC } }));

  // (c) Only creators in one of MWC's campaigns stay linked under MWC.
  const mwcCreators = new Set((await c.campaignCreator.findMany({ where: { campaign: { brandId: MWC } }, select: { influencerId: true } })).map((row) => row.influencerId));
  const inMwc = (influencerId: string | null) => (influencerId && mwcCreators.has(influencerId) ? influencerId : null);
  /** A creator and their MWC campaign for a month, or neither when they are not MWC's. */
  const mwcLink = async (influencerId: string | null, month: Date) => {
    const kept = inMwc(influencerId);
    return { influencerId: kept, campaignCreatorId: kept ? await campaignCreatorFor(c, MWC, kept, month) : null };
  };

  // Months: what each touched (month, creator) adds up to under each brand once the days have moved.
  const touched = new Map(dayMoves.map((row) => [`${monthOf(row.day).getTime()}|${row.creatorKey}`, { month: monthOf(row.day), creatorKey: row.creatorKey }]));
  const touchedMonths = [...new Set([...touched.values()].map((entry) => entry.month.getTime()))].map((time) => new Date(time));
  const keys = [...new Set([...touched.values()].map((entry) => entry.creatorKey))];
  const movedDayIds = new Set(dayMoves.map((row) => row.id));
  const allDays = keys.length
    ? await c.creatorConnectionsDay.findMany({ where: { brandId: { in: [CPC, MWC] }, creatorKey: { in: keys }, OR: touchedMonths.map((month) => ({ day: { gte: month, lt: new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)) } })) } })
    : [];
  const asNumbers = (row: (typeof allDays)[number]) => ({ ...row, salesUsd: row.salesUsd.toNumber(), commissionUsd: row.commissionUsd.toNumber() });
  const afterMove = (brandId: string) => allDays.filter((row) => (movedDayIds.has(row.id) ? MWC : row.brandId) === brandId).map(asNumbers);
  const sumsOf = (brandId: string) => new Map(sumConnectionsMonths(afterMove(brandId)).map((sum) => [`${sum.month.getTime()}|${sum.creatorKey}`, sum]));
  const [cpcSums, mwcSums] = [sumsOf(CPC), sumsOf(MWC)];
  const cpcMonths = touchedMonths.length ? await c.creatorConnectionsMonth.findMany({ where: { brandId: CPC, source: "file", month: { in: touchedMonths } } }) : [];
  const mwcMonths = touchedMonths.length ? await c.creatorConnectionsMonth.findMany({ where: { brandId: MWC, month: { in: touchedMonths } } }) : [];
  let monthsMoved = 0;
  let monthsSplit = 0;
  let monthsLeftUnlinked = 0;
  for (const [key, entry] of touched) {
    const cpcRow = cpcMonths.find((row) => `${row.month.getTime()}|${nameKey(row.amazonCreatorName)}` === key);
    const mwcSum = mwcSums.get(key);
    const cpcSum = cpcSums.get(key);
    if (!mwcSum) continue;
    const figures = (sum: NonNullable<typeof mwcSum>) => ({ amazonCreatorName: sum.amazonCreatorName, clicks: sum.clicks, orders: sum.orders, salesUsd: sum.salesUsd, commissionUsd: sum.commissionUsd });
    const mwcRow = mwcMonths.find((row) => `${row.month.getTime()}|${nameKey(row.amazonCreatorName)}` === key);
    if (cpcRow?.influencerId && !inMwc(cpcRow.influencerId) && !mwcRow) monthsLeftUnlinked += 1;
    if (mwcRow) {
      writes.push(() => c.creatorConnectionsMonth.update({ where: { id: mwcRow.id }, data: { ...figures(mwcSum), source: "file" } }));
    } else if (cpcRow && !cpcSum) {
      // Every day of this month was MWC's: the month row moves whole, linked only to an MWC creator and campaign.
      const link = await mwcLink(cpcRow.influencerId, entry.month);
      // The months typed in by hand that it stands in for come along, linked the same way.
      const typed = await Promise.all(typedMonthsFrom(cpcRow.typedBefore).map(async (month) => ({ ...month, ...(await mwcLink(month.influencerId, entry.month)) })));
      const typedBefore = typed.length > 0 ? (typed as unknown as Prisma.InputJsonArray) : Prisma.DbNull;
      writes.push(() => c.creatorConnectionsMonth.update({ where: { id: cpcRow.id }, data: { brandId: MWC, ...link, typedBefore, ...figures(mwcSum) } }));
      monthsMoved += 1;
      continue;
    } else {
      const link = await mwcLink(cpcRow?.influencerId ?? null, entry.month);
      const enteredById = cpcRow?.enteredById ?? (await anyAdmin(c));
      writes.push(() => c.creatorConnectionsMonth.create({ data: { brandId: MWC, month: entry.month, source: "file", ...link, enteredById, ...figures(mwcSum) } }));
    }
    if (cpcRow) {
      // CPC keeps only its own part of a month that mixed CPC and MWC (nothing, when MWC already had the row).
      const left = cpcSum ? figures(cpcSum) : { clicks: 0, orders: 0, salesUsd: 0, commissionUsd: 0 };
      writes.push(() => c.creatorConnectionsMonth.update({ where: { id: cpcRow.id }, data: left }));
      monthsSplit += 1;
    }
  }
  log(`    Month rows: ${monthsMoved} ${would("moved", "would move")} to MWC, ${monthsSplit} split between CPC and MWC; ${monthsLeftUnlinked} left not linked (their creator is in no MWC campaign).`);

  // The names a person decided: copied, linked only to creators in MWC's campaigns (CPC keeps its own).
  const movedKeys = [...new Set([...dayMoves, ...contentMoves].map((row) => row.creatorKey))];
  const names = movedKeys.length ? await c.creatorConnectionsName.findMany({ where: { brandId: CPC, creatorKey: { in: movedKeys } }, orderBy: { creatorKey: "asc" } }) : [];
  const haveNames = new Set((await c.creatorConnectionsName.findMany({ where: { brandId: MWC }, select: { creatorKey: true } })).map((row) => row.creatorKey));
  const nameCopies = names.filter((row) => !haveNames.has(row.creatorKey)).map(({ creatorKey, amazonCreatorName, influencerId, notCreator, decidedById }) => ({ brandId: MWC, creatorKey, amazonCreatorName, influencerId: inMwc(influencerId), notCreator, decidedById, wasLinked: influencerId !== null }));
  const namesLeftUnlinked = nameCopies.filter((row) => row.wasLinked && !row.influencerId).length;
  log(`    ${nameCopies.length} decided names ${would("were", "would be")} copied to MWC; ${namesLeftUnlinked} of them left not linked (their creator is in no MWC campaign), for an MWC teammate to link.`);
  writes.push(() => c.creatorConnectionsName.createMany({ data: nameCopies.map(({ wasLinked: _, ...row }) => row), skipDuplicates: true }));

  // Business Report rows of MWC's products.
  const sales = mwcAsins.size ? await c.productMonthlySales.findMany({ where: { brandId: CPC, childAsin: { in: [...mwcAsins] } }, select: { id: true, month: true, childAsin: true, importId: true } }) : [];
  const takenSales = new Set((await c.productMonthlySales.findMany({ where: { brandId: MWC }, select: { month: true, childAsin: true } })).map((row) => `${row.month.getTime()}|${row.childAsin}`));
  const salesMoves = sales.filter((row) => !takenSales.has(`${row.month.getTime()}|${row.childAsin}`));
  log(`    ${salesMoves.length} Business Report rows ${would("were", "would be")} moved to MWC.`);
  writes.push(() => c.productMonthlySales.updateMany({ where: { id: { in: salesMoves.map((row) => row.id) } }, data: { brandId: MWC } }));

  // (d) Uploads: MWC's rows (moved now, or by an earlier run) that still point at a CPC upload get an MWC copy of it.
  const movedContentIds = contentMoves.map((row) => row.id);
  const [earlierDays, earlierContent, earlierSales] = await Promise.all([
    c.creatorConnectionsDay.findMany({ where: { brandId: MWC, import: { brandId: CPC } }, select: { id: true, importId: true, creatorKey: true } }),
    c.creatorConnectionsContent.findMany({ where: { brandId: MWC, import: { brandId: CPC } }, select: { id: true, importId: true, creatorKey: true } }),
    c.productMonthlySales.findMany({ where: { brandId: MWC, import: { brandId: CPC } }, select: { id: true, importId: true } }),
  ]);
  const dayRepoints = [...dayMoves.map(({ id, importId, creatorKey }) => ({ id, importId, creatorKey })), ...earlierDays];
  const contentRepoints = [...contentMoves.map(({ id, importId, creatorKey }) => ({ id, importId, creatorKey })), ...earlierContent];
  // 7 Dec 2026: Business Report rows too, so MWC's Business Report upload shows on its report status and Recent imports.
  const salesRepoints = [...salesMoves.map(({ id, importId }) => ({ id, importId })), ...earlierSales];
  const seenLinks = await c.creatorConnectionsContentImport.findMany({
    where: { import: { brandId: CPC }, OR: [{ content: { brandId: MWC } }, ...(movedContentIds.length ? [{ contentId: { in: movedContentIds } }] : [])] },
    select: { contentId: true, importId: true, content: { select: { creatorKey: true } } },
  });
  const originals = await c.reportImport.findMany({ where: { brandId: CPC, id: { in: [...new Set([...dayRepoints, ...contentRepoints, ...seenLinks, ...salesRepoints].map((row) => row.importId))] } }, orderBy: { createdAt: "asc" } });
  let uploadsAlreadyCopied = 0;
  const copies: { original: (typeof originals)[number]; existing: string | null; days: string[]; content: string[]; links: string[]; sales: string[]; keys: Set<string> }[] = [];
  for (const original of originals) {
    // The copy an earlier run made, if any: the same upload under MWC.
    const existing = await c.reportImport.findFirst({
      where: { brandId: MWC, kind: original.kind, fileName: original.fileName, periodStart: original.periodStart, periodEnd: original.periodEnd, createdAt: original.createdAt, importedById: original.importedById },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    if (existing) uploadsAlreadyCopied += 1;
    const mine = <T extends { importId: string }>(rows: T[]) => rows.filter((row) => row.importId === original.id);
    const links = mine(seenLinks);
    copies.push({
      original,
      existing: existing?.id ?? null,
      days: mine(dayRepoints).map((row) => row.id),
      content: mine(contentRepoints).map((row) => row.id),
      links: links.map((row) => row.contentId),
      sales: mine(salesRepoints).map((row) => row.id),
      keys: new Set([...mine(dayRepoints), ...mine(contentRepoints)].map((row) => row.creatorKey).concat(links.map((row) => row.content.creatorKey))),
    });
  }
  log(`\n(d) ${originals.length} CPC uploads hold rows that are MWC's: ${originals.length - uploadsAlreadyCopied} ${would("were", "would be")} copied under MWC (${uploadsAlreadyCopied} already had a copy); ${dayRepoints.length} day rows, ${contentRepoints.length} content links and ${seenLinks.length} upload links and ${salesRepoints.length} Business Report rows ${would("now point", "would point")} at the MWC copy.`);
  const kindWord = (kind: string) => (kind === "connections" ? "performance" : kind === "business" ? "Business Report" : "content");
  for (const copy of copies) log(`    ${kindWord(copy.original.kind)}  "${copy.original.fileName}"  (${copy.days.length} day rows, ${copy.content.length} links, ${copy.links.length} upload links, ${copy.sales.length} Business Report rows)`);
  writes.push(async () => {
    for (const copy of copies) {
      const { original } = copy;
      const rows = original.kind === "business" ? copy.sales.length : original.kind === "connections" ? copy.days.length : copy.links.length || copy.content.length;
      // Names Amazon listed as not linked, only MWC's: CPC's creators stay out of MWC's upload.
      const unmatched = Array.isArray(original.unmatched) ? original.unmatched.filter((name) => typeof name === "string" && copy.keys.has(nameKey(name))) : [];
      const id =
        copy.existing ??
        (
          await c.reportImport.create({
            data: {
              brandId: MWC,
              kind: original.kind,
              fileName: original.fileName,
              periodStart: original.periodStart,
              periodEnd: original.periodEnd,
              rows,
              matched: Math.min(original.matched, rows),
              unmatched: unmatched.length ? (unmatched as unknown as Prisma.InputJsonArray) : Prisma.DbNull,
              importedById: original.importedById,
              createdAt: original.createdAt,
            },
            select: { id: true },
          })
        ).id;
      if (copy.days.length) await c.creatorConnectionsDay.updateMany({ where: { id: { in: copy.days }, importId: original.id }, data: { importId: id } });
      if (copy.content.length) await c.creatorConnectionsContent.updateMany({ where: { id: { in: copy.content }, importId: original.id }, data: { importId: id } });
      if (copy.links.length) await c.creatorConnectionsContentImport.updateMany({ where: { contentId: { in: copy.links }, importId: original.id }, data: { importId: id } });
      if (copy.sales.length) await c.productMonthlySales.updateMany({ where: { id: { in: copy.sales }, importId: original.id }, data: { importId: id } });
    }
  });

  if (apply) for (const write of writes) await write();
  return {
    products: products.length,
    switchedOn: switchOn.length,
    campaigns,
    dayRows: dayMoves.length,
    contentLinks: contentMoves.length,
    monthsMoved,
    monthsSplit,
    namesCopied: nameCopies.length,
    namesLeftUnlinked,
    monthsLeftUnlinked,
    businessRows: salesMoves.length,
    uploadsCopied: originals.length - uploadsAlreadyCopied,
    uploadsAlreadyCopied,
    dayRowsRepointed: dayRepoints.length,
    salesRepointed: salesRepoints.length,
    contentRepointed: contentRepoints.length,
    uploadLinksRepointed: seenLinks.length,
  };
}

/** Who a new month row is entered by when it has no CPC row to take it from: the first admin. */
async function anyAdmin(c: Tx): Promise<string> {
  return (await c.user.findFirstOrThrow({ where: { role: "admin" }, orderBy: { createdAt: "asc" }, select: { id: true } })).id;
}
