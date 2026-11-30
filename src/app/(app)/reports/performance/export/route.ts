import { attributionTotals } from "@/lib/amazon-stats";
import { inBatches } from "@/lib/batches";
import { viewed } from "@/lib/brand-scope";
import { csvLine, csvResponse, fileSlug } from "@/lib/csv-out";
import { db } from "@/lib/db";
import { formatMonth, formatShortDay } from "@/lib/format";
import { bucketsFor, FIGURE_LABELS, figuresFor, resolvePeriod, type Figures } from "@/lib/performance-stats";
import { requireUser } from "@/lib/session";

const KEYS = Object.keys(FIGURE_LABELS) as (keyof Figures)[];

/** The headers read like the report page: its labels, then the Amazon figures from the imported Attribution reports. */
const EXPORT_HEADERS = ["Period", ...KEYS.map((key) => FIGURE_LABELS[key]), "Amazon orders", "Amazon units sold", "Amazon sales ($)"];

/** The performance dashboard as CSV: one row per week or month in the period, then the total. */
export async function GET(request: Request) {
  const user = await requireUser();
  const view = viewed(user);
  const params = new URL(request.url).searchParams;
  const period = resolvePeriod(params.get("period") ?? undefined, params.get("from") ?? undefined, params.get("to") ?? undefined);
  const asked = params.get("campaign");
  const campaign = asked ? await db.campaign.findFirst({ where: { id: asked, ...view.campaigns }, select: { id: true, name: true } }) : null;
  if (asked && !campaign) return new Response("Not found", { status: 404 });
  const where = campaign ? { id: campaign.id } : view.campaigns;

  const [buckets, total] = await Promise.all([bucketsFor(period, where), figuresFor(period, where)]);
  const amazon = await inBatches([...buckets, period], 4, (range) => attributionTotals({ campaign: where }, range));
  const amazonCells = (index: number) => [amazon[index].purchases, amazon[index].unitsSold, amazon[index].productSales.toFixed(2)];
  const lines = [csvLine(EXPORT_HEADERS)];
  buckets.forEach((bucket, index) => {
    const label = bucket.unit === "week" ? `Week of ${formatShortDay(bucket.from)}` : formatMonth(bucket.from);
    lines.push(csvLine([label, ...KEYS.map((key) => bucket.figures[key] ?? ""), ...amazonCells(index)]));
  });
  lines.push(csvLine(["Total", ...KEYS.map((key) => total[key] ?? ""), ...amazonCells(buckets.length)]));
  return csvResponse(lines, `performance-${fileSlug(campaign?.name ?? "all-campaigns")}-${period.key}.csv`);
}
