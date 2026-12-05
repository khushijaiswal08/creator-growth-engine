import type { Prisma } from "@prisma/client";
import { adGroupKey } from "@/lib/amazon-reports";
import { db } from "@/lib/db";
import { DAY_MS, dayValueInZone } from "@/lib/format";
import { kindLabel } from "@/lib/product-kind";

/**
 * What the imported Amazon files say, added up for the pages that show it.
 *
 * Attribution rows carry Amazon's calendar days as plain dates. A period is
 * given as two instants (the start of its first day and the start of the day
 * after it, on the team's clock), and is turned into those calendar days
 * before comparing: the database compares plain dates, so handing it instants
 * would cut them to the UTC date and shift every period by a day.
 *
 * A summary row (one total over several days) is spread evenly over its days,
 * so a period that holds only part of it gets that part, never all or nothing.
 * Links that were removed keep counting for the days they covered.
 */
export type AttributionTotals = { clicks: number; detailPageViews: number; addToCarts: number; purchases: number; unitsSold: number; productSales: number; brandReferralBonus: number | null };

export const EMPTY_TOTALS: AttributionTotals = { clicks: 0, detailPageViews: 0, addToCarts: 0, purchases: 0, unitsSold: 0, productSales: 0, brandReferralBonus: null };

/** Purchases per click, as a percentage with one decimal; null below 10 clicks, where Amazon's own numbers are too thin to read. */
export function conversionRate(totals: Pick<AttributionTotals, "clicks" | "purchases">): number | null {
  return totals.clicks >= 10 ? Math.round((totals.purchases / totals.clicks) * 1000) / 10 : null;
}

/** The calendar day (as a plain date at UTC midnight) that an instant falls on, on the team's clock. */
const zoneDay = (instant: Date) => new Date(`${dayValueInZone(instant)}T00:00:00Z`);

type Range = { from: Date; to: Date };
type StatRow = { periodStart: Date; periodEnd: Date; clicks: number; detailPageViews: number; addToCarts: number; purchases: number; unitsSold: number; productSales: Prisma.Decimal; brandReferralBonus: Prisma.Decimal | null };
const STAT_SELECT = { periodStart: true, periodEnd: true, clicks: true, detailPageViews: true, addToCarts: true, purchases: true, unitsSold: true, productSales: true, brandReferralBonus: true } as const;

/** The share of a row's days that fall in [fromDay, toDay): 1 for a day inside, a fraction for a summary crossing the edge. */
export function shareInside(row: { periodStart: Date; periodEnd: Date }, fromDay: Date, toDay: Date): number {
  const days = Math.round((row.periodEnd.getTime() - row.periodStart.getTime()) / DAY_MS) + 1;
  const first = Math.max(row.periodStart.getTime(), fromDay.getTime());
  const last = Math.min(row.periodEnd.getTime(), toDay.getTime() - DAY_MS);
  const inside = last >= first ? Math.round((last - first) / DAY_MS) + 1 : 0;
  return days > 0 ? Math.min(1, inside / days) : 0;
}

function addRow(totals: AttributionTotals, row: StatRow, share: number): AttributionTotals {
  return {
    clicks: totals.clicks + row.clicks * share,
    detailPageViews: totals.detailPageViews + row.detailPageViews * share,
    addToCarts: totals.addToCarts + row.addToCarts * share,
    purchases: totals.purchases + row.purchases * share,
    unitsSold: totals.unitsSold + row.unitsSold * share,
    productSales: totals.productSales + Number(row.productSales) * share,
    brandReferralBonus: row.brandReferralBonus === null ? totals.brandReferralBonus : (totals.brandReferralBonus ?? 0) + Number(row.brandReferralBonus) * share,
  };
}

/** Whole counts and cents at the end, after any spreading. */
function rounded(totals: AttributionTotals): AttributionTotals {
  const cents = (value: number) => Math.round(value * 100) / 100;
  return {
    clicks: Math.round(totals.clicks),
    detailPageViews: Math.round(totals.detailPageViews),
    addToCarts: Math.round(totals.addToCarts),
    purchases: Math.round(totals.purchases),
    unitsSold: Math.round(totals.unitsSold),
    productSales: cents(totals.productSales),
    brandReferralBonus: totals.brandReferralBonus === null ? null : cents(totals.brandReferralBonus),
  };
}

/** Which stat rows of these creators' links touch the period (all of them without one), and each row's share inside it. */
function statFilter(creators: Prisma.CampaignCreatorWhereInput, range?: Range) {
  const fromDay = range ? zoneDay(range.from) : null;
  const toDay = range ? zoneDay(range.to) : null;
  return {
    where: { link: { campaignCreator: creators }, ...(fromDay && toDay ? { periodStart: { lt: toDay }, periodEnd: { gte: fromDay } } : {}) },
    share: (row: { periodStart: Date; periodEnd: Date }) => (fromDay && toDay ? shareInside(row, fromDay, toDay) : 1),
  };
}

/** The stat rows of these creators' links that touch the period (all of them without one), with each row's share inside it. */
async function rowsFor(creators: Prisma.CampaignCreatorWhereInput, range?: Range) {
  const { where, share } = statFilter(creators, range);
  const rows = await db.attributionStat.findMany({
    where,
    select: { ...STAT_SELECT, link: { select: { campaignCreatorId: true, campaignCreator: { select: { influencerId: true } } } } },
  });
  return rows.map((row) => ({ row, share: share(row) }));
}

function totalOf(rows: { row: StatRow; share: number }[]): AttributionTotals {
  let totals = { ...EMPTY_TOTALS };
  for (const { row, share } of rows) totals = addRow(totals, row, share);
  return rounded(totals);
}

function byInfluencerOf(rows: { row: StatRow & { link: { campaignCreator: { influencerId: string } } }; share: number }[]): Map<string, AttributionTotals> {
  const sums = new Map<string, AttributionTotals>();
  for (const { row, share } of rows) {
    const key = row.link.campaignCreator.influencerId;
    sums.set(key, addRow(sums.get(key) ?? { ...EMPTY_TOTALS }, row, share));
  }
  return new Map([...sums].map(([key, totals]) => [key, rounded(totals)]));
}

/** Everything the links of these creators brought in, optionally within a period. */
export async function attributionTotals(creators: Prisma.CampaignCreatorWhereInput, range?: Range): Promise<AttributionTotals> {
  // The totals never look at which creator a row belongs to, so the rows come without their link: one query instead of three levels.
  const { where, share } = statFilter(creators, range);
  const rows = await db.attributionStat.findMany({ where, select: STAT_SELECT });
  return totalOf(rows.map((row) => ({ row, share: share(row) })));
}

/**
 * What these creators' links to the given product pages brought in over the period, by ASIN (upper case).
 * `tagged` holds every ASIN that has at least one such link (live, or removed but with figures), so a page can
 * tell "no tagged links" apart from links that sold nothing.
 */
export async function attributionByAsin(creators: Prisma.CampaignCreatorWhereInput, asins: string[], range: Range): Promise<{ tagged: Set<string>; byAsin: Map<string, AttributionTotals> }> {
  if (asins.length === 0) return { tagged: new Set(), byAsin: new Map() };
  // Both spellings, so an ASIN typed in lower case on either side still matches.
  const spellings = [...new Set(asins.flatMap((asin) => [asin, asin.toUpperCase()]))];
  const { where, share } = statFilter(creators, range);
  const [links, rows] = await Promise.all([
    db.attributionLink.findMany({ where: { asin: { in: spellings }, campaignCreator: creators, OR: [{ archived: false }, { stats: { some: {} } }] }, select: { asin: true } }),
    db.attributionStat.findMany({ where: { ...where, link: { asin: { in: spellings }, campaignCreator: creators } }, select: { ...STAT_SELECT, link: { select: { asin: true } } } }),
  ]);
  const sums = new Map<string, AttributionTotals>();
  for (const row of rows) {
    const key = row.link.asin!.toUpperCase();
    sums.set(key, addRow(sums.get(key) ?? { ...EMPTY_TOTALS }, row, share(row)));
  }
  return { tagged: new Set(links.map((link) => link.asin!.toUpperCase())), byAsin: new Map([...sums].map(([key, totals]) => [key, rounded(totals)])) };
}

/** The same, per influencer (across their campaigns), for tables of creators. */
export async function attributionByInfluencer(creators: Prisma.CampaignCreatorWhereInput, range?: Range): Promise<Map<string, AttributionTotals>> {
  return byInfluencerOf(await rowsFor(creators, range));
}

/** Both of the above from one fetch of the rows, for a page that shows the totals and the per-creator figures of the same period. */
export async function attributionTotalsAndByInfluencer(creators: Prisma.CampaignCreatorWhereInput, range?: Range): Promise<{ totals: AttributionTotals; byInfluencer: Map<string, AttributionTotals> }> {
  const rows = await rowsFor(creators, range);
  return { totals: totalOf(rows), byInfluencer: byInfluencerOf(rows) };
}

/** The same, per campaign record, so a creator's card can use Amazon's numbers campaign by campaign. */
export async function attributionByCampaignCreator(creators: Prisma.CampaignCreatorWhereInput): Promise<Map<string, AttributionTotals>> {
  const sums = new Map<string, AttributionTotals>();
  for (const { row, share } of await rowsFor(creators)) {
    const key = row.link.campaignCreatorId;
    sums.set(key, addRow(sums.get(key) ?? { ...EMPTY_TOTALS }, row, share));
  }
  return new Map([...sums].map(([key, totals]) => [key, rounded(totals)]));
}

/**
 * The raw Attribution rows (report days and sales) of these creators' links that end on or after a
 * calendar day, for charts that spread them over months themselves (the creator card's six months).
 */
export async function attributionSalesRows(creators: Prisma.CampaignCreatorWhereInput, fromDay: Date): Promise<{ periodStart: Date; periodEnd: Date; productSales: number }[]> {
  const rows = await db.attributionStat.findMany({ where: { link: { campaignCreator: creators }, periodEnd: { gte: fromDay } }, select: { periodStart: true, periodEnd: true, productSales: true } });
  return rows.map((row) => ({ periodStart: row.periodStart, periodEnd: row.periodEnd, productSales: Number(row.productSales) }));
}

type UnitsTable = {
  months: Date[];
  /** Months that have a Business Report imported; the others show "–" rather than zero. */
  imported: boolean[];
  groups: { title: string; units: number[]; sales: number[]; fromCreators: number[] }[];
  totals: { units: number[]; sales: number[]; fromCreators: number[] };
};

/**
 * Units sold per product group (the catalogue title, e.g. "Tablecloth") for
 * the last few calendar months on the team's clock, from the Business Report,
 * with the units Amazon Attribution counted for creator links pointing at
 * those products beside them.
 */
export async function unitsByMonth(brandIds: string[], monthCount: number, now = new Date()): Promise<UnitsTable> {
  const today = zoneDay(now);
  const months = Array.from({ length: monthCount }, (_, index) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - (monthCount - 1 - index), 1)));
  const first = months[0];
  const after = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
  const index = (date: Date) => months.findIndex((month) => month.getUTCFullYear() === date.getUTCFullYear() && month.getUTCMonth() === date.getUTCMonth());

  const [sales, stats, products] = await Promise.all([
    db.productMonthlySales.findMany({ where: { brandId: { in: brandIds }, month: { gte: first, lt: after } }, select: { month: true, unitsOrdered: true, orderedProductSales: true, product: { select: { title: true } } } }),
    db.attributionStat.findMany({
      where: { periodStart: { lt: after }, periodEnd: { gte: first }, link: { asin: { not: null }, campaignCreator: { campaign: { brandId: { in: brandIds } } } } },
      select: { periodStart: true, periodEnd: true, unitsSold: true, link: { select: { asin: true } } },
    }),
    // Every catalogue title with an ASIN, loaded alongside rather than after the links are known.
    db.product.findMany({ where: { brandId: { in: brandIds }, asin: { not: null } }, select: { asin: true, title: true } }),
  ]);
  // Only the products whose ASIN a link names exactly (the match is case-sensitive, as the database's would be).
  const linkAsins = new Set(stats.map((row) => row.link.asin!));
  const asinTitles = new Map(products.filter((product) => linkAsins.has(product.asin!)).map((product) => [product.asin!.toUpperCase(), kindLabel(product.title)]));

  const groups = new Map<string, { title: string; units: number[]; sales: number[]; fromCreators: number[] }>();
  const group = (title: string) => {
    let found = groups.get(title);
    if (!found) groups.set(title, (found = { title, units: months.map(() => 0), sales: months.map(() => 0), fromCreators: months.map(() => 0) }));
    return found;
  };
  const imported = months.map(() => false);
  for (const row of sales) {
    const at = index(row.month);
    if (at < 0) continue;
    imported[at] = true;
    // Kinds as shown ("Quilt" and "Reversible Quilt" are one row until the stored titles are renamed).
    const target = group(row.product ? kindLabel(row.product.title) : "Not in the catalogue");
    target.units[at] += row.unitsOrdered;
    target.sales[at] = Math.round((target.sales[at] + Number(row.orderedProductSales)) * 100) / 100;
  }
  for (const row of stats) {
    const target = group(asinTitles.get(row.link.asin!.toUpperCase()) ?? "Not in the catalogue");
    months.forEach((month, at) => {
      const next = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
      target.fromCreators[at] += row.unitsSold * shareInside(row, month, next);
    });
  }
  const list = [...groups.values()]
    .map((row) => ({ ...row, fromCreators: row.fromCreators.map((value) => Math.round(value)) }))
    .sort((a, b) => b.units.reduce((s, v) => s + v, 0) - a.units.reduce((s, v) => s + v, 0));
  const column = (pick: (row: (typeof list)[number]) => number[]) => months.map((_, at) => Math.round(list.reduce((sum, row) => sum + pick(row)[at], 0) * 100) / 100);
  return { months, imported, groups: list, totals: { units: column((row) => row.units), sales: column((row) => row.sales), fromCreators: column((row) => row.fromCreators) } };
}

/* The Amazon sales page: one brand at a time, always over a period. */

/** True when a creator's links counted nothing at all in the period (folded into one line on the page). */
export function isAllZero(totals: AttributionTotals): boolean {
  return totals.clicks === 0 && totals.detailPageViews === 0 && totals.addToCarts === 0 && totals.purchases === 0 && totals.unitsSold === 0 && totals.productSales === 0 && !totals.brandReferralBonus;
}

/**
 * The share of a product's Amazon sales that came through creator links, as a percentage with one
 * decimal; null when there are no Amazon sales to compare with. It is a share, not proof the link caused the sale.
 */
export function creatorLinkShare(linkSalesUsd: number, amazonSalesUsd: number | null): number | null {
  if (amazonSalesUsd === null || amazonSalesUsd <= 0) return null;
  return Math.round((linkSalesUsd / amazonSalesUsd) * 1000) / 10;
}

/** The product key of a link saved by its Attribution name only (no tag link, so no product page is known). */
const NAME_ONLY = "?name";

/** The key of one creator's links to one product; a link with no ASIN (a Store page) has an empty ASIN. */
export const creatorProductKey = (influencerId: string, asin: string | null) => `${influencerId}|${(asin ?? "").toUpperCase()}`;

/**
 * A stat row with the creator and product page it belongs to. `productKey` overrides the per-product key:
 * null leaves the row out of the per-product sums (its products come from a Products file instead).
 * `productShare` (0 to 1, default 1) is the part of the row's days in the period that goes into the per-product
 * sums: the rest of its days are covered by a Products file, which shows those days' products instead.
 */
export type GroupableRow = StatRow & { asin: string | null; influencerId: string; productKey?: string | null; productShare?: number };

/**
 * Adds up one brand's Attribution rows for a period, from one fetch: the total, per creator, per creator and
 * product, and per bucket (week or month) of the period. Rows are plain calendar days; fromDay and toDay
 * (and each bucket's) are calendar days too, the end not included. Summary rows are spread over their days.
 */
export function groupAttribution(rows: GroupableRow[], fromDay: Date, toDay: Date, buckets: { from: Date; to: Date }[] = []) {
  let totals = { ...EMPTY_TOTALS };
  const byInfluencer = new Map<string, AttributionTotals>();
  const byInfluencerAsin = new Map<string, AttributionTotals>();
  const bucketSums = buckets.map(() => ({ purchases: 0, productSales: 0 }));
  for (const row of rows) {
    const share = shareInside(row, fromDay, toDay);
    if (share <= 0) continue;
    totals = addRow(totals, row, share);
    byInfluencer.set(row.influencerId, addRow(byInfluencer.get(row.influencerId) ?? { ...EMPTY_TOTALS }, row, share));
    const key = row.productKey === undefined ? creatorProductKey(row.influencerId, row.asin) : row.productKey;
    const productShare = row.productShare ?? 1;
    if (key !== null && productShare > 0) byInfluencerAsin.set(key, addRow(byInfluencerAsin.get(key) ?? { ...EMPTY_TOTALS }, row, share * productShare));
    buckets.forEach((bucket, at) => {
      const part = shareInside(row, bucket.from, bucket.to);
      if (part <= 0) return;
      bucketSums[at].purchases += row.purchases * part;
      bucketSums[at].productSales += Number(row.productSales) * part;
    });
  }
  const roundAll = (map: Map<string, AttributionTotals>) => new Map([...map].map(([key, value]) => [key, rounded(value)]));
  return {
    totals: rounded(totals),
    byInfluencer: roundAll(byInfluencer),
    byInfluencerAsin: roundAll(byInfluencerAsin),
    buckets: bucketSums.map((sum) => ({ purchases: Math.round(sum.purchases), productSales: Math.round(sum.productSales * 100) / 100 })),
  };
}

export type ProductLabel = { sku: string; title: string; color: string | null; size: string | null };
const PRODUCT_LABEL_SELECT = { asin: true, sku: true, title: true, color: true, size: true } as const;

/** "Tablecloth · Sage · 60 in", for a product row. */
export function productLabel(product: Pick<ProductLabel, "title" | "color" | "size"> | null | undefined): string {
  if (!product) return "";
  return [kindLabel(product.title), product.color, product.size].filter(Boolean).join(" · ");
}

export type AmazonBrandReport = {
  brandId: string;
  totals: AttributionTotals;
  /** Every creator with a tracking link in this brand, best first. */
  creators: { influencerId: string; name: string; links: number; campaigns: string[]; totals: AttributionTotals }[];
  /**
   * Per creator and product, only where something was counted. "link": the product page the link sends people to
   * (no ASIN for a Store page); "productFile": a campaign's Products file, per product bought (no clicks or units
   * in that file); "nameOnly": a link saved by its Attribution name only, whose products are not known.
   */
  byProduct: { influencerId: string; name: string; asin: string | null; product: ProductLabel | null; totals: AttributionTotals; source: "link" | "productFile" | "nameOnly" }[];
  /** Per week (or month, for a quarter or longer) of the period, oldest first. */
  buckets: { label: string; unit: "week" | "month"; from: Date; purchases: number; productSales: number }[];
};

/**
 * One brand's Attribution figures for a period. `creators` is the viewer's scope; the brand is added
 * on top, so the two brands are never mixed. The period always bounds the query.
 */
export async function amazonBrandReport(brandId: string, creators: Prisma.CampaignCreatorWhereInput, period: Range, buckets: { from: Date; to: Date; label: string; unit: "week" | "month" }[]): Promise<AmazonBrandReport> {
  const scoped: Prisma.CampaignCreatorWhereInput = { AND: [creators, { campaign: { brandId } }] };
  const fromDay = zoneDay(period.from);
  const toDay = zoneDay(period.to);
  const [links, stats] = await Promise.all([
    // Live links, and removed ones that still have numbers.
    db.attributionLink.findMany({
      where: { campaignCreator: scoped, OR: [{ archived: false }, { stats: { some: {} } }] },
      select: { asin: true, adGroupName: true, campaignCreator: { select: { influencerId: true, campaign: { select: { name: true } }, influencer: { select: { name: true } } } } },
    }),
    // Bounded by the period: rows that end on or after its first day and start before the day after its last.
    db.attributionStat.findMany({
      where: { link: { campaignCreator: scoped }, periodStart: { lt: toDay }, periodEnd: { gte: fromDay } },
      select: { ...STAT_SELECT, link: { select: { asin: true, url: true, adGroupName: true, campaignCreator: { select: { influencerId: true } } } } },
    }),
  ]);
  // This brand's Products files for the names on these links, touching the period.
  const influencerByName = new Map<string, string>();
  for (const link of links) if (!influencerByName.has(adGroupKey(link.adGroupName))) influencerByName.set(adGroupKey(link.adGroupName), link.campaignCreator.influencerId);
  const productRows = influencerByName.size
    ? await db.attributionProductStat.findMany({
        where: { brandId, nameKey: { in: [...influencerByName.keys()] }, periodStart: { lt: toDay }, periodEnd: { gte: fromDay } },
        select: { nameKey: true, asin: true, periodStart: true, periodEnd: true, detailPageViews: true, addToCarts: true, purchases: true, productSales: true },
      })
    : [];
  // The days of the period each name's Products files cover: on those days its products come from the files.
  const fileDays = new Map<string, Set<number>>();
  for (const row of productRows) {
    const days = fileDays.get(row.nameKey) ?? new Set<number>();
    for (let day = Math.max(row.periodStart.getTime(), fromDay.getTime()); day <= Math.min(row.periodEnd.getTime(), toDay.getTime() - DAY_MS); day += DAY_MS) days.add(day);
    fileDays.set(row.nameKey, days);
  }
  /** The part of a stat row's days in the period that no Products file of its name covers (1 when none does). */
  const uncoveredShare = (nameKey: string, row: { periodStart: Date; periodEnd: Date }) => {
    const covered = fileDays.get(nameKey);
    if (!covered) return 1;
    let inside = 0;
    let open = 0;
    for (let day = Math.max(row.periodStart.getTime(), fromDay.getTime()); day <= Math.min(row.periodEnd.getTime(), toDay.getTime() - DAY_MS); day += DAY_MS) {
      inside += 1;
      if (!covered.has(day)) open += 1;
    }
    return inside > 0 ? open / inside : 0;
  };
  const asins = [...new Set([...links.map((link) => link.asin), ...productRows.map((row) => row.asin)].filter((asin): asin is string => Boolean(asin)))];
  const products = asins.length ? await db.product.findMany({ where: { brandId, asin: { in: asins } }, orderBy: { sku: "asc" }, select: PRODUCT_LABEL_SELECT }) : [];
  const productByAsin = new Map<string, ProductLabel>();
  for (const product of products) if (product.asin && !productByAsin.has(product.asin.toUpperCase())) productByAsin.set(product.asin.toUpperCase(), product);

  const grouped = groupAttribution(
    stats.map((row) => {
      const influencerId = row.link.campaignCreator.influencerId;
      // On the days a Products file covers, that file's products show instead; the other days stay with the link's
      // product page (or "products not known" for a name-only link), so the table still adds up to the creator's total.
      const productShare = uncoveredShare(adGroupKey(row.link.adGroupName), row);
      const productKey = productShare <= 0 ? null : row.link.url === null && row.link.asin === null ? `${influencerId}|${NAME_ONLY}` : undefined;
      return { ...row, asin: row.link.asin, influencerId, productKey, productShare };
    }),
    fromDay,
    toDay,
    buckets.map((bucket) => ({ from: zoneDay(bucket.from), to: zoneDay(bucket.to) })),
  );

  const people = new Map<string, { influencerId: string; name: string; links: number; campaigns: Set<string> }>();
  const asinOf = new Map<string, string | null>();
  for (const link of links) {
    const { influencerId, influencer, campaign } = link.campaignCreator;
    const row = people.get(influencerId) ?? { influencerId, name: influencer.name, links: 0, campaigns: new Set<string>() };
    row.links += 1;
    row.campaigns.add(campaign.name);
    people.set(influencerId, row);
    asinOf.set(creatorProductKey(influencerId, link.asin), link.asin);
  }
  const creatorRows = [...people.values()]
    .map((row) => ({ influencerId: row.influencerId, name: row.name, links: row.links, campaigns: [...row.campaigns], totals: grouped.byInfluencer.get(row.influencerId) ?? EMPTY_TOTALS }))
    .sort((a, b) => b.totals.productSales - a.totals.productSales || b.totals.clicks - a.totals.clicks || a.name.localeCompare(b.name));
  const fromLinks: AmazonBrandReport["byProduct"] = [...grouped.byInfluencerAsin]
    .filter(([, totals]) => !isAllZero(totals))
    .map(([key, totals]) => {
      const [influencerId, upperAsin] = key.split("|");
      const name = people.get(influencerId)?.name ?? "Creator";
      if (upperAsin === NAME_ONLY) return { influencerId, name, asin: null, product: null, totals, source: "nameOnly" as const };
      const asin = asinOf.get(key) ?? (upperAsin || null);
      return { influencerId, name, asin, product: asin ? (productByAsin.get(asin.toUpperCase()) ?? null) : null, totals, source: "link" as const };
    });
  // Products files: per product bought, spread over their days like any summary.
  const fileSums = new Map<string, { influencerId: string; asin: string; totals: AttributionTotals }>();
  for (const row of productRows) {
    const influencerId = influencerByName.get(row.nameKey);
    const share = shareInside(row, fromDay, toDay);
    if (!influencerId || share <= 0) continue;
    const key = `${influencerId}|${row.asin.toUpperCase()}`;
    const sum = fileSums.get(key) ?? { influencerId, asin: row.asin, totals: { ...EMPTY_TOTALS } };
    sum.totals = addRow(sum.totals, { ...row, clicks: 0, unitsSold: 0, brandReferralBonus: null }, share);
    fileSums.set(key, sum);
  }
  const fromFiles: AmazonBrandReport["byProduct"] = [...fileSums.values()]
    .map((sum) => ({ ...sum, totals: rounded(sum.totals) }))
    .filter((sum) => !isAllZero(sum.totals))
    .map((sum) => ({ influencerId: sum.influencerId, name: people.get(sum.influencerId)?.name ?? "Creator", asin: sum.asin, product: productByAsin.get(sum.asin.toUpperCase()) ?? null, totals: sum.totals, source: "productFile" as const }));
  const byProduct = [...fromLinks, ...fromFiles].sort((a, b) => a.name.localeCompare(b.name) || b.totals.productSales - a.totals.productSales);
  return {
    brandId,
    totals: grouped.totals,
    creators: creatorRows,
    byProduct,
    buckets: buckets.map((bucket, at) => ({ label: bucket.label, unit: bucket.unit, from: bucket.from, ...grouped.buckets[at] })),
  };
}

/** The calendar months (as plain dates, the first day at midnight UTC) that a period touches on the team's clock, the latest twelve at most. */
export function monthsTouching(period: Range): Date[] {
  const first = dayValueInZone(period.from).slice(0, 7);
  const last = dayValueInZone(new Date(period.to.getTime() - 1)).slice(0, 7);
  const months: Date[] = [];
  let cursor = new Date(`${first}-01T00:00:00Z`);
  const end = new Date(`${last}-01T00:00:00Z`);
  for (let guard = 0; cursor <= end && guard < 240; guard += 1) {
    months.push(cursor);
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
  }
  return months.slice(-12);
}

export type AsinUnitsTable = {
  months: Date[];
  /** Months that have a Business Report imported; the others show "not imported" rather than zero. */
  imported: boolean[];
  rows: {
    asin: string;
    sku: string | null;
    product: ProductLabel | null;
    title: string | null;
    units: number[];
    sessions: (number | null)[];
    /** Units Amazon Attribution counted for creator links to this ASIN, per month. */
    linkUnits: number[];
    /** Over the imported months shown. */
    salesUsd: number;
    linkSalesUsd: number;
    share: number | null;
  }[];
  totals: { units: number[]; sales: number[]; sessions: number[]; salesUsd: number; linkSalesUsd: number; share: number | null };
};

/**
 * One brand's Business Report by child ASIN for the calendar months a period touches (the report is
 * monthly, so a whole month shows even for a shorter period), with sessions, and what Amazon
 * Attribution counted for this brand's creator links to the same ASIN in those months.
 */
export async function unitsByAsin(brandId: string, creators: Prisma.CampaignCreatorWhereInput, period: Range): Promise<AsinUnitsTable> {
  const months = monthsTouching(period);
  const first = months[0];
  const lastMonth = months[months.length - 1];
  const after = new Date(Date.UTC(lastMonth.getUTCFullYear(), lastMonth.getUTCMonth() + 1, 1));
  const index = (date: Date) => months.findIndex((month) => month.getUTCFullYear() === date.getUTCFullYear() && month.getUTCMonth() === date.getUTCMonth());

  const [sales, stats] = await Promise.all([
    db.productMonthlySales.findMany({
      where: { brandId, month: { gte: first, lt: after } },
      select: { month: true, childAsin: true, sku: true, title: true, unitsOrdered: true, orderedProductSales: true, sessions: true, product: { select: PRODUCT_LABEL_SELECT } },
    }),
    db.attributionStat.findMany({
      where: { periodStart: { lt: after }, periodEnd: { gte: first }, link: { asin: { not: null }, campaignCreator: { AND: [creators, { campaign: { brandId } }] } } },
      select: { periodStart: true, periodEnd: true, unitsSold: true, productSales: true, link: { select: { asin: true } } },
    }),
  ]);
  const imported = months.map(() => false);
  for (const row of sales) {
    const at = index(row.month);
    if (at >= 0) imported[at] = true;
  }

  type Working = { asin: string; sku: string | null; product: ProductLabel | null; title: string | null; units: number[]; sessions: (number | null)[]; linkUnits: number[]; sales: number[]; linkSales: number[] };
  const rows = new Map<string, Working>();
  const rowFor = (asin: string) => {
    const key = asin.toUpperCase();
    let found = rows.get(key);
    if (!found) {
      found = { asin, sku: null, product: null, title: null, units: months.map(() => 0), sessions: months.map(() => null), linkUnits: months.map(() => 0), sales: months.map(() => 0), linkSales: months.map(() => 0) };
      rows.set(key, found);
    }
    return found;
  };
  for (const row of sales) {
    const at = index(row.month);
    if (at < 0) continue;
    const target = rowFor(row.childAsin);
    target.sku ??= row.product?.sku ?? row.sku;
    target.product ??= row.product;
    target.title ??= row.title;
    target.units[at] += row.unitsOrdered;
    if (row.sessions !== null) target.sessions[at] = (target.sessions[at] ?? 0) + row.sessions;
    target.sales[at] += Number(row.orderedProductSales);
  }
  for (const row of stats) {
    const target = rowFor(row.link.asin!);
    months.forEach((month, at) => {
      const next = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
      const part = shareInside(row, month, next);
      if (part <= 0) return;
      target.linkUnits[at] += row.unitsSold * part;
      target.linkSales[at] += Number(row.productSales) * part;
    });
  }
  // ASINs that only creator links name: their catalogue label, so the row still reads as a product.
  const unlabelled = [...rows.values()].filter((row) => !row.product).map((row) => row.asin);
  if (unlabelled.length) {
    const products = await db.product.findMany({ where: { brandId, asin: { in: unlabelled } }, orderBy: { sku: "asc" }, select: PRODUCT_LABEL_SELECT });
    for (const product of products) {
      const row = rows.get(product.asin!.toUpperCase());
      if (row && !row.product) {
        row.product = product;
        row.sku ??= product.sku;
      }
    }
  }
  return asinTable(months, imported, [...rows.values()]);
}

/** The table from per-month figures: totals and the creator-link share over the imported months only, so both sides compare like with like. */
export function asinTable(months: Date[], imported: boolean[], working: { asin: string; sku: string | null; product: ProductLabel | null; title: string | null; units: number[]; sessions: (number | null)[]; linkUnits: number[]; sales: number[]; linkSales: number[] }[]): AsinUnitsTable {
  const cents = (value: number) => Math.round(value * 100) / 100;
  const overImported = (values: number[]) => cents(values.reduce((sum, value, at) => sum + (imported[at] ? value : 0), 0));
  const list = working
    .map((row) => {
      const salesUsd = overImported(row.sales);
      const linkSalesUsd = overImported(row.linkSales);
      return { row, salesUsd, linkSalesUsd };
    })
    .sort((a, b) => b.row.units.reduce((s, v) => s + v, 0) - a.row.units.reduce((s, v) => s + v, 0) || b.linkSalesUsd - a.linkSalesUsd || a.row.asin.localeCompare(b.row.asin));
  const salesUsd = cents(list.reduce((sum, item) => sum + item.salesUsd, 0));
  const linkSalesUsd = cents(list.reduce((sum, item) => sum + item.linkSalesUsd, 0));
  return {
    months,
    imported,
    rows: list.map(({ row, salesUsd: rowSales, linkSalesUsd: rowLinkSales }) => ({
      asin: row.asin,
      sku: row.sku,
      product: row.product,
      title: row.title,
      units: row.units,
      sessions: row.sessions,
      linkUnits: row.linkUnits.map((value) => Math.round(value)),
      salesUsd: rowSales,
      linkSalesUsd: rowLinkSales,
      share: creatorLinkShare(rowLinkSales, rowSales),
    })),
    totals: {
      units: months.map((_, at) => list.reduce((sum, item) => sum + item.row.units[at], 0)),
      sales: months.map((_, at) => cents(list.reduce((sum, item) => sum + item.row.sales[at], 0))),
      sessions: months.map((_, at) => list.reduce((sum, item) => sum + (item.row.sessions[at] ?? 0), 0)),
      salesUsd,
      linkSalesUsd,
      share: creatorLinkShare(linkSalesUsd, salesUsd),
    },
  };
}
