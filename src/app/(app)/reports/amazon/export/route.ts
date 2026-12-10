import { amazonBrandReport, conversionRate, isAllZero, productLabel, unitsByAsin } from "@/lib/amazon-stats";
import { otherCampaigns } from "@/lib/attribution-names";
import { allowed } from "@/lib/brand-scope";
import { amazonShown, BRANDS, brandName, isBrandId } from "@/lib/brands";
import { csvLine, csvResponse } from "@/lib/csv-out";
import { db } from "@/lib/db";
import { dayValueInZone } from "@/lib/format";
import { bucketRanges, resolvePeriod } from "@/lib/report-period";
import { requireUser } from "@/lib/session";

const money = (value: number | null) => (value === null ? "" : value.toFixed(2));

/**
 * The Amazon sales page as CSV, for ONE brand and one period: the creators, creator by product,
 * the weeks (or months) of the period, and units sold by product variant. Each brand is its own
 * seller account, so a file never holds two; a brand this person does not work on does not exist for them.
 */
export async function GET(request: Request) {
  const user = await requireUser();
  const scope = allowed(user);
  const params = new URL(request.url).searchParams;
  const asked = params.get("brand") ?? scope.brandId ?? user.viewBrand ?? "";
  if (!asked) return new Response(`Choose a brand: ${BRANDS.map((brand) => `/reports/amazon/export?brand=${brand.id}`).join(" or ")}`, { status: 400 });
  const brandScope = isBrandId(asked) && scope.includes(asked) && amazonShown(asked) ? scope : null;
  if (!brandScope) return new Response("Not found", { status: 404 });

  const period = resolvePeriod(params.get("period") ?? "this-month", params.get("from") ?? undefined, params.get("to") ?? undefined);
  const creators = { AND: [brandScope.creators, { campaign: { brandId: asked } }] };
  const [report, units, uploads, others] = await Promise.all([
    amazonBrandReport(asked, creators, period, bucketRanges(period)),
    unitsByAsin(asked, creators, period),
    db.reportImport.count({ where: { brandId: asked, kind: "attribution" } }),
    otherCampaigns(asked, period),
  ]);
  const lastDay = dayValueInZone(new Date(period.to.getTime() - 1));

  const lines = [csvLine([`Amazon sales, ${brandName(asked)}, ${period.label}, ${dayValueInZone(period.from)} to ${lastDay}`]), ""];
  if (uploads === 0) lines.push(csvLine(["No Amazon Attribution report uploaded yet for this brand, so there are no creator link figures."]), "");

  lines.push(csvLine(["Creators on Amazon"]));
  lines.push(csvLine(["Creator", "Campaigns", "Tracking links", "Clicks", "Page views", "Add to cart", "Orders", "Units", "Sales ($)", "Brand Referral Bonus ($)", "Click to order (%)"]));
  for (const row of report.creators) {
    const { totals } = row;
    lines.push(csvLine([row.name, row.campaigns.join(", "), row.links, totals.clicks, totals.detailPageViews, totals.addToCarts, totals.purchases, totals.unitsSold, money(totals.productSales), money(totals.brandReferralBonus), conversionRate(totals) ?? ""]));
  }
  const total = report.totals;
  lines.push(csvLine(["Total", "", report.creators.reduce((sum, row) => sum + row.links, 0), total.clicks, total.detailPageViews, total.addToCarts, total.purchases, total.unitsSold, money(total.productSales), money(total.brandReferralBonus), conversionRate(total) ?? ""]), "");

  // Campaigns marked "not a creator" (ads, other creator tools): shown apart, never part of the creator total above.
  if (others.names.length > 0 && !isAllZero(others.totals)) {
    lines.push(csvLine(["Other Attribution campaigns (ads, other tools), not creator sales"]));
    lines.push(csvLine(["Campaign", "", "", "Clicks", "Page views", "Add to cart", "Orders", "Units", "Sales ($)", "Brand Referral Bonus ($)", ""]));
    for (const row of others.names) {
      const { totals } = row;
      lines.push(csvLine([row.name, "", "", totals.clicks, totals.detailPageViews, totals.addToCarts, totals.purchases, totals.unitsSold, money(totals.productSales), money(totals.brandReferralBonus), ""]));
    }
    const sum = others.totals;
    lines.push(csvLine(["Total, other campaigns", "", "", sum.clicks, sum.detailPageViews, sum.addToCarts, sum.purchases, sum.unitsSold, money(sum.productSales), money(sum.brandReferralBonus), ""]), "");
  }

  lines.push(csvLine(["Creator by product"]));
  lines.push(csvLine(["Creator", "ASIN", "SKU", "Product", "Clicks", "Orders", "Units", "Sales ($)"]));
  for (const row of report.byProduct) {
    // A Products file has no clicks or units; a link saved by name only does not say which products sold.
    const fromFile = row.source === "productFile";
    const product = row.source === "nameOnly" ? "Products not known (upload this campaign's Products file)" : row.asin === null ? "Store page" : row.product ? productLabel(row.product) : "Not in our product list";
    lines.push(csvLine([row.name, row.source === "nameOnly" ? "" : (row.asin ?? "Store page"), row.product?.sku ?? "", product, fromFile ? "" : row.totals.clicks, row.totals.purchases, fromFile ? "" : row.totals.unitsSold, money(row.totals.productSales)]));
  }
  lines.push("");

  const unit = report.buckets[0]?.unit === "month" ? "Month" : "Week starting";
  lines.push(csvLine([`Sales from creator links by ${unit === "Month" ? "month" : "week"}`]));
  lines.push(csvLine([unit, "Orders", "Sales ($)"]));
  for (const bucket of report.buckets) lines.push(csvLine([unit === "Month" ? dayValueInZone(bucket.from).slice(0, 7) : dayValueInZone(bucket.from), bucket.purchases, money(bucket.productSales)]));
  lines.push("");

  const monthKeys = units.months.map((month) => month.toISOString().slice(0, 7));
  lines.push(csvLine(["Units sold by month (Business Report, by child ASIN)"]));
  lines.push(
    csvLine([
      "ASIN",
      "SKU",
      "Product",
      ...monthKeys.map((key, at) => `Units ${key}${units.imported[at] ? "" : " (not uploaded)"}`),
      ...monthKeys.map((key) => `Sessions ${key}`),
      ...monthKeys.map((key) => `Units from creator links ${key}`),
      "Amazon sales ($)",
      "Sales from creator links ($)",
      "Creator-link share (%), not proof of cause",
    ]),
  );
  for (const row of units.rows) {
    lines.push(
      csvLine([
        row.asin,
        row.sku ?? "",
        row.product ? productLabel(row.product) : (row.title ?? ""),
        ...row.units.map((value, at) => (units.imported[at] ? value : "")),
        ...row.sessions.map((value) => value ?? ""),
        ...row.linkUnits,
        money(row.salesUsd),
        money(row.linkSalesUsd),
        row.share ?? "",
      ]),
    );
  }
  lines.push(csvLine(["All products", "", "", ...units.totals.units.map((value, at) => (units.imported[at] ? value : "")), ...units.totals.sessions.map((value, at) => (units.imported[at] ? value : "")), ...monthKeys.map(() => ""), money(units.totals.salesUsd), money(units.totals.linkSalesUsd), units.totals.share ?? ""]));

  return csvResponse(lines, `amazon-sales-${asked}-${period.key === "custom" ? `${dayValueInZone(period.from)}-to-${lastDay}` : period.key}.csv`);
}
