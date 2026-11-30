import { attributionTotals } from "@/lib/amazon-stats";
import { inBatches } from "@/lib/batches";
import { brandsIn, viewed, withinBrand } from "@/lib/brand-scope";
import { csvLine, csvResponse, fileSlug } from "@/lib/csv-out";
import { db } from "@/lib/db";
import { formatMonth, formatShortDay } from "@/lib/format";
import { GIFT_VALUE_LABEL } from "@/lib/gift-value";
import { bucketsFor, FIGURE_LABELS, figuresFor, resolvePeriod, type Figures } from "@/lib/performance-stats";
import { productStatsFor } from "@/lib/product-stats";
import { hasAttribution, reportStatusFor } from "@/lib/report-status";
import { requireUser } from "@/lib/session";

const KEYS = Object.keys(FIGURE_LABELS) as (keyof Figures)[];

/** The headers read like the report page: its labels, then the Amazon figures from the imported Attribution reports. */
const EXPORT_HEADERS = ["Period", ...KEYS.map((key) => FIGURE_LABELS[key]), "Amazon orders", "Amazon units sold", "Amazon sales ($)"];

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
  const amazon = await inBatches([...buckets, period], 4, (range) => attributionTotals({ campaign: where }, range));
  const products = await inBatches(brands, 1, (brand) => productStatsFor(period, where, brand.id));
  const amazonCells = (index: number) => [amazon[index].purchases, amazon[index].unitsSold, amazon[index].productSales.toFixed(2)];
  const lines = [csvLine(EXPORT_HEADERS)];
  buckets.forEach((bucket, index) => {
    const label = bucket.unit === "week" ? `Week of ${formatShortDay(bucket.from)}` : formatMonth(bucket.from);
    lines.push(csvLine([label, ...KEYS.map((key) => bucket.figures[key] ?? ""), ...amazonCells(index)]));
  });
  lines.push(csvLine(["Total", ...KEYS.map((key) => total[key] ?? ""), ...amazonCells(buckets.length)]));

  lines.push("", csvLine(["By product: products in gifts shipped in this period. A post counts for every product in that creator's gift."]), csvLine(PRODUCT_HEADERS));
  brands.forEach((brand, index) => {
    const stats = products[index];
    const uploaded = hasAttribution(statuses.find((status) => status.brandId === brand.id));
    if (stats.rows.length === 0) lines.push(csvLine([brand.name, "No gifts shipped in this period"]));
    for (const row of stats.rows) {
      const linkCells = row.linkSales === null ? ["no tagged links", ""] : !uploaded ? ["no Attribution report uploaded yet", ""] : [row.linkSales.salesUsd.toFixed(2), row.linkSales.orders];
      lines.push(
        csvLine([
          brand.name,
          row.product.sku,
          row.product.title,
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
          row.product.asin === null ? "no ASIN" : row.businessUnits === null ? "Business Report not uploaded" : row.businessUnits,
        ]),
      );
    }
  });
  return csvResponse(lines, `performance-${fileSlug(campaign?.name ?? "all-campaigns")}-${period.key}.csv`);
}
