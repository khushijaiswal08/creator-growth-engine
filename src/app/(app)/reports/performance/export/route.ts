import { attributionTotals } from "@/lib/amazon-stats";
import { inBatches } from "@/lib/batches";
import { brandsIn, viewed, withinBrand } from "@/lib/brand-scope";
import { amazonShown } from "@/lib/brands";
import { csvLine, csvResponse, fileSlug } from "@/lib/csv-out";
import { db } from "@/lib/db";
import { formatMonth, formatShortDay } from "@/lib/format";
import { GIFT_VALUE_LABEL } from "@/lib/gift-value";
import { bucketsFor, FIGURE_LABELS, figuresFor, resolvePeriod, type Figures } from "@/lib/performance-stats";
import { productStatsFor } from "@/lib/product-stats";
import { kindLabel } from "@/lib/product-kind";
import { amazonCsvCells, attributionCoverage, hasAttribution, linkSalesGap, linkSalesKnown, linkSalesState, reportStatusFor } from "@/lib/report-status";
import { requireUser } from "@/lib/session";

const KEYS = Object.keys(FIGURE_LABELS) as (keyof Figures)[];

/**
 * The headers read like the report page: its labels, then what creator links brought in on Amazon (the imported
 * Attribution reports), one set of three columns per brand: the two seller accounts are never added together.
 */
function exportHeaders(brands: { name: string }[]): string[] {
  const named = brands.length > 1;
  const amazon = brands.flatMap((brand) => {
    const prefix = named ? `${brand.name}: ` : "";
    return [`${prefix}Orders from creator links`, `${prefix}Units sold from creator links`, `${prefix}Sales from creator links ($)`];
  });
  return ["Period", ...KEYS.map((key) => FIGURE_LABELS[key]), ...amazon];
}

/** The second section: the "By product" table, one row per product, brand by brand (money never added across brands). */
const PRODUCT_HEADERS = [
  "Brand",
  "SKU",
  "Product",
  "Colour",
  "Size",
  "ASIN",
  "Units gifted",
  "Creators gifted",
  "Creators who posted after receiving",
  "Content rate (%)",
  "Median days from delivery to post",
  `Gift value ($, ${GIFT_VALUE_LABEL})`,
  "Sales from creator links to this product ($)",
  "Orders from creator links to this product",
  "Amazon units sold (Business Report)",
];

/** The performance dashboard as CSV: one row per week or month in the period, then the total, then the products gifted in the period. */
export async function GET(request: Request) {
  const user = await requireUser();
  const params = new URL(request.url).searchParams;
  // The same narrowing as the page: a brand in the link narrows to it, and never widens what the person may see.
  const asBrand = params.get("brand");
  const view = (asBrand ? withinBrand(viewed(user), asBrand) : null) ?? viewed(user);
  const period = resolvePeriod(params.get("period") ?? undefined, params.get("from") ?? undefined, params.get("to") ?? undefined);
  const asked = params.get("campaign");
  const campaign = asked ? await db.campaign.findFirst({ where: { id: asked, ...view.campaigns }, select: { id: true, name: true, brandId: true } }) : null;
  if (asked && !campaign) return new Response("Not found", { status: 404 });
  const where = campaign ? { id: campaign.id } : view.campaigns;
  const brands = brandsIn(view).filter((brand) => !campaign || brand.id === campaign.brandId);

  const [buckets, total, statuses] = await Promise.all([bucketsFor(period, where), figuresFor(period, where), reportStatusFor(view)]);
  // Each brand on its own (its own campaigns, its own files), for every week or month and for the whole period.
  const ranges = [...buckets, period];
  // Amazon columns only for brands with Amazon tools (not Ridhi, 10 Dec 2026).
  const toolBrands = brands.filter((brand) => amazonShown(brand.id));
  const pairs = ranges.flatMap((range) => toolBrands.map((brand) => ({ range, brand })));
  const amazon = await inBatches(pairs, 4, async ({ range, brand }) => {
    const [totals, coverage] = await Promise.all([attributionTotals({ campaign: { ...where, brandId: brand.id } }, range), attributionCoverage(brand.id, range)]);
    const uploaded = hasAttribution(statuses.find((status) => status.brandId === brand.id));
    return amazonCsvCells(linkSalesState(uploaded, coverage), totals);
  });
  const products = await inBatches(brands, 1, (brand) => productStatsFor(period, where, brand.id));
  const periodState = await inBatches(brands, 2, async (brand) => linkSalesState(hasAttribution(statuses.find((status) => status.brandId === brand.id)), await attributionCoverage(brand.id, period)));
  const amazonCells = (index: number) => amazon.slice(index * toolBrands.length, (index + 1) * toolBrands.length).flat();
  const lines = [csvLine(exportHeaders(toolBrands))];
  buckets.forEach((bucket, index) => {
    const label = bucket.unit === "week" ? `Week of ${formatShortDay(bucket.from)}` : formatMonth(bucket.from);
    lines.push(csvLine([label, ...KEYS.map((key) => bucket.figures[key] ?? ""), ...amazonCells(index)]));
  });
  lines.push(csvLine(["Total", ...KEYS.map((key) => total[key] ?? ""), ...amazonCells(buckets.length)]));

  lines.push("", csvLine(["By product: products in gifts shipped in this period. A post counts for every product in that creator's gift."]), csvLine(PRODUCT_HEADERS));
  brands.forEach((brand, index) => {
    const stats = products[index];
    const state = periodState[index];
    if (stats.rows.length === 0) lines.push(csvLine([brand.name, "No gifts shipped in this period"]));
    else if (amazonShown(brand.id) && (stats.businessMissing.length > 0 || stats.businessNotOver.length > 0))
      lines.push(
        csvLine([
          brand.name,
          `Amazon units sold count ${stats.businessMonths.length > 0 ? stats.businessMonths.join(", ") : "no month"}${stats.businessMissing.length > 0 ? `; Business Report not uploaded for ${stats.businessMissing.join(", ")}` : ""}${stats.businessNotOver.length > 0 ? `; not over yet: ${stats.businessNotOver.join(", ")}` : ""}`,
        ]),
      );
    for (const row of stats.rows) {
      const tools = amazonShown(brand.id);
      const linkCells = !tools ? ["", ""] : row.linkSales === null ? ["no tagged links", ""] : !linkSalesKnown(state) ? [linkSalesGap(state) ?? "", ""] : [row.linkSales.salesUsd.toFixed(2), row.linkSales.orders];
      lines.push(
        csvLine([
          brand.name,
          row.product.sku,
          kindLabel(row.product.title),
          row.product.color,
          row.product.size,
          row.product.asin,
          row.unitsGifted,
          row.creatorsGifted,
          row.creatorsPosted,
          row.contentRate,
          row.medianDaysToPost,
          row.giftValueUsd === null ? "no price" : row.giftValueUsd.toFixed(2),
          ...linkCells,
          !tools ? "" : row.product.asin === null ? "no ASIN" : row.businessUnits === null ? (stats.businessMonths.length === 0 && stats.businessMissing.length === 0 ? "month not over yet" : "Business Report not uploaded") : row.businessUnits,
        ]),
      );
    }
  });
  return csvResponse(lines, `performance-${fileSlug(campaign?.name ?? "all-campaigns")}-${period.key}.csv`);
}
