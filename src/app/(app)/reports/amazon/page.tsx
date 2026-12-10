import { withBase } from "@/lib/base-path";
import { cn } from "cn";
import { Download } from "lucide-react";
import type { Metadata } from "next";
import { Avatar } from "@/components/avatar";
import { AttributionUpload, BusinessUpload, RemoveUploadButton } from "@/components/amazon-upload";
import { AttributionNames } from "@/components/attribution-names";
import { CreatorName } from "@/components/creator-card";
import { ConnectionsMonthForm } from "@/components/creator-connections-form";
import { ConnectionsNamesToLink, ConnectionsUpload } from "@/components/creator-connections-upload";
import { EmptyRow, PageHeader } from "@/components/panel";
import { PeriodPicker } from "@/components/period-picker";
import { NO_ATTRIBUTION_TEXT, NotCoveredNote, ReportStatus } from "@/components/report-status";
import { ReportTabs } from "@/components/report-tabs";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { type AmazonBrandReport, amazonBrandReport, type AsinUnitsTable, type AttributionTotals, attributionTotals, conversionRate, isAllZero, productLabel, unitsByAsin } from "@/lib/amazon-stats";
import { type BrandNames, brandNames, type OtherCampaigns, otherCampaigns, productFileOptions } from "@/lib/attribution-names";
import { allowed, brandsIn, viewed, withinBrand } from "@/lib/brand-scope";
import { amazonShown, BRANDS, brandName, brandsLabel } from "@/lib/brands";
import { redirect } from "next/navigation";
import { CONNECTIONS_EXPLAINED, CONNECTIONS_LABEL, formatPlainMonth } from "@/lib/creator-connections";
import { type ConnectionsCampaignRow, type ConnectionsRow, type ContentLinkRow, connectionsCampaigns, markedNotOurs, namesToLink, recentConnectionsRows, recentContentLinks } from "@/lib/creator-connections-data";
import { CONTENT_KIND_LABEL } from "@/lib/creator-connections-file";
import { db } from "@/lib/db";
import { formatDateTime, formatDay, formatDollars, formatMonth, formatShortDay, isoDay } from "@/lib/format";
import { withQuery } from "@/lib/query-string";
import { bucketRanges, previousPeriod, resolvePeriod } from "@/lib/report-period";
import { attributionCoverage, type BrandDataStatus, hasAttribution, linkSalesState, partialCoverageNote, reportStatusFor } from "@/lib/report-status";
import { requireUser } from "@/lib/session";

export const metadata: Metadata = { title: "Amazon sales" };

const IMPORTS_SHOWN = 6;
/** Creators with tags but nothing counted are folded into one line; this many names are shown in it. */
const QUIET_NAMES_SHOWN = 8;

// Business Report months are stored as plain dates (the first day at midnight UTC), so they are read in UTC.
const monthLabel = (date: Date) => date.toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const count = (value: number) => value.toLocaleString("en-US");
const plural = (value: number, one: string, many: string) => `${count(value)} ${value === 1 ? one : many}`;

/** Up in green, down in red, the same in grey: this period against the one just before it. */
function Delta({ now, before, money = false, nothingBefore = false, noReportBefore = false }: { now: number; before: number; money?: boolean; nothingBefore?: boolean; noReportBefore?: boolean }) {
  // No file reaches the period before: its sales are unknown, so there is no change to show.
  if (noReportBefore) return <span className="chip border-transparent bg-surface-2">no report for the period before</span>;
  // No clicks or orders at all the period before: say so rather than "up by everything".
  if (nothingBefore) return <span className="chip border-transparent bg-surface-2">nothing counted the period before</span>;
  const delta = Math.round(now) - Math.round(before);
  if (delta === 0) return <span className="chip border-transparent bg-surface-2">same vs previous</span>;
  const up = delta > 0;
  return (
    <span className={cn("chip border-transparent", up ? "bg-success-soft text-success-text" : "bg-danger-soft text-danger-text")}>
      {up ? "▲" : "▼"} {money ? "$" : ""}
      {count(Math.abs(delta))} vs previous
    </span>
  );
}

/**
 * What Amazon says the creators brought in, from the two files the team
 * uploads: the Attribution report (clicks, orders and sales per creator link)
 * and the monthly Business Report (units sold per product). Both are per
 * brand, since each brand is its own seller account, so every figure below
 * is shown brand by brand and never added across the two.
 */
export default async function AmazonReportPage({ searchParams }: { searchParams: Promise<{ period?: string; from?: string; to?: string }> }) {
  const user = await requireUser();
  const view = viewed(user);
  const params = await searchParams;
  const now = new Date();
  // Attribution files come in by month, so this month is the useful first view.
  const period = resolvePeriod(params.period ?? "this-month", params.from, params.to, now);
  const earlier = previousPeriod(period);
  const buckets = bucketRanges(period);
  // Brands with no Amazon tools (Ridhi, 10 Dec 2026) have no Amazon sales page; a Ridhi-only view goes to Performance.
  const brands = brandsIn(view).filter((brand) => amazonShown(brand.id));
  if (brands.length === 0) redirect("/reports/performance");
  const brandIds = brands.map((brand) => brand.id);
  // Someone with one brand imports for it; someone with more than one picks.
  const uploadBrands = (user.brandId ? BRANDS.filter((brand) => brand.id === user.brandId) : BRANDS).map((brand) => ({ id: brand.id, name: brand.name }));

  const [statuses, imports, perBrand, connections, productOptions, contentLinks, toLink, ccCampaigns] = await Promise.all([
    reportStatusFor(view),
    db.reportImport.findMany({ where: { brandId: { in: brandIds } }, orderBy: { createdAt: "desc" }, take: IMPORTS_SHOWN, select: { id: true, brandId: true, kind: true, level: true, noDataRows: true, periodStart: true, periodEnd: true, rows: true, matched: true, createdAt: true, importedBy: { select: { name: true } } } }),
    Promise.all(
      brands.map(async (brand) => {
        const creators = withinBrand(view, brand.id)?.creators ?? { id: { in: [] } };
        const [report, before, units, coverage, coverageBefore, names, others] = await Promise.all([
          amazonBrandReport(brand.id, creators, period, buckets),
          attributionTotals(creators, earlier),
          unitsByAsin(brand.id, creators, period),
          // How much of this period, and of the one before, this brand's Attribution files reach.
          attributionCoverage(brand.id, period),
          attributionCoverage(brand.id, earlier),
          // Names in the uploads no creator link uses yet, and the campaigns marked "not a creator".
          brandNames(brand.id, creators),
          otherCampaigns(brand.id, period),
        ]);
        return { brand, report, before, units, coverage, coverageBefore, names, others };
      }),
    ),
    // Creator Connections months (uploaded or typed), newest first.
    recentConnectionsRows(brandIds),
    // Per brand the person may upload for: the campaigns a Products file can belong to.
    Promise.all(uploadBrands.map(async (brand) => [brand.id, await productFileOptions(brand.id, withinBrand(allowed(user), brand.id)?.creators ?? { id: { in: [] } })] as const)).then((entries) => Object.fromEntries(entries)),
    // Creator Connections content links from the uploads, newest first.
    recentContentLinks(brandIds),
    // Amazon names in the Creator Connections uploads not linked to a creator yet, brand by brand, with look-alike creators.
    Promise.all(brands.map(async (brand) => ({ brand, marked: await markedNotOurs(brand.id), ...(await namesToLink(brand.id, withinBrand(view, brand.id)?.influencers ?? { id: { in: [] } })) }))),
    // Creator Connections campaigns in the uploads, with their totals.
    connectionsCampaigns(brandIds),
  ]);
  const named = brands.length > 1;
  // Brands whose uploads this person may change (the remove action checks this again).
  const removable = new Set<string>(brandsIn(allowed(user)).map((brand) => brand.id));
  const namesList = toLink.flatMap(({ brand, names }) => names.map((entry) => ({ ...entry, brandName: named ? brand.name : null })));
  const namesTotal = toLink.reduce((sum, entry) => sum + entry.total, 0);
  const markedList = toLink.flatMap(({ brand, marked }) => marked.map((amazonCreatorName) => ({ brandId: brand.id, brandName: named ? brand.name : null, amazonCreatorName })));
  const linkCount = perBrand.reduce((sum, row) => sum + row.report.creators.length, 0);
  const exportHref = (brandId: string) => withQuery("/reports/amazon/export", { brand: brandId, period: period.key, from: params.from, to: params.to });

  return (
    <>
      <PageHeader
        title="Amazon sales"
        meta={`${brandsLabel(view.brandId, "All brands")} · ${period.label} · ${formatShortDay(period.from)} to ${formatDay(new Date(period.to.getTime() - 1))} · ${plural(linkCount, "creator", "creators")} with a tracking link`}
      >
        {/* One file per brand: the two seller accounts never share a file. */}
        {brands.map((brand) => (
          <Button key={brand.id} asChild variant="outline">
            <a href={withBase(exportHref(brand.id))}>
              <Download strokeWidth={2.4} />
              {named ? `Export ${brand.short} CSV` : "Export CSV"}
            </a>
          </Button>
        ))}
      </PageHeader>
      <ReportTabs current="amazon" amazon />
      <ReportStatus statuses={statuses} />

      <div className="mb-6 grid gap-5 lg:grid-cols-2">
        <section className="card p-5" aria-labelledby="aa-title">
          <h2 id="aa-title">Attribution report</h2>
          {/* Needs verification: where these tabs sit in the Amazon Ads console, taken from the files the Amazon team sent in December 2026, not from Amazon's own guide. The visible text says "in our files from the Amazon team" and "may look different" until someone checks it in the console. */}
          <div className="mt-1 mb-4 grid gap-1.5 text-sm text-muted-foreground">
            <p>Choose below what you downloaded from Amazon Attribution (CSV; the Amazon team can send these too):</p>
            <ol className="ml-5 list-decimal">
              <li>
                <span className="font-semibold text-foreground">Campaigns, or one campaign&apos;s ad groups</span>: the Campaigns list (every campaign, one row each, best for the team&apos;s one-campaign-per-creator names), or the Ad groups list inside one campaign. No dates in the file: you type the dates that were picked in Amazon, and for ad groups you say which campaign.
              </li>
              <li>
                <span className="font-semibold text-foreground">Products in one campaign</span>: the Products list inside one campaign, what each product sold. No dates in the file: you type them and say which campaign.
              </li>
              <li>
                <span className="font-semibold text-foreground">Daily Campaign report</span>: a report with its own Date column, so there are no dates to type.
              </li>
            </ol>
            <p>In our files from the Amazon team these were the Campaigns tab and, after opening a campaign, its Ad groups and Products tabs. Amazon&apos;s screens may look different: if you cannot find a download, ask the Amazon team.</p>
            <p>Each row finds its creator by the name saved on their link (campaign or ad group name).</p>
          </div>
          <AttributionUpload brands={uploadBrands} productOptions={productOptions} />
        </section>
        <section className="card p-5" aria-labelledby="br-title">
          <h2 id="br-title">Business Report</h2>
          <p className="mt-1 mb-4 text-sm text-muted-foreground">Seller Central › Reports › Business Reports › Detail Page Sales and Traffic by Child Item, one month at a time. Uploading a month again replaces it.</p>
          <BusinessUpload brands={uploadBrands} />
        </section>
        <section className="card overflow-hidden lg:col-span-2" aria-labelledby="cc-title">
          <div className="grid gap-x-6 gap-y-4 p-5 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
            <div className="grid content-start gap-6">
              <div>
                <h2 id="cc-title">Creator Connections (from Seller Central)</h2>
                <h3 className="mt-3 text-sm">Upload a Creator Connections download</h3>
                <p className="mt-1 mb-3 text-sm text-muted-foreground">
                  Seller Central › Creator Connections: download the performance report (sales by day) or the content report (creators&apos; links), CSV. If it comes as a .zip, unzip it first. The portal sees which one it is. Uploading the same days again replaces them.
                </p>
                <ConnectionsUpload brands={uploadBrands} />
              </div>
              <div className="border-t pt-5">
                <h3 className="text-sm">Or type one month by hand</h3>
                <p className="mt-1 mb-4 text-sm text-muted-foreground">One creator&apos;s month at a time. Typing the same month and name again replaces it. A month from an uploaded file changes only with a new upload.</p>
                <ConnectionsMonthForm brands={uploadBrands} />
              </div>
            </div>
            <div className="grid min-w-0 content-start gap-6">
              <ConnectionsCampaigns rows={ccCampaigns} named={named} />
              <ConnectionsTable rows={connections} named={named} />
              <ConnectionsNamesToLink names={namesList} total={namesTotal} marked={markedList} editable={[...removable]} />
              <ContentLinksList links={contentLinks.rows} total={contentLinks.total} named={named} />
            </div>
          </div>
        </section>
      </div>

      <PeriodPicker path="/reports/amazon" period={period} from={params.from} to={params.to} />

      {perBrand.map(({ brand, report, before, units, coverage, coverageBefore, names, others }) => (
        <BrandSection
          key={brand.id}
          brandName={named ? brand.name : undefined}
          names={names}
          others={others}
          report={report}
          before={before}
          units={units}
          status={statuses.find((status) => status.brandId === brand.id)}
          coverage={coverage}
          beforeCovered={coverageBefore.covered > 0}
        />
      ))}

      <section className="card overflow-hidden" aria-labelledby="imports-title">
        <div className="border-b px-5 py-4">
          <h2 id="imports-title">Recent imports</h2>
        </div>
        {imports.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-muted-foreground">Nothing imported yet.</p>
        ) : (
          <ul className="divide-y">
            {imports.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3 text-sm">
                <span className="font-bold">{importLabel(entry.kind, entry.level)}</span>
                <span className="text-muted-foreground">
                  {entry.kind === "connections_content"
                    ? `${brandName(entry.brandId)} · ${entry.rows} ${entry.rows === 1 ? "link" : "links"}, ${entry.matched} from linked creators`
                    : `${brandName(entry.brandId)} · ${isoDay(entry.periodStart)} to ${isoDay(entry.periodEnd)} · ${entry.matched} of ${entry.rows} ${entry.kind === "attribution_products" ? "products in our list" : entry.kind === "connections" ? "rows from linked creators" : "rows matched"}`}
                  {entry.noDataRows ? ` · ${entry.noDataRows} with no data` : ""}
                </span>
                <span className="ml-auto text-xs text-muted-foreground">
                  {entry.importedBy.name}, {formatDateTime(entry.createdAt)}
                </span>
                {/* An Attribution upload with wrong dates or under the wrong choice can be taken back out (the person confirms). */}
                {entry.kind !== "business" && removable.has(entry.brandId) ? (
                  <RemoveUploadButton importId={entry.id} label={entry.kind === "connections_content" ? `this ${importLabel(entry.kind, entry.level)} upload (links no other upload has)` : `this ${importLabel(entry.kind, entry.level)} upload (${isoDay(entry.periodStart)} to ${isoDay(entry.periodEnd)})`} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** What a Recent imports line calls the file. */
function importLabel(kind: string, level: string | null): string {
  if (kind === "business") return "Business Report";
  if (kind === "connections") return "Creator Connections, performance";
  if (kind === "connections_content") return "Creator Connections, content links";
  if (kind === "attribution_products") return "Attribution, products in one campaign";
  if (level === "campaign") return "Attribution, campaigns";
  if (level === "adGroup") return "Attribution, ad groups";
  return "Attribution";
}

/** One brand's figures: the headline with the change against the previous period, then the four tables. */
function BrandSection({
  brandName: name,
  names,
  others,
  report,
  before,
  units,
  status,
  coverage,
  beforeCovered,
}: {
  brandName?: string;
  names: BrandNames;
  others: OtherCampaigns;
  report: AmazonBrandReport;
  before: AttributionTotals;
  units: AsinUnitsTable;
  status: BrandDataStatus | undefined;
  coverage: { covered: number; days: number };
  beforeCovered: boolean;
}) {
  const title = (text: string) => (name ? `${name}: ${text}` : text);
  const { totals } = report;
  const conversion = conversionRate(totals);
  const uploaded = hasAttribution(status);
  // Files exist but none reaches this period: its sales are unknown, not $0.
  const state = linkSalesState(uploaded, coverage);
  const partial = partialCoverageNote(coverage);
  const noReportBefore = !beforeCovered;
  const nothingBefore = isAllZero(before);
  return (
    <div className="mb-8">
      {name ? <h2 className="mb-3 text-lg">{name}</h2> : null}
      {!uploaded ? (
        <div className="card mb-6 p-5 text-sm text-muted-foreground">
          {NO_ATTRIBUTION_TEXT}.{" "}
          {report.creators.length > 0 ? `${plural(report.creators.length, "creator already has", "creators already have")} a tracking link.` : "No creator has a tracking link yet: open a creator and add their Amazon tracking link first."}
        </div>
      ) : state === "not_covered" ? (
        <NotCoveredNote latest={status?.attribution ?? null} className="card mb-6 p-5 text-sm text-muted-foreground" />
      ) : (
        <>
          {partial ? <p className="mb-2 text-xs text-muted-foreground">{partial}, so the figures below may be low.</p> : null}
          <section aria-label={title("Headline figures")} className="mb-5 grid grid-cols-2 gap-3 md:gap-4 xl:grid-cols-4">
            <div className="card grid content-start gap-1.5 p-4">
              <p className="label">Sales from creator links</p>
              <p className="stat-number text-[28px]">{formatDollars(totals.productSales)}</p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Delta now={totals.productSales} before={before.productSales} money nothingBefore={nothingBefore} noReportBefore={noReportBefore} />
              </div>
            </div>
            <div className="card grid content-start gap-1.5 p-4">
              <p className="label">Orders</p>
              <p className="stat-number text-[28px]">{count(totals.purchases)}</p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Delta now={totals.purchases} before={before.purchases} nothingBefore={nothingBefore} noReportBefore={noReportBefore} />
                <span>{plural(totals.unitsSold, "unit", "units")}</span>
              </div>
            </div>
            <div className="card grid content-start gap-1.5 p-4">
              <p className="label">Link clicks</p>
              <p className="stat-number text-[28px]">{count(totals.clicks)}</p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Delta now={totals.clicks} before={before.clicks} nothingBefore={nothingBefore} noReportBefore={noReportBefore} />
                <span>{conversion === null ? "click to order: under 10 clicks" : `${conversion}% click to order`}</span>
              </div>
            </div>
            <div className="card grid content-start gap-1.5 p-4">
              <p className="label">Brand Referral Bonus</p>
              <p className="stat-number text-[28px]">{totals.brandReferralBonus === null ? "–" : formatDollars(totals.brandReferralBonus)}</p>
              <p className="text-xs text-muted-foreground">{totals.brandReferralBonus === null ? "Not in the Attribution report for this period" : "Amazon's estimate, from the Attribution report"}</p>
            </div>
          </section>

          <SalesChart title={title("Sales and orders by week")} buckets={report.buckets} />
          <CreatorsTable title={title("Creators on Amazon")} report={report} />
          <OtherCampaignsTable title={title("Other Attribution campaigns (ads, other tools)")} others={others} creatorSales={totals.productSales} />
          <ByProductTable title={title("Creator by product")} report={report} />
        </>
      )}
      <AttributionNames brandId={report.brandId} title={title("Attribution names not matched to a creator")} unmatched={names.unmatched} marked={names.notCreator.map((mark) => mark.name)} />
      <UnitsTable title={title("Units sold by month")} units={units} />
    </div>
  );
}

function CreatorsTable({ title, report }: { title: string; report: AmazonBrandReport }) {
  const active = report.creators.filter((row) => !isAllZero(row.totals));
  const quiet = report.creators.filter((row) => isAllZero(row.totals));
  return (
    <section className="card mb-6 overflow-hidden" aria-label={title}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-5 py-4">
        <h2>{title}</h2>
        <span className="text-sm text-muted-foreground">
          {count(report.totals.clicks)} clicks · {count(report.totals.purchases)} orders · {formatDollars(report.totals.productSales)}
        </span>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Creator</TableHead>
            <TableHead className="text-right">Clicks</TableHead>
            <TableHead className="text-right">Page views</TableHead>
            <TableHead className="text-right">Add to cart</TableHead>
            <TableHead className="text-right">Orders</TableHead>
            <TableHead className="text-right">Units</TableHead>
            <TableHead className="text-right">Sales</TableHead>
            <TableHead className="text-right">Brand Referral Bonus</TableHead>
            <TableHead className="text-right">Click to order</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.creators.length === 0 ? (
            <EmptyRow colSpan={9}>No tracking links yet. Open a creator, add their Amazon tracking link, then import the Attribution report above.</EmptyRow>
          ) : (
            <>
              {active.map((row) => {
                const conversion = conversionRate(row.totals);
                return (
                  <TableRow key={row.influencerId}>
                    <TableCell>
                      <div className="flex items-center gap-2.5">
                        <Avatar name={row.name} className="size-8 text-[11px]" />
                        <div className="min-w-0">
                          <CreatorName id={row.influencerId} name={row.name} className="font-bold text-foreground hover:text-primary-text" />
                          <div className="truncate text-xs text-muted-foreground">
                            {row.campaigns.join(", ")}
                            {row.links > 1 ? ` · ${row.links} links` : ""}
                          </div>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{count(row.totals.clicks)}</TableCell>
                    <TableCell className="text-right tabular-nums">{count(row.totals.detailPageViews)}</TableCell>
                    <TableCell className="text-right tabular-nums">{count(row.totals.addToCarts)}</TableCell>
                    <TableCell className="text-right font-bold tabular-nums">{count(row.totals.purchases)}</TableCell>
                    <TableCell className="text-right tabular-nums">{count(row.totals.unitsSold)}</TableCell>
                    <TableCell className="text-right font-bold tabular-nums">{formatDollars(row.totals.productSales)}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.totals.brandReferralBonus === null ? <span className="text-muted-foreground">–</span> : formatDollars(row.totals.brandReferralBonus)}</TableCell>
                    <TableCell className="text-right tabular-nums" title={conversion === null ? "Under 10 clicks: too few to read" : undefined}>
                      {conversion === null ? <span className="text-muted-foreground">–</span> : `${conversion}%`}
                    </TableCell>
                  </TableRow>
                );
              })}
              {quiet.length > 0 ? (
                <TableRow>
                  <TableCell colSpan={9} className="text-sm text-muted-foreground">
                    <span className="font-semibold text-foreground">{plural(quiet.length, "creator has a tag", "creators have tags")} but no clicks yet</span>
                    {": "}
                    {quiet.slice(0, QUIET_NAMES_SHOWN).map((row, at) => (
                      <span key={row.influencerId}>
                        {at > 0 ? ", " : ""}
                        <CreatorName id={row.influencerId} name={row.name} className="hover:text-primary-text" />
                      </span>
                    ))}
                    {quiet.length > QUIET_NAMES_SHOWN ? ` and ${quiet.length - QUIET_NAMES_SHOWN} more` : ""}
                  </TableCell>
                </TableRow>
              ) : null}
            </>
          )}
        </TableBody>
      </Table>
      <p className="border-t px-5 py-3 text-xs text-muted-foreground">
        Click to order is orders per 100 clicks on the creator&apos;s links, shown from 10 clicks up. Brand Referral Bonus is Amazon&apos;s own estimate in the Attribution file; &quot;–&quot; means the file did not include it.
      </p>
    </section>
  );
}

function ByProductTable({ title, report }: { title: string; report: AmazonBrandReport }) {
  return (
    <section className="card mb-6 overflow-hidden" aria-label={title}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-5 py-4">
        <h2>{title}</h2>
        <span className="text-sm text-muted-foreground">
          Which products each creator sold. Where a campaign&apos;s Products file was uploaded, its products are shown (that file has no clicks or units); otherwise the product page the link sends people to. A Store page link opens the brand&apos;s Amazon store, not one product.
        </span>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Creator</TableHead>
            <TableHead>Product</TableHead>
            <TableHead className="text-right">Clicks</TableHead>
            <TableHead className="text-right">Orders</TableHead>
            <TableHead className="text-right">Units</TableHead>
            <TableHead className="text-right">Sales</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.byProduct.length === 0 ? (
            <EmptyRow colSpan={6}>No clicks or orders on creator links in this period.</EmptyRow>
          ) : (
            report.byProduct.map((row) => (
              <TableRow key={`${row.influencerId}-${row.source}-${row.asin ?? "store"}`}>
                <TableCell>
                  <CreatorName id={row.influencerId} name={row.name} className="font-bold text-foreground hover:text-primary-text" />
                </TableCell>
                <TableCell>
                  {row.source === "nameOnly" ? (
                    <div className="min-w-0">
                      <div className="font-semibold">Products not known</div>
                      <div className="text-xs text-muted-foreground">Linked by its Attribution name: upload this campaign&apos;s Products file to see them</div>
                    </div>
                  ) : row.asin === null ? (
                    <span className="font-semibold">Store page</span>
                  ) : row.product ? (
                    <div className="min-w-0">
                      <div className="font-semibold">{row.product.sku}</div>
                      <div className="text-xs text-muted-foreground">{productLabel(row.product)}</div>
                    </div>
                  ) : (
                    <div className="min-w-0">
                      <div className="font-semibold">{row.asin}</div>
                      <div className="text-xs text-muted-foreground">Not in our product list</div>
                    </div>
                  )}
                </TableCell>
                <TableCell className="text-right tabular-nums">{row.source === "productFile" ? <span className="text-muted-foreground">–</span> : count(row.totals.clicks)}</TableCell>
                <TableCell className="text-right font-bold tabular-nums">{count(row.totals.purchases)}</TableCell>
                <TableCell className="text-right tabular-nums">{row.source === "productFile" ? <span className="text-muted-foreground">–</span> : count(row.totals.unitsSold)}</TableCell>
                <TableCell className="text-right font-bold tabular-nums">{formatDollars(row.totals.productSales)}</TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </section>
  );
}

/**
 * Campaigns a person marked "not a creator" (ads, discounts, other creator tools), added up apart so the
 * brand's Attribution total is honest. Never part of the creator figures above it.
 */
function OtherCampaignsTable({ title, others, creatorSales }: { title: string; others: OtherCampaigns; creatorSales: number }) {
  if (others.names.length === 0) return null;
  const { totals } = others;
  return (
    <section className="card mb-6 overflow-hidden" aria-label={title}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-5 py-4">
        <h2>{title}</h2>
        <span className="text-sm text-muted-foreground">
          {count(totals.clicks)} clicks · {count(totals.purchases)} orders · {formatDollars(totals.productSales)} · not creator sales. With creator links: {formatDollars(Math.round((creatorSales + totals.productSales) * 100) / 100)} for linked and marked campaigns. Names still in the not-matched list are in neither figure, so this can be lower than Amazon&apos;s total.
        </span>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Campaign</TableHead>
            <TableHead className="text-right">Clicks</TableHead>
            <TableHead className="text-right">Orders</TableHead>
            <TableHead className="text-right">Sales</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {others.names.map((row) => (
            <TableRow key={row.name}>
              <TableCell className="break-all font-mono text-sm">{row.name}</TableCell>
              <TableCell className="text-right tabular-nums">{count(row.totals.clicks)}</TableCell>
              <TableCell className="text-right tabular-nums">{count(row.totals.purchases)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatDollars(row.totals.productSales)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="border-t px-5 py-3 text-xs text-muted-foreground">Names marked Not a creator on this page, from the Campaigns uploads. To count one for a creator instead, take the mark off and link it.</p>
    </section>
  );
}

function UnitsTable({ title, units }: { title: string; units: AsinUnitsTable }) {
  const anyImported = units.imported.some(Boolean);
  const columns = units.months.length + 4;
  const notImported = units.months.filter((_, at) => !units.imported[at]).map(monthLabel);
  return (
    <section className="card mb-6 overflow-hidden" aria-label={title}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-5 py-4">
        <h2>{title}</h2>
        <span className="text-sm text-muted-foreground">From the Business Report, one row per product variant (child ASIN). In brackets, units Amazon Attribution counted for creator links to it.</span>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Product</TableHead>
            {units.months.map((month) => (
              <TableHead key={month.toISOString()} className="text-right">
                {monthLabel(month)}
              </TableHead>
            ))}
            <TableHead className="text-right">Amazon sales</TableHead>
            <TableHead className="text-right">From creator links</TableHead>
            <TableHead className="text-right" title="Share of this product's Amazon sales from creator links (not proof of cause)">
              Creator-link share
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {!anyImported ? (
            <EmptyRow colSpan={columns}>No Business Report uploaded for {units.months.map(monthLabel).join(", ")}. Upload the month above.</EmptyRow>
          ) : (
            <>
              {units.rows.map((row) => (
                <TableRow key={row.asin}>
                  <TableCell>
                    <div className="min-w-0">
                      <div className="font-semibold">{row.sku ?? row.asin}</div>
                      <div className="text-xs text-muted-foreground">
                        {row.product ? productLabel(row.product) : (row.title ?? "Not in our product list")}
                        {row.sku ? ` · ${row.asin}` : ""}
                      </div>
                    </div>
                  </TableCell>
                  {units.months.map((month, at) => (
                    <TableCell key={month.toISOString()} className="text-right tabular-nums">
                      {units.imported[at] && row.units[at] ? count(row.units[at]) : <span className="text-muted-foreground">–</span>}
                      {row.linkUnits[at] ? <span className="ml-1 text-xs font-semibold text-primary-text">({row.linkUnits[at]})</span> : null}
                      {units.imported[at] && row.sessions[at] !== null ? <div className="text-xs text-muted-foreground">{plural(row.sessions[at]!, "session", "sessions")}</div> : null}
                    </TableCell>
                  ))}
                  <TableCell className="text-right tabular-nums">{row.salesUsd ? formatDollars(row.salesUsd) : <span className="text-muted-foreground">–</span>}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.linkSalesUsd ? formatDollars(row.linkSalesUsd) : <span className="text-muted-foreground">–</span>}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.share === null ? <span className="text-muted-foreground">–</span> : `${row.share}%`}</TableCell>
                </TableRow>
              ))}
              <TableRow className="bg-surface-2/60 font-bold">
                <TableCell>All products</TableCell>
                {units.months.map((month, at) => (
                  <TableCell key={month.toISOString()} className="text-right tabular-nums">
                    {units.imported[at] ? (
                      <>
                        <div>{count(units.totals.units[at])}</div>
                        <div className="text-xs font-semibold text-muted-foreground">{formatDollars(units.totals.sales[at])}</div>
                      </>
                    ) : (
                      <span className="text-xs font-semibold text-muted-foreground" title="No Business Report imported for this month">
                        not imported
                      </span>
                    )}
                  </TableCell>
                ))}
                <TableCell className="text-right tabular-nums">{formatDollars(units.totals.salesUsd)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatDollars(units.totals.linkSalesUsd)}</TableCell>
                <TableCell className="text-right tabular-nums">{units.totals.share === null ? "–" : `${units.totals.share}%`}</TableCell>
              </TableRow>
            </>
          )}
        </TableBody>
      </Table>
      <p className="border-t px-5 py-3 text-xs text-muted-foreground">
        The Business Report is monthly, so every month the chosen period touches shows in full.
        {notImported.length > 0 && anyImported ? ` Not uploaded yet: ${notImported.join(", ")}; those months are left out of the sales and the share.` : ""} Creator-link share is the share of this product&apos;s Amazon sales from creator links (not proof of cause: some of those buyers may have bought anyway). Amazon finalises a month about two days after it ends; import it from the 3rd for final numbers.
      </p>
    </section>
  );
}

/** Sales per week (or month, for a quarter or longer) as bars, with the orders written above each bar. Plain SVG drawn on the server. */
function SalesChart({ title, buckets }: { title: string; buckets: AmazonBrandReport["buckets"] }) {
  const width = 640;
  const height = 200;
  const left = 52;
  const right = 12;
  const top = 22;
  const bottom = 30;
  const label = (bucket: AmazonBrandReport["buckets"][number]) => (bucket.unit === "month" ? formatMonth(bucket.from) : formatShortDay(bucket.from));
  const highest = Math.max(1, ...buckets.map((bucket) => bucket.productSales));
  // Four round steps, so the scale reads $0, $50, $100 rather than odd amounts.
  const magnitude = 10 ** Math.floor(Math.log10(highest / 4));
  const tickStep = Math.max(1, Math.ceil(highest / 4 / magnitude) * magnitude);
  const max = tickStep * 4;
  const groupWidth = buckets.length ? (width - left - right) / buckets.length : 0;
  const barWidth = Math.max(3, Math.min(40, groupWidth * 0.6));
  const y = (value: number) => top + (height - top - bottom) * (1 - value / max);
  const labelEvery = Math.max(1, Math.ceil(buckets.length / 8));
  const showOrders = buckets.length <= 14;
  const summary = buckets.length ? `${title}: ${buckets.map((bucket) => `${label(bucket)} ${formatDollars(bucket.productSales)}, ${plural(bucket.purchases, "order", "orders")}`).join("; ")}.` : "No weeks in this period.";
  return (
    <section className="card mb-6 p-5" aria-label={title}>
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2>{title}</h2>
        <span className="text-xs text-muted-foreground">Bars are sales from creator links; the number above each bar is orders. A summary Attribution file is spread evenly over the days it covers.</span>
      </div>
      <svg role="img" aria-label={summary} viewBox={`0 0 ${width} ${height}`} className="h-auto w-full">
        {[0, 1, 2, 3, 4].map((index) => {
          const tick = index * tickStep;
          return (
            <g key={tick}>
              <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} stroke="#e5e7eb" className="dark:stroke-border" strokeWidth="1" />
              <text x={left - 8} y={y(tick) + 4} textAnchor="end" fontSize="11" fill="#6b7280" className="dark:fill-muted-foreground">
                {formatDollars(tick)}
              </text>
            </g>
          );
        })}
        {buckets.map((bucket, index) => {
          const middle = left + groupWidth * (index + 0.5);
          return (
            <g key={bucket.from.toISOString()}>
              <rect x={middle - barWidth / 2} y={y(bucket.productSales)} width={barWidth} height={y(0) - y(bucket.productSales)} rx="2" className="fill-primary">
                <title>{`${label(bucket)}: ${formatDollars(bucket.productSales)}, ${plural(bucket.purchases, "order", "orders")}`}</title>
              </rect>
              {showOrders && bucket.purchases > 0 ? (
                <text x={middle} y={y(bucket.productSales) - 5} textAnchor="middle" fontSize="11" fontWeight="700" fill="#374151" className="dark:fill-foreground">
                  {bucket.purchases}
                </text>
              ) : null}
              {index % labelEvery === 0 ? (
                <text x={middle} y={height - 10} textAnchor="middle" fontSize="11" fill="#6b7280" className="dark:fill-muted-foreground">
                  {label(bucket)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
    </section>
  );
}

/** The Creator Connections months, uploaded or typed, newest first. Each row is one brand's; nothing here is added to the Attribution figures. */
/** Creator Connections campaigns from the uploads, one line each with all its uploaded days added up. */
function ConnectionsCampaigns({ rows, named }: { rows: ConnectionsCampaignRow[]; named: boolean }) {
  if (rows.length === 0) return null;
  return (
    <div className="min-w-0">
      <h3 className="text-sm">By campaign</h3>
      <p className="mt-1 mb-3 text-xs text-muted-foreground">Every Creator Connections campaign in the uploaded performance reports, all uploaded days added up.</p>
      <div className="overflow-hidden rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Campaign</TableHead>
              <TableHead className="text-right">Creators</TableHead>
              <TableHead className="text-right">Orders</TableHead>
              <TableHead className="text-right">Sales</TableHead>
              <TableHead className="text-right">Commission</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={`${row.brandId}|${row.campaignName}`}>
                <TableCell className="min-w-0 whitespace-normal">
                  <div className="font-semibold break-words">{row.campaignName}</div>
                  <div className="text-xs text-muted-foreground">
                    {[named ? brandName(row.brandId) : null, row.firstDay && row.lastDay ? `${formatShortDay(row.firstDay)} to ${formatDay(row.lastDay)}` : null, `${count(row.clicks)} clicks`].filter(Boolean).join(" · ")}
                  </div>
                </TableCell>
                <TableCell className="text-right">{count(row.creators)}</TableCell>
                <TableCell className="text-right">{count(row.orders)}</TableCell>
                <TableCell className="text-right">{formatDollars(row.salesUsd)}</TableCell>
                <TableCell className="text-right">{formatDollars(row.commissionUsd)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function ConnectionsTable({ rows, named }: { rows: ConnectionsRow[]; named: boolean }) {
  const money = (value: number | null) => (value === null ? <span className="text-muted-foreground">–</span> : formatDollars(value));
  const whole = (value: number | null) => (value === null ? <span className="text-muted-foreground">–</span> : count(value));
  return (
    <div className="min-w-0">
      <p className="label">{CONNECTIONS_LABEL}</p>
      <p className="mt-1 mb-3 text-xs text-muted-foreground">{CONNECTIONS_EXPLAINED}</p>
      <div className="overflow-hidden rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Month</TableHead>
              <TableHead>Creator</TableHead>
              <TableHead className="text-right">Clicks</TableHead>
              <TableHead className="text-right">Orders</TableHead>
              <TableHead className="text-right">Sales</TableHead>
              <TableHead className="text-right">Commission</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <EmptyRow colSpan={6}>Nothing yet. Upload a Creator Connections download from Seller Central, or type a creator&apos;s month with the form.</EmptyRow>
            ) : (
              rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="whitespace-nowrap">
                    <div className="font-semibold">{formatPlainMonth(row.month)}</div>
                    {named ? <div className="text-xs text-muted-foreground">{brandName(row.brandId)}</div> : null}
                  </TableCell>
                  <TableCell>
                    <div className="min-w-0">
                      {row.influencerId && row.influencer ? (
                        <CreatorName id={row.influencerId} name={row.influencer.name} className="font-bold text-foreground hover:text-primary-text" />
                      ) : (
                        <span className="font-semibold">{row.amazonCreatorName}</span>
                      )}
                      <div className="text-xs text-muted-foreground">
                        {row.influencerId ? `On Amazon: ${row.amazonCreatorName}` : "Not matched to a creator"} · {row.source === "file" ? "from file" : `typed by ${row.enteredBy.name}`}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.clicks)}</TableCell>
                  <TableCell className="text-right font-bold tabular-nums">{whole(row.orders)}</TableCell>
                  <TableCell className="text-right font-bold tabular-nums">{money(row.salesUsd)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(row.commissionUsd)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

/**
 * The latest content links from the Creator Connections uploads. A link in Amazon's file can point anywhere, so it
 * is shown as its site and kind, opened in a new tab with no referrer, and never trusted as HTML.
 */
function ContentLinksList({ links, total, named }: { links: ContentLinkRow[]; total: number; named: boolean }) {
  if (total === 0) return null;
  return (
    <div className="min-w-0">
      <p className="label">Content links</p>
      <p className="mt-1 mb-2 text-xs text-muted-foreground">
        What creators posted for Creator Connections campaigns, newest first{total > links.length ? ` (latest ${links.length} of ${total})` : ""}. Check a link before trusting it: some point to other sites.
      </p>
      <ul className="divide-y rounded-xl border">
        {links.map((link) => (
          <li key={link.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-4 py-2.5 text-sm">
            {link.influencer ? <CreatorName id={link.influencer.id} name={link.influencer.name} className="font-bold text-foreground hover:text-primary-text" /> : <span className="font-semibold">{link.amazonCreatorName}</span>}
            <span className="text-xs text-muted-foreground">
              {link.campaignName || "No campaign name"}
              {named ? ` · ${brandName(link.brandId)}` : ""}
            </span>
            <span className="ml-auto flex items-baseline gap-2 text-xs">
              <span className={cn("rounded-full px-2 py-0.5 font-semibold", link.kind === "other" ? "bg-warning-soft text-warning-text" : "bg-surface-2 text-muted-foreground")}>{CONTENT_KIND_LABEL[link.kind]}</span>
              <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="link font-semibold"
                aria-label={`${CONTENT_KIND_LABEL[link.kind]} by ${link.influencer?.name ?? link.amazonCreatorName} on ${link.host} (opens in a new tab)`}
                title={link.url}
              >
                {link.host}
              </a>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
