import { withBase } from "@/lib/base-path";
import { withPrefix } from "@/lib/app-url";
import { cn } from "cn";
import { Download, Mail } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { AutoSubmitSelect } from "@/components/auto-submit-select";
import { Avatar } from "@/components/avatar";
import { PageHeader } from "@/components/panel";
import { PeriodPicker } from "@/components/period-picker";
import { NoAttributionNote, NotCoveredNote, ReportStatus } from "@/components/report-status";
import { ReportTabs } from "@/components/report-tabs";
import { attributionByInfluencer, attributionTotals, conversionRate, monthsTouching } from "@/lib/amazon-stats";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { brandsIn, viewed, withinBrand } from "@/lib/brand-scope";
import { amazonShown, brandsLabel } from "@/lib/brands";
import { contentRate } from "@/lib/creator-card";
import { CONNECTIONS_EXPLAINED, CONNECTIONS_LABEL, type ConnectionsTotals, formatPlainMonth } from "@/lib/creator-connections";
import { connectionsFor } from "@/lib/creator-connections-data";
import { db } from "@/lib/db";
import { openCampaignIn } from "@/lib/due";
import { formatCount, formatDay, formatDollars, formatMonth, formatShortDay } from "@/lib/format";
import { GIFT_VALUE_LABEL } from "@/lib/gift-value";
import { replyRate } from "@/lib/outreach-stats";
import { bucketsFor, FIGURE_LABELS, figuresFor, moneyFor, type MoneyFigures, postsInRangeWhere, previousPeriod, readingFiguresFor, resolvePeriod, type Figures } from "@/lib/performance-stats";
import { displayHandle } from "@/lib/profile-url";
import { withQuery } from "@/lib/query-string";
import { productStatsFor, type ProductStats, variantLabel } from "@/lib/product-stats";
import { attributionCoverage, hasAttribution, linkSalesGap, linkSalesKnown, linkSalesState, partialCoverageNote, reportStatusFor } from "@/lib/report-status";
import { requireUser } from "@/lib/session";
import { kindLabel } from "@/lib/product-kind";
import { trackRecordFor } from "@/lib/track-record";

export const metadata: Metadata = { title: "Performance" };

const TOP = 8;
const TABLE_KEYS: (keyof Figures)[] = ["messages", "replies", "contacted", "agreed", "giftsShipped", "giftsDelivered", "posted", "noContent", "contentRate"];

/** What the trend chart shows per week or month, in the colours of the drop-off chart. */
const TREND_SERIES: { key: keyof Figures; label: string; swatch: string; fill: string }[] = [
  { key: "messages", label: "Messages", swatch: "bg-primary", fill: "fill-primary" },
  { key: "replies", label: "Replies", swatch: "bg-[#2563eb]", fill: "fill-[#2563eb]" },
  { key: "giftsDelivered", label: "Gifts delivered", swatch: "bg-[#d97706]", fill: "fill-[#d97706]" },
  { key: "posted", label: "Creators who posted", swatch: "bg-[#16a34a]", fill: "fill-[#16a34a]" },
];

const percent = (value: number | null) => (value === null ? "–" : `${value}%`);

function show(key: keyof Figures, value: number | null): string {
  if (key === "contentRate") return percent(value);
  return String(value ?? 0);
}

/** Up in green, down in red, the same in grey. Points for the rate, counts for the rest. */
function Delta({ now, before, points = false, money = false, missing = "no earlier period" }: { now: number | null; before: number | null; points?: boolean; money?: boolean; missing?: string }) {
  if (now === null || before === null) return <span className="chip border-transparent bg-surface-2">{missing}</span>;
  const delta = now - before;
  if (delta === 0) return <span className="chip border-transparent bg-surface-2">same vs previous</span>;
  const up = delta > 0;
  return (
    <span className={cn("chip border-transparent", up ? "bg-success-soft text-success-text" : "bg-danger-soft text-danger-text")}>
      {up ? "▲" : "▼"} {money ? "$" : ""}
      {Math.abs(delta).toLocaleString("en-US")}
      {points ? " pts" : ""} vs previous
    </span>
  );
}

/**
 * The performance report: one period (week, month, quarter or custom dates),
 * per brand and campaign, with the previous period beside it, a trend of the
 * period week by week (month by month for a quarter), where creators drop off, the top creators of
 * the period and the week-by-week table. Amazon orders and sales come from the
 * imported Attribution reports (Reports > Amazon sales).
 */
export default async function PerformancePage({ searchParams }: { searchParams: Promise<{ period?: string; from?: string; to?: string; campaign?: string; brand?: string }> }) {
  const user = await requireUser();
  const params = await searchParams;
  // A brand in the link (the weekly email links each brand's own report) narrows the report to that brand.
  // withinBrand is null for a brand outside what the person may see, so the link can never widen the view.
  const narrowed = params.brand ? withinBrand(viewed(user), params.brand) : null;
  const view = narrowed ?? viewed(user);
  const brandParam = narrowed?.brandId ?? undefined;
  // Only worth a note when the link shows less than the sidebar choice would.
  const linkNarrowed = narrowed !== null && viewed(user).brandId !== narrowed.brandId;
  const now = new Date();
  const period = resolvePeriod(params.period, params.from, params.to, now);
  const listCampaigns = () => db.campaign.findMany({ where: openCampaignIn(view), orderBy: { name: "asc" }, select: { id: true, name: true, brandId: true } });
  // A campaign in the link is checked against the list first. Without one the report covers the whole view, so the list loads with everything else.
  const checked = params.campaign ? await listCampaigns() : null;
  const chosen = checked?.find((campaign) => campaign.id === params.campaign) ?? null;
  const where = chosen ? { id: chosen.id } : view.campaigns;
  // The period is always set, so the link always has a "?": the Export button's replace() relies on it.
  const href = (overrides: Record<string, string | undefined>) => withQuery("/reports/performance", { period: period.key, from: params.from, to: params.to, campaign: chosen?.id, brand: brandParam, ...overrides });

  const earlier = previousPeriod(period);
  const messagedIn = (range: { from: Date; to: Date }) => db.message.groupBy({ by: ["campaignCreatorId"], where: { direction: "outbound", sentAt: { gte: range.from, lt: range.to }, campaignCreator: { campaign: where } } });
  // The creators behind the period's posts, with the figures that rank them, and their all-time content rate:
  // collaborations that ended in a post, over those that ended at all. Each step needs the one before, so they run as one chain beside the rest.
  const topCreators = async () => {
    const postsByCreator = await db.post.groupBy({ by: ["campaignCreatorId"], where: { ...postsInRangeWhere(period), campaignCreator: { campaign: where } }, _count: { _all: true }, orderBy: { _count: { campaignCreatorId: "desc" } }, take: TOP * 2 });
    const topLinks = postsByCreator.length
      ? await db.campaignCreator.findMany({
          where: { id: { in: postsByCreator.map((row) => row.campaignCreatorId) } },
          select: {
            id: true,
            lastContactedAt: true,
            influencer: {
              select: { id: true, name: true, amazonTier: true, amazonMonthlyGmvUsd: true, profiles: { select: { handle: true, followers: true, engagementRate: true }, orderBy: { platform: "asc" }, take: 1 } },
            },
          },
        })
      : [];
    const top = postsByCreator
      .map((row) => ({ posts: row._count._all, link: topLinks.find((link) => link.id === row.campaignCreatorId) }))
      .filter((row): row is { posts: number; link: NonNullable<typeof row.link> } => Boolean(row.link))
      .sort((a, b) => b.posts - a.posts || Number(b.link.influencer.amazonMonthlyGmvUsd ?? 0) - Number(a.link.influencer.amazonMonthlyGmvUsd ?? 0))
      .slice(0, TOP);
    return { top, records: await trackRecordFor(top.map((row) => row.link.influencer.id), view) };
  };
  // Amazon figures are per brand: each brand is its own seller account, so the two are never added together.
  const amazonBrands = brandsIn(view).filter((brand) => !chosen || brand.id === chosen.brandId);
  const connectionMonths = monthsTouching(period);
  const amazonFor = (brandId: string) => Promise.all([attributionTotals({ campaign: { ...where, brandId } }, period), attributionTotals({ campaign: { ...where, brandId } }, earlier)]);
  const [campaigns, figures, before, buckets, messagedNow, messagedBefore, reading, readingBefore, amazonByBrand, amazonByCreator, allStatuses, { top, records }, moneyByBrand, productsByBrand, connectionsByBrand, coverageBefore] = await Promise.all([
    checked ?? listCampaigns(),
    figuresFor(period, where),
    figuresFor(earlier, where),
    bucketsFor(period, where),
    messagedIn(period),
    messagedIn(earlier),
    readingFiguresFor(period, where),
    readingFiguresFor(earlier, where),
    // What creator links brought in on Amazon, from the imported Attribution reports.
    Promise.all(amazonBrands.map((brand) => amazonFor(brand.id))),
    // Per brand, so a creator's orders in the two seller accounts are never added together.
    Promise.all(amazonBrands.map((brand) => attributionByInfluencer({ campaign: { ...where, brandId: brand.id } }, period))),
    reportStatusFor(view),
    topCreators(),
    // Gifts and money, brand by brand (never added together).
    Promise.all(amazonBrands.map((brand) => moneyFor(period, where, brand.id, now))),
    // Which products earn content and sales, brand by brand.
    Promise.all(amazonBrands.map((brand) => productStatsFor(period, where, brand.id, now))),
    // Creator Connections from Seller Central (uploaded or typed), by month: every month the period touches, brand by brand, kept apart from Attribution.
    Promise.all(amazonBrands.map((brand) => connectionsFor(brand.id, connectionMonths, chosen ? { id: chosen.id } : null))),
    // Whether any Attribution file reaches the previous period, so a missing file never reads as a change.
    Promise.all(amazonBrands.map((brand) => attributionCoverage(brand.id, earlier))),
  ]);
  // A brand with no Amazon tools (Ridhi, 10 Dec 2026) keeps its gift value and fees, never its Amazon figures.
  const statuses = allStatuses.filter((status) => amazonBrands.some((brand) => brand.id === status.brandId) && amazonShown(status.brandId));
  const amazon = amazonBrands.map((brand, index) => {
    const status = statuses.find((entry) => entry.brandId === brand.id);
    const uploaded = hasAttribution(status);
    const money = moneyByBrand[index];
    // Link sales are shown only for a period an Attribution file reaches: otherwise they are unknown, not $0.
    const state = linkSalesState(uploaded, money.coverage);
    return {
      brand,
      latest: status?.attribution ?? null,
      uploaded,
      known: linkSalesKnown(state),
      gap: linkSalesGap(state),
      partial: partialCoverageNote(money.coverage),
      beforeKnown: coverageBefore[index].covered > 0,
      now: amazonByBrand[index][0],
      before: amazonByBrand[index][1],
      money,
      products: productsByBrand[index],
      connections: connectionsByBrand[index],
      byCreator: amazonByCreator[index],
      tools: amazonShown(brand.id),
    };
  });
  /** The brands whose Amazon figures are shown (every brand except those with no Amazon tools). */
  const amazonRows = amazon.filter((row) => row.tools);
  /** The Amazon columns of Top creators: off in a view of a brand with no Amazon tools. */
  const amazonColumns = amazonShown(view.brandId);
  /** A creator's Amazon orders in this period, brand by brand (never one added figure). */
  const ordersOf = (influencerId: string) =>
    amazonRows.flatMap((row) => {
      const found = row.known ? row.byCreator.get(influencerId) : undefined;
      return found ? [{ brand: row.brand.short, orders: found.purchases }] : [];
    });
  // Reply rate the way the outreach report defines it: replies divided by the creators messaged in the period.
  const replyRateNow = replyRate({ replies: figures.replies, creators: messagedNow.length });
  const replyRateBefore = replyRate({ replies: before.replies, creators: messagedBefore.length });
  const contentRateOf = (influencerId: string): number | null => {
    const record = records.get(influencerId);
    return record ? contentRate(record) : null;
  };

  // "Email to my manager": the headline figures in a plain message the mail app opens.
  const subject = `Creator Setu: ${period.label}${chosen ? `, ${chosen.name}` : ""}`;
  const body = [
    `${brandsLabel(view.brandId, "All brands")} · ${period.label},${formatDay(period.from)} to ${formatDay(new Date(period.to.getTime() - 1))}`,
    "",
    `Messages sent: ${figures.messages} (${before.messages} the period before)`,
    `Replies: ${figures.replies}${replyRateNow !== null ? `, reply rate ${replyRateNow}%` : ""}`,
    `Agreed: ${figures.agreed}`,
    `${FIGURE_LABELS.giftsOrdered}: ${figures.giftsOrdered}, shipped: ${figures.giftsShipped}, delivered: ${figures.giftsDelivered}`,
    `Creators who posted: ${figures.posted}, no content: ${figures.noContent}${figures.contentRate !== null ? `, content rate ${figures.contentRate}%` : ""}`,
    ...amazonRows.map((row) =>
      row.known
        ? `Amazon from creator links${amazonRows.length > 1 ? ` (${row.brand.name})` : ""}: ${row.now.purchases} orders, ${formatDollars(row.now.productSales)} in sales, ${row.now.clicks} clicks${row.partial ? ` (${row.partial.toLowerCase()})` : ""}`
        : `Amazon from creator links${amazonRows.length > 1 ? ` (${row.brand.name})` : ""}: ${(row.gap ?? "").toLowerCase()}`,
    ),
    "",
    `Full report: ${withPrefix(process.env.APP_URL?.trim() ?? "")}${href({})}`,
  ].join("\n");
  const mailto = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

  // Where creators drop off: each step as a share of the first.
  const funnel = [
    { label: "Contacted", value: figures.contacted, color: "bg-[#93c5fd]" },
    { label: "Replied", value: figures.replied, color: "bg-[#60a5fa]" },
    { label: "Agreed", value: figures.agreed, color: "bg-[#3b82f6]" },
    { label: "Gift picked", value: figures.giftPickers, color: "bg-[#2563eb]" },
    { label: "Delivered", value: figures.deliveredCreators, color: "bg-[#d97706]" },
    { label: "Posted", value: figures.posted, color: "bg-[#16a34a]" },
  ];
  const widest = Math.max(1, ...funnel.map((step) => step.value));
  // Each step counts what happened inside the period, so a creator contacted last month and picking a gift now
  // counts only under Gift picked: a later step can be bigger than an earlier one.
  const grows = funnel.some((step, index) => index > 0 && step.value > funnel[index - 1].value);
  let biggestDrop: { from: string; to: string; lost: number } | null = null;
  for (let index = 1; index < funnel.length; index += 1) {
    const lost = funnel[index - 1].value - funnel[index].value;
    if (lost > 0 && (!biggestDrop || lost > biggestDrop.lost)) biggestDrop = { from: funnel[index - 1].label, to: funnel[index].label, lost };
  }

  return (
    <>
      <PageHeader
        title="Reports"
        meta={`${brandsLabel(view.brandId, "All brands")}${chosen ? ` · ${chosen.name}` : ""} · ${period.label} · ${formatShortDay(period.from)} to ${formatDay(new Date(period.to.getTime() - 1))}`}
      >
        <Button asChild variant="outline">
          <a href={withBase(href({}).replace("/reports/performance?", "/reports/performance/export?"))}>
            <Download strokeWidth={2.4} />
            Export CSV
          </a>
        </Button>
        <Button asChild variant="outline">
          <a href={mailto}>
            <Mail strokeWidth={2.4} />
            Email my manager
          </a>
        </Button>
      </PageHeader>
      <ReportTabs current="performance" amazon={amazonShown(view.brandId)} />
      <ReportStatus statuses={statuses} />
      {linkNarrowed ? (
        <p className="mb-3 text-xs text-muted-foreground">
          Showing {brandsLabel(view.brandId)} only, as the link asked.{" "}
          <Link href={href({ brand: undefined })} className="link">
            Show every brand you look at
          </Link>
        </p>
      ) : null}

      <PeriodPicker path="/reports/performance" period={period} from={params.from} to={params.to} keep={{ campaign: chosen?.id, brand: brandParam }}>
        {campaigns.length > 1 ? (
          <form method="get" className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="hidden" name="period" value={period.key} />
            {params.from ? <input type="hidden" name="from" value={params.from} /> : null}
            {params.to ? <input type="hidden" name="to" value={params.to} /> : null}
            {brandParam ? <input type="hidden" name="brand" value={brandParam} /> : null}
            <label htmlFor="report-campaign">Campaign</label>
            <AutoSubmitSelect id="report-campaign" name="campaign" defaultValue={chosen?.id ?? ""} className="h-8 w-auto text-xs font-semibold">
              <option value="">All campaigns</option>
              {campaigns.map((campaign) => (
                <option key={campaign.id} value={campaign.id}>
                  {campaign.name}
                </option>
              ))}
            </AutoSubmitSelect>
          </form>
        ) : null}
      </PeriodPicker>

      <section id="report-tiles" aria-label="Headline figures" className="mb-5 grid grid-cols-2 gap-3 md:gap-4 xl:grid-cols-4">
        <div className="card grid gap-1.5 p-4">
          <p className="label">Messages sent</p>
          <p className="stat-number text-[28px]">{figures.messages}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={figures.messages} before={before.messages} />
            <span>{before.messages} last period</span>
          </div>
        </div>
        <div className="card grid gap-1.5 p-4">
          <p className="label">Reply rate</p>
          <p className="stat-number text-[28px]">{percent(replyRateNow)}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={replyRateNow} before={replyRateBefore} points />
            <span>
              {figures.replies} {figures.replies === 1 ? "reply" : "replies"} from {messagedNow.length} creators messaged
            </span>
          </div>
        </div>
        <div className="card grid gap-1.5 p-4">
          <p className="label">Gifts delivered</p>
          <p className="stat-number text-[28px]">{figures.giftsDelivered}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={figures.giftsDelivered} before={before.giftsDelivered} />
            <span>{figures.giftsShipped} shipped</span>
          </div>
        </div>
        <div className="card grid gap-1.5 p-4">
          <p className="label">Content rate</p>
          <p className="stat-number text-[28px]">{show("contentRate", figures.contentRate)}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={figures.contentRate} before={before.contentRate} points />
            <span>
              {figures.posted} {figures.posted === 1 ? "creator" : "creators"} posted, {figures.noContent} no content
            </span>
          </div>
        </div>
      </section>

      {amazonRows.map((row) =>
        row.known ? (
          <AmazonTiles key={row.brand.id} brandName={amazonRows.length > 1 ? row.brand.name : undefined} now={row.now} before={row.beforeKnown ? row.before : null} partial={row.partial} />
        ) : row.uploaded ? (
          <NotCoveredNote key={row.brand.id} brandName={amazonRows.length > 1 ? row.brand.name : undefined} latest={row.latest} className="card mb-5 p-4 text-sm text-muted-foreground" />
        ) : (
          <NoAttributionNote key={row.brand.id} brandName={amazonRows.length > 1 ? row.brand.name : undefined} className="card mb-5 p-4 text-sm text-muted-foreground" />
        ),
      )}

      {amazon.map((row) => (
        <MoneyRow key={row.brand.id} brandName={amazon.length > 1 ? row.brand.name : undefined} money={row.money} gap={row.gap} partial={row.partial} amazon={row.now} tools={row.tools} />
      ))}

      {amazonRows.map((row) => (
        <ConnectionsBlock key={row.brand.id} brandName={amazonRows.length > 1 ? row.brand.name : undefined} totals={row.connections} months={connectionMonths} giftUsd={row.money.giftValue.usd} campaignChosen={chosen !== null} />
      ))}

      <section aria-label="Rachna's reading of replies" className="mb-5 grid grid-cols-2 gap-3 md:gap-4 xl:grid-cols-3">
        <div className="card grid gap-1.5 p-4">
          <p className="label">Replies read by Rachna</p>
          <p className="stat-number text-[28px]">{reading.repliesRead}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={reading.repliesRead} before={readingBefore.repliesRead} />
            <span>{reading.hot} hot</span>
          </div>
        </div>
        <div className="card grid gap-1.5 p-4">
          <p className="label">AI reply reading matched the team</p>
          <p className="stat-number text-[28px]">{percent(reading.accuracy)}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={reading.accuracy} before={readingBefore.accuracy} points />
            <span>of replies Rachna read</span>
          </div>
        </div>
        <div className="card grid gap-1.5 p-4">
          <p className="label">Hot replies answered in a day</p>
          <p className="stat-number text-[28px]">{percent(reading.hotAnsweredInDay)}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={reading.hotAnsweredInDay} before={readingBefore.hotAnsweredInDay} points />
            <span>of {reading.hot} hot {reading.hot === 1 ? "reply" : "replies"}</span>
          </div>
        </div>
      </section>

      <div className="mb-5 grid gap-5 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <section className="card p-5" aria-labelledby="trend-title">
          <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1">
            <h2 id="trend-title">{buckets[0]?.unit === "month" ? "Trend, month by month" : "Trend, week by week"}</h2>
            <span className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-accent-text">
              {TREND_SERIES.map((series) => (
                <span key={series.key} className="inline-flex items-center gap-1.5">
                  <i aria-hidden className={cn("inline-block size-2.5 rounded-sm", series.swatch)} /> {series.label}
                </span>
              ))}
            </span>
          </div>
          <TrendChart
            points={buckets.map((bucket) => ({
              label: bucket.unit === "week" ? formatShortDay(bucket.from) : formatMonth(bucket.from),
              values: TREND_SERIES.map((series) => bucket.figures[series.key] ?? 0),
            }))}
          />
        </section>

        <section id="report-funnel" className="card flex flex-col p-5" aria-labelledby="funnel-title">
          <h2 id="funnel-title" className="mb-3">
            Where creators drop off
          </h2>
          <ol className="grid gap-2">
            {funnel.map((step) => (
              <li key={step.label} className="grid grid-cols-[88px_minmax(0,1fr)_40px] items-center gap-2.5 text-[13px]">
                <span className="text-accent-text">{step.label}</span>
                <span aria-hidden className="block h-4 overflow-hidden rounded bg-surface-2">
                  <span className={cn("block h-full rounded", step.color)} style={{ width: `${step.value > 0 ? Math.max(3, Math.round((step.value / widest) * 100)) : 0}%` }} />
                </span>
                <span className="text-right font-semibold tabular-nums">{step.value}</span>
              </li>
            ))}
          </ol>
          <p className="mt-auto border-t pt-3 text-xs text-muted-foreground">
            {grows ? "Some creators started earlier, so a later step can be bigger than the one before. " : ""}
            {biggestDrop
              ? `Biggest gap: ${biggestDrop.lost} ${biggestDrop.lost === 1 ? "creator" : "creators"} reached ${biggestDrop.from.toLowerCase()} but not ${biggestDrop.to.toLowerCase()} yet in this period.`
              : grows
                ? ""
                : "Each step counts creators once, by what happened inside the period, so a creator contacted earlier and posting now appears only under Posted."}
          </p>
        </section>
      </div>

      {amazonRows.map((row) => (
        <ProductTable key={row.brand.id} brandName={amazonRows.length > 1 ? row.brand.name : undefined} stats={row.products} gap={row.gap} />
      ))}

      <section className="card mb-5 overflow-hidden" aria-labelledby="top-title">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-3">
          <h2 id="top-title">Top creators in this period</h2>
          <span className="text-xs text-muted-foreground">{amazonColumns ? "by content delivered, then Amazon sales" : "by content delivered"}</span>
          <Link href="/influencers/ranking" className="link ml-auto text-xs">
            Full ranking
          </Link>
        </div>
        {top.length === 0 ? (
          <p className="px-4 py-8 text-center text-muted-foreground">No content recorded in this period yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>#</TableHead>
                <TableHead>Creator</TableHead>
                <TableHead className="text-right">Posts</TableHead>
                <TableHead>Content rate</TableHead>
                <TableHead className="text-right">Followers</TableHead>
                <TableHead className="text-right">Engagement</TableHead>
                {amazonColumns ? <TableHead>Amazon tier</TableHead> : null}
                {amazonColumns ? (
                  <>
                    <TableHead className="text-right" title="The creator&apos;s own monthly Amazon sales, as typed on the creator page">
                      Own Amazon sales / mo
                    </TableHead>
                    <TableHead className="text-right">Amazon orders</TableHead>
                  </>
                ) : null}
                <TableHead>Last contacted</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {top.map((row, index) => {
                const profile = row.link.influencer.profiles[0];
                const gmv = row.link.influencer.amazonMonthlyGmvUsd === null ? null : Number(row.link.influencer.amazonMonthlyGmvUsd);
                const rate = contentRateOf(row.link.influencer.id);
                return (
                  <TableRow key={row.link.id}>
                    <TableCell className="text-muted-foreground">{index + 1}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2.5">
                        <Avatar name={row.link.influencer.name} className="size-7 text-[11px]" />
                        <div className="min-w-0">
                          <Link href={`/influencers/${row.link.influencer.id}`} className="font-semibold hover:text-primary-text">
                            {row.link.influencer.name}
                          </Link>
                          <div className="text-xs text-muted-foreground">{profile ? displayHandle(profile.handle) : ""}</div>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="text-right font-semibold tabular-nums">{row.posts}</TableCell>
                    <TableCell>
                      {rate === null ? <span className="text-muted-foreground">–</span> : <span className={cn("chip border-transparent", rate >= 80 ? "bg-success-soft text-success-text" : rate >= 50 ? "bg-warning-soft text-warning-text" : "bg-danger-soft text-danger-text")}>{rate}%</span>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{typeof profile?.followers === "number" ? formatCount(profile.followers) : "–"}</TableCell>
                    <TableCell className="text-right tabular-nums">{typeof profile?.engagementRate === "number" ? `${profile.engagementRate}%` : "–"}</TableCell>
                    {amazonColumns ? (
                      <>
                        <TableCell>{row.link.influencer.amazonTier ?? <span className="text-muted-foreground">–</span>}</TableCell>
                        <TableCell className="text-right tabular-nums">{gmv === null ? "–" : formatDollars(gmv)}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          <CreatorOrders orders={ordersOf(row.link.influencer.id)} named={amazonRows.length > 1} />
                        </TableCell>
                      </>
                    ) : null}
                    <TableCell className="text-muted-foreground">{formatDay(row.link.lastContactedAt) || "–"}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </section>

      <section className="card overflow-hidden">
        <div className="border-b px-4 py-3">
          <h2>{buckets[0]?.unit === "week" ? "Week by week" : "Month by month"}</h2>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Period</TableHead>
              {TABLE_KEYS.map((key) => (
                <TableHead key={key} className="text-right leading-snug whitespace-normal">
                  {FIGURE_LABELS[key]}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {buckets.map((bucket) => (
              <TableRow key={bucket.label}>
                <TableCell className="font-semibold">{bucket.unit === "week" ? `Week of ${formatShortDay(bucket.from)}` : formatMonth(bucket.from)}</TableCell>
                {TABLE_KEYS.map((key) => (
                  <TableCell key={key} className="text-right tabular-nums">
                    {show(key, bucket.figures[key])}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>
    </>
  );
}

type AmazonFigures = Awaited<ReturnType<typeof attributionTotals>>;

/** What one brand's creator links brought in on Amazon, from its Attribution uploads, against the previous period. */
/** A creator's Amazon orders, one line per brand when more than one is in view (never added together). */
function CreatorOrders({ orders, named }: { orders: { brand: string; orders: number }[]; named: boolean }) {
  if (orders.length === 0) return <span className="text-muted-foreground">–</span>;
  if (!named) return <>{orders[0].orders}</>;
  return (
    <>
      {orders.map((entry) => (
        <span key={entry.brand} className="block whitespace-nowrap">
          {entry.orders} <span className="text-xs text-muted-foreground">{entry.brand}</span>
        </span>
      ))}
    </>
  );
}

function AmazonTiles({ brandName, now, before, partial }: { brandName?: string; now: AmazonFigures; before: AmazonFigures | null; partial: string | null }) {
  const conversionNow = conversionRate(now);
  const conversionBefore = before ? conversionRate(before) : null;
  // No Attribution file reaches the previous period: say so rather than show a change against nothing.
  const noBefore = "no report for the period before";
  return (
    <section aria-label={brandName ? `Amazon from creator links, ${brandName}` : "Amazon from creator links"} className="mb-5">
      {brandName ? <h2 className="mb-2 text-sm">{brandName}: Amazon from creator links</h2> : null}
      <div className="grid grid-cols-2 gap-3 md:gap-4 xl:grid-cols-4">
        <div className="card grid gap-1.5 p-4">
          <p className="label">Amazon orders</p>
          <p className="stat-number text-[28px]">{now.purchases.toLocaleString("en-US")}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={now.purchases} before={before?.purchases ?? null} missing={noBefore} />
            <span>from creator links</span>
          </div>
        </div>
        <div className="card grid gap-1.5 p-4">
          <p className="label">Amazon sales</p>
          <p className="stat-number text-[28px]">{formatDollars(now.productSales)}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={Math.round(now.productSales)} before={before ? Math.round(before.productSales) : null} money missing={noBefore} />
            <span>{now.unitsSold.toLocaleString("en-US")} units</span>
          </div>
        </div>
        <div className="card grid gap-1.5 p-4">
          <p className="label">Link clicks</p>
          <p className="stat-number text-[28px]">{now.clicks.toLocaleString("en-US")}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Delta now={now.clicks} before={before?.clicks ?? null} missing={noBefore} />
            <span>{now.detailPageViews.toLocaleString("en-US")} page views</span>
          </div>
        </div>
        <div className="card grid gap-1.5 p-4">
          <p className="label">Click to order</p>
          <p className="stat-number text-[28px]">{percent(conversionNow)}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {conversionNow === null ? <span className="chip border-transparent bg-surface-2">under 10 clicks</span> : <Delta now={conversionNow} before={conversionBefore} points missing={before ? "no earlier period" : noBefore} />}
            <Link href="/reports/amazon" className="link">
              Amazon sales
            </Link>
          </div>
        </div>
      </div>
      {partial ? <p className="mt-2 text-xs text-muted-foreground">{partial}, so these figures may be low.</p> : null}
    </section>
  );
}

/** "2026-10" -> "Oct 2026". */
const monthName = (key: string) => new Date(`${key}-15T00:00:00Z`).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const monthList = (keys: string[]) => keys.map(monthName).join(", ");

function MoneyTile({ label, value, note }: { label: string; value: string; note: React.ReactNode }) {
  return (
    <div className="card grid content-start gap-1.5 p-4">
      <p className="label">{label}</p>
      <p className="stat-number text-[28px]">{value}</p>
      <p className="text-xs text-muted-foreground">{note}</p>
    </div>
  );
}

/**
 * One brand's "Gifts and money" row: what we gave (at Amazon price, not our cost), the fees we agreed,
 * what creator links sold, the Brand Referral Bonus, sales per dollar gifted (creators with a tag only),
 * and, for whole calendar months in the period, the brand's own Amazon sales from the Business Report.
 */
function MoneyRow({ brandName, money, gap, partial, amazon, tools = true }: { brandName?: string; money: MoneyFigures; gap: string | null; partial: string | null; amazon: AmazonFigures; tools?: boolean }) {
  // gap: why link sales cannot be shown for this period (no file at all, or none reaching it); null when they can.
  const known = gap === null;
  const fromFile = (text: string) => (partial ? `${text} · ${partial.toLowerCase()}` : text);
  const gift = money.giftValue;
  const business = money.business;
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return (
    <section aria-label={brandName ? `Gifts and money, ${brandName}` : "Gifts and money"} className="mb-5">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-sm">{brandName ? `${brandName}: Gifts and money` : "Gifts and money"}</h2>
        <span className="text-xs text-muted-foreground">Gifts count in the period they were shipped. Gift value is the Amazon selling price, not what the products cost us.</span>
      </div>
      <div className="grid grid-cols-2 gap-3 md:gap-4 xl:grid-cols-3">
        <MoneyTile
          label="Gift value"
          value={gift.usd === null ? "–" : formatDollars(gift.usd)}
          note={
            money.gifts === 0
              ? "No gifts shipped in this period"
              : `${plural(money.gifts, "gift", "gifts")} to ${plural(money.creatorsGifted, "creator", "creators")} · ${GIFT_VALUE_LABEL}${gift.currentPrice ? " · older gifts at today's price" : ""}${gift.unpriced > 0 ? ` · ${plural(gift.unpriced, "item has", "items have")} no price` : ""}`
          }
        />
        <MoneyTile
          label="Paid fees"
          value={money.paidFeesUsd === null ? "–" : formatDollars(money.paidFeesUsd)}
          note={money.paidFeesUsd === null ? (money.creatorsGifted === 0 ? "No gifts shipped in this period" : "No agreed fee on file for the creators gifted") : "Agreed fees of the creators gifted in this period"}
        />
        {tools ? (
        <>
        <MoneyTile label="Sales from creator links" value={known ? formatDollars(amazon.productSales) : "–"} note={gap ?? fromFile(`${plural(amazon.purchases, "Amazon order", "Amazon orders")}, from the Attribution report`)} />
        <MoneyTile
          label="Brand Referral Bonus"
          value={known && amazon.brandReferralBonus !== null ? formatDollars(amazon.brandReferralBonus) : "–"}
          note={gap ?? (amazon.brandReferralBonus !== null ? "Amazon's estimate, from the Attribution report" : "Not in the Attribution report for this period")}
        />
        <MoneyTile
          label="Sales per $ gifted"
          value={money.creatorsGifted === 0 ? "–" : money.tagged.creators === 0 ? "no tag yet" : !known || money.tagged.perDollar === null ? "–" : `$${money.tagged.perDollar.toFixed(2)}`}
          note={
            money.creatorsGifted === 0
              ? "No gifts shipped in this period"
              : money.tagged.creators === 0
                ? "None of the creators gifted in this period has an Amazon tracking tag yet"
                : gap !== null
                  ? gap
                  : money.tagged.perDollar === null
                    ? "The gifts of the tagged creators have no price on file"
                    : fromFile(`Link sales for every $1 of gifts, over the ${plural(money.tagged.creators, "gifted creator", "gifted creators")} with a tracking tag (${GIFT_VALUE_LABEL})`)
          }
        />
        <MoneyTile
          label="Brand sales on Amazon"
          value={business.brandSalesUsd === null ? "–" : formatDollars(business.brandSalesUsd)}
          note={
            business.months.length === 0 && business.missing.length === 0 ? (
              "Needs a whole, finished calendar month in the period (the Business Report is monthly)"
            ) : business.brandSalesUsd === null ? (
              <>
                No Business Report uploaded for {monthList(business.missing)}.{" "}
                <Link href="/reports/amazon" className="link">
                  Upload on Amazon sales
                </Link>
              </>
            ) : (
              <>
                {monthList(business.months)}, Business Report
                {business.share !== null
                  ? ` · creator links ${business.share}% (${formatDollars(business.linkSalesUsd)})`
                  : !business.linkCovered
                    ? " · the creator link share needs Attribution reports covering those months in full"
                    : ""}
                {business.missing.length > 0 ? ` · not uploaded yet: ${monthList(business.missing)}` : ""}
              </>
            )
          }
        />
        </>
        ) : null}
      </div>
    </section>
  );
}

/**
 * One brand's Creator Connections figures from Seller Central (uploaded or typed), by month, in their own labelled block.
 * Never added to the Attribution sales above; the commission sits beside the gift value as a cost.
 */
function ConnectionsBlock({ brandName, totals, months, giftUsd, campaignChosen }: { brandName?: string; totals: ConnectionsTotals; months: Date[]; giftUsd: number | null; campaignChosen: boolean }) {
  const title = brandName ? `${brandName}: Creator Connections` : "Creator Connections";
  const monthsText = months.map(formatPlainMonth).join(", ");
  const missing = months.filter((month) => !totals.months.some((entered) => entered.getTime() === month.getTime())).map(formatPlainMonth);
  const money = (value: number | null) => (value === null ? "–" : formatDollars(value));
  const whole = (value: number | null) => (value === null ? "–" : value.toLocaleString("en-US"));
  return (
    <section aria-label={title} className="mb-5">
      <div className="mb-2 grid gap-0.5">
        <h2 className="text-sm">{title}</h2>
        <p className="text-xs font-semibold text-muted-foreground">{CONNECTIONS_LABEL}</p>
      </div>
      {totals.rows === 0 ? (
        <div className="card p-4 text-sm text-muted-foreground">
          Nothing from Seller Central for {monthsText}
          {campaignChosen ? " for creators in this campaign" : ""}.{" "}
          <Link href="/reports/amazon" className="link">
            Upload a Creator Connections download or type a month on Amazon sales
          </Link>{" "}
          (the Creator Connections card).
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:gap-4 xl:grid-cols-4">
            <MoneyTile label="Creator Connections sales" value={money(totals.salesUsd)} note={`${totals.rows === 1 ? "1 creator month" : `${totals.rows} creator months`} from Seller Central · not part of the sales from creator links`} />
            <MoneyTile label="Orders" value={whole(totals.orders)} note="As Seller Central showed them" />
            <MoneyTile label="Clicks" value={whole(totals.clicks)} note="As Seller Central showed them" />
            <MoneyTile label="Commission (a cost)" value={money(totals.commissionUsd)} note={`Paid to creators on these sales · gift value in this period: ${giftUsd === null ? "–" : formatDollars(giftUsd)}`} />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Monthly figures: every month the period touches counts in full ({monthsText}).{missing.length > 0 ? ` Nothing from Seller Central yet for ${missing.join(", ")}.` : ""} {CONNECTIONS_EXPLAINED}
            {campaignChosen ? " With a campaign chosen, only months matched to its creators count." : ""}
          </p>
        </>
      )}
    </section>
  );
}

/**
 * One brand's "By product" table: what was gifted of each product in the period, how many of those creators
 * posted, how fast, the gift value, and what Amazon says the product sold through creator links and overall.
 */
function ProductTable({ brandName, stats, gap }: { brandName?: string; stats: ProductStats; gap: string | null }) {
  const title = brandName ? `${brandName}: By product` : "By product";
  const months = monthList(stats.businessMonths);
  // Nothing to count yet: every month of the period is still running.
  const allRunning = stats.businessMonths.length === 0 && stats.businessMissing.length === 0;
  return (
    <section className="card mb-5 overflow-hidden" aria-label={title}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b px-4 py-3">
        <h2>{title}</h2>
        <span className="text-xs text-muted-foreground">Products in gifts shipped in this period</span>
      </div>
      {stats.rows.length === 0 ? (
        <p className="px-4 py-8 text-center text-muted-foreground">No gifts shipped in this period, so there is nothing to show by product yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Product</TableHead>
              <TableHead className="text-right">Units gifted</TableHead>
              <TableHead className="text-right">Creators gifted</TableHead>
              <TableHead className="text-right leading-snug whitespace-normal">Posted after receiving</TableHead>
              <TableHead className="text-right">Content rate</TableHead>
              <TableHead className="text-right leading-snug whitespace-normal">Days to post (median)</TableHead>
              <TableHead className="text-right leading-snug whitespace-normal">
                Gift value
                <span className="block text-[11px] font-normal text-muted-foreground">{GIFT_VALUE_LABEL}</span>
              </TableHead>
              <TableHead className="text-right leading-snug whitespace-normal">
                Sales from creator links
                <span className="block text-[11px] font-normal text-muted-foreground">links to this product</span>
              </TableHead>
              <TableHead className="text-right leading-snug whitespace-normal">
                Amazon units sold
                <span className="block text-[11px] font-normal text-muted-foreground">Business Report{months ? `, ${months}` : ""}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {stats.rows.map((row) => {
              const variant = variantLabel(row.product);
              return (
                <TableRow key={row.product.id}>
                  <TableCell>
                    <div className="font-semibold">{row.product.sku}</div>
                    <div className="text-xs text-muted-foreground">
                      {kindLabel(row.product.title)}
                      {variant ? ` · ${variant}` : ""}
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{row.unitsGifted}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.creatorsGifted}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.creatorsPosted}</TableCell>
                  <TableCell className="text-right tabular-nums">{percent(row.contentRate)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.medianDaysToPost === null ? <span className="text-muted-foreground">–</span> : `${row.medianDaysToPost} ${row.medianDaysToPost === 1 ? "day" : "days"}`}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.giftValueUsd === null ? <span className="text-muted-foreground">no price</span> : formatDollars(row.giftValueUsd)}
                    {row.currentPrice && row.giftValueUsd !== null ? <span className="block text-[11px] text-muted-foreground">some at today&apos;s price</span> : null}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.linkSales === null ? (
                      <span className="text-muted-foreground">no tagged links</span>
                    ) : gap !== null ? (
                      <span className="text-muted-foreground">{gap === linkSalesGap("not_covered") ? "no report for this period" : "no report yet"}</span>
                    ) : (
                      <>
                        {formatDollars(row.linkSales.salesUsd)}
                        <span className="block text-[11px] text-muted-foreground">{row.linkSales.orders === 1 ? "1 order" : `${row.linkSales.orders} orders`}</span>
                      </>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.product.asin === null ? (
                      <span className="text-muted-foreground">no ASIN</span>
                    ) : row.businessUnits === null ? (
                      <span className="text-muted-foreground">{allRunning ? "month not over" : "not uploaded"}</span>
                    ) : (
                      row.businessUnits.toLocaleString("en-US")
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {stats.rows.length > 0 ? (
        <p className="border-t px-4 py-3 text-xs text-muted-foreground">
          A post does not say which product it shows, so each post counts for every product in that creator&apos;s gift. &quot;Posted after receiving&quot; counts posts up to today that went up on or after the day
          the gift was delivered (or shipped, when no delivery date is on file). Content rate here is creators who posted out of creators gifted this product.
          {stats.businessMissing.length > 0
            ? ` No Business Report uploaded for ${monthList(stats.businessMissing)} yet${stats.businessImported ? `, so Amazon units sold count ${months} only` : ""}.`
            : ""}
          {stats.businessNotOver.length > 0 ? ` ${monthList(stats.businessNotOver)} ${stats.businessNotOver.length === 1 ? "is" : "are"} not over yet, so ${stats.businessNotOver.length === 1 ? "it has" : "they have"} no Business Report.` : ""}{" "}
          <Link href="/reports/amazon" className="link">
            Amazon sales
          </Link>
        </p>
      ) : null}
    </section>
  );
}

/** Grouped bars, one group per week or month of the period, drawn on the server as plain SVG. */
function TrendChart({ points }: { points: { label: string; values: number[] }[] }) {
  const width = 640;
  const height = 220;
  const left = 36;
  const right = 12;
  const top = 14;
  const bottom = 32;
  // Four equal whole-number steps, so the scale reads 0, 2, 4, 6, 8 rather than 0, 1, 3, 4, 5.
  const tickStep = Math.max(1, Math.ceil(Math.max(4, ...points.flatMap((point) => point.values)) / 4));
  const max = tickStep * 4;
  const groupWidth = points.length ? (width - left - right) / points.length : 0;
  const barWidth = Math.max(2, Math.min(18, (groupWidth * 0.8) / TREND_SERIES.length));
  const y = (value: number) => top + (height - top - bottom) * (1 - value / max);
  const ticks = [0, 1, 2, 3, 4].map((index) => index * tickStep);
  // With many groups, label every few so the dates do not run into each other.
  const labelEvery = Math.max(1, Math.ceil(points.length / 8));
  const total = (index: number) => points.reduce((sum, point) => sum + (point.values[index] ?? 0), 0);
  const summary = points.length ? `In this period: ${TREND_SERIES.map((series, index) => `${total(index)} ${series.label.toLowerCase()}`).join(", ")}.` : "No data yet.";

  return (
    <svg role="img" aria-label={summary} viewBox={`0 0 ${width} ${height}`} className="h-auto w-full">
      {ticks.map((tick) => (
        <g key={tick}>
          <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} stroke="#e5e7eb" className="dark:stroke-border" strokeWidth="1" />
          <text x={left - 8} y={y(tick) + 4} textAnchor="end" fontSize="11" fill="#6b7280" className="dark:fill-muted-foreground">
            {tick}
          </text>
        </g>
      ))}
      {points.map((point, index) => {
        const middle = left + groupWidth * (index + 0.5);
        const start = middle - (barWidth * TREND_SERIES.length) / 2;
        return (
          <g key={point.label}>
            {point.values.map((value, series) => (
              <rect key={TREND_SERIES[series].key} x={start + series * barWidth} y={y(value)} width={Math.max(1, barWidth - 1)} height={y(0) - y(value)} rx="1.5" className={TREND_SERIES[series].fill}>
                <title>{`${point.label}: ${value} ${TREND_SERIES[series].label.toLowerCase()}`}</title>
              </rect>
            ))}
            {index % labelEvery === 0 ? (
              <text x={middle} y={height - 10} textAnchor="middle" fontSize="11" fill="#6b7280" className="dark:fill-muted-foreground">
                {point.label}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}
