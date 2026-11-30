import { Download, UserPlus, Users } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Avatar } from "@/components/avatar";
import { CreatorName } from "@/components/creator-card";
import { EmptyRow, PageHeader } from "@/components/panel";
import { ProfileLinks } from "@/components/profile-links";
import { ReportTabs } from "@/components/report-tabs";
import { NoAttributionNote, ReportStatus } from "@/components/report-status";
import { Pill } from "@/components/status-pill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { viewed } from "@/lib/brand-scope";
import { brandName, brandShortName } from "@/lib/brands";
import { GRADES } from "@/lib/creator-card";
import { formatPlainDay } from "@/lib/creator-connections";
import { formatCount, formatDay, formatDollars, formatShortDay } from "@/lib/format";
import { GIFT_VALUE_LABEL } from "@/lib/gift-value";
import { withQuery } from "@/lib/query-string";
import { type BrandMoney, loadRanking, RANKING_PERIOD_KEYS, RANKING_PERIODS, rankingParams, rankingQuery, SORT_KEYS, SORTS, WORKED, WORKED_KEYS } from "@/lib/ranking";
import { hasAttribution, reportStatusFor } from "@/lib/report-status";
import { requireUser } from "@/lib/session";

export const metadata: Metadata = { title: "Creator ranking" };

const PAGE_SIZE = 100;

/**
 * Every creator in view, ranked. The figures come from what the portal has
 * recorded (gifts, posts, follow-ups), from the imported Amazon Attribution
 * reports (what the creator's tracking links sold), and the creator's own
 * Amazon tier and monthly sales (with their "as of" date). The work is done in src/lib/ranking.ts, which the
 * CSV (./export) uses too.
 */
export default async function RankingPage({
  searchParams,
}: {
  searchParams: Promise<{ sort?: string; dir?: string; worked?: string; us?: string; tier?: string; min?: string; q?: string; page?: string; period?: string }>;
}) {
  const view = viewed(await requireUser());
  const choice = rankingParams(await searchParams);
  const [{ rows, tiers, period }, statuses] = await Promise.all([loadRanking(view, choice), reportStatusFor(view)]);
  const { sort, reversed, worked, usOnly, tier, minFollowers, q, page } = choice;

  const lastPage = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const href = (overrides: Record<string, string | undefined>) => withQuery("/influencers/ranking", { ...rankingQuery(choice), page: undefined, ...overrides });
  const exportHref = withQuery("/influencers/ranking/export", { ...rankingQuery(choice), page: undefined });
  const named = statuses.length > 1;
  const noFile = statuses.filter((status) => !hasAttribution(status));
  const periodWords = period.range ? `${period.label.toLowerCase()} (${formatShortDay(period.range.from)} to ${formatDay(new Date(period.range.to.getTime() - 1))})` : "all time";

  return (
    <>
      <PageHeader title="Creator ranking" meta={`${rows.length} creators · ${SORTS[sort].toLowerCase()}${reversed ? ", reversed" : ""} · ${periodWords}`}>
        <Button asChild variant="outline">
          <a href={exportHref}>
            <Download strokeWidth={2.4} />
            Export CSV
          </a>
        </Button>
        <Button asChild variant="outline">
          <Link href="/influencers/invite-back">
            <UserPlus strokeWidth={2.4} />
            Invite back
          </Link>
        </Button>
        <Button asChild variant="outline">
          <Link href="/influencers">
            <Users strokeWidth={2.4} />
            All creators
          </Link>
        </Button>
      </PageHeader>
      <ReportTabs current="ranking" />
      <ReportStatus statuses={statuses} />

      <div className="mb-6 grid gap-3">
        <nav aria-label="Period" className="flex flex-wrap items-center gap-1.5">
          {RANKING_PERIOD_KEYS.map((key) => (
            <Link key={key} href={href({ period: key === "all" ? undefined : key })} className="chip" aria-current={period.key === key ? "true" : undefined}>
              {RANKING_PERIODS[key]}
            </Link>
          ))}
          <span className="text-xs text-muted-foreground">Counts gifts, content and link sales in this period. Content rate and Rachna&apos;s verdict are always all time.</span>
        </nav>
        <nav aria-label="Sort" className="flex flex-wrap items-center gap-1.5">
          {SORT_KEYS.map((key) => (
            <Link key={key} href={href({ sort: key })} className="chip" aria-current={sort === key ? "true" : undefined}>
              {SORTS[key]}
            </Link>
          ))}
          <span className="mx-1 text-muted-foreground">·</span>
          <Link href={href({ dir: reversed ? undefined : "asc" })} className="chip" aria-current={reversed ? "true" : undefined} title="Oldest or smallest first">
            {reversed ? "↑ Reverse order" : "↓ Reverse order"}
          </Link>
        </nav>
        <div className="flex flex-wrap items-center gap-1.5">
          {WORKED_KEYS.map((key) => (
            <Link key={key} href={href({ worked: key })} className="chip" aria-current={worked === key ? "true" : undefined}>
              {WORKED[key]}
            </Link>
          ))}
          <span className="mx-1 text-muted-foreground">·</span>
          <Link href={href({ us: usOnly ? undefined : "1" })} className="chip" aria-current={usOnly ? "true" : undefined}>
            US based
          </Link>
          {tiers.length > 0 ? <span className="mx-1 text-muted-foreground">·</span> : null}
          {tiers.map((value) => (
            <Link key={value} href={href({ tier: tier === value ? undefined : value })} className="chip capitalize" aria-current={tier === value ? "true" : undefined}>
              Amazon {value}
            </Link>
          ))}
        </div>
        <form method="get" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="sort" value={sort} />
          {reversed ? <input type="hidden" name="dir" value="asc" /> : null}
          <input type="hidden" name="worked" value={worked} />
          {usOnly ? <input type="hidden" name="us" value="1" /> : null}
          {tier ? <input type="hidden" name="tier" value={tier} /> : null}
          {period.key !== "all" ? <input type="hidden" name="period" value={period.key} /> : null}
          <label className="grid gap-1 text-xs text-muted-foreground">
            Search name, handle or bio
            <Input name="q" type="search" defaultValue={q} className="h-9 w-64 max-w-full max-md:h-11" />
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            Followers at least
            <Input name="min" type="number" min={0} step={1000} defaultValue={minFollowers || ""} className="h-9 w-32 max-md:h-11" />
          </label>
          <Button type="submit" size="sm" variant="outline">
            Apply
          </Button>
        </form>
      </div>

      {noFile.length > 0 ? (
        <div className="mb-4 grid gap-2">
          {noFile.map((status) => (
            <NoAttributionNote key={status.brandId} brandName={named ? brandName(status.brandId) : undefined} />
          ))}
        </div>
      ) : null}

      <Table className="[&_th]:leading-snug [&_th]:tracking-[0.03em] [&_th]:whitespace-normal">
        <TableHeader>
          <TableRow>
            <TableHead>#</TableHead>
            <TableHead>Creator</TableHead>
            <TableHead className="text-right">Followers</TableHead>
            <TableHead className="text-right">Gifts</TableHead>
            <TableHead className="text-right" title={GIFT_VALUE_LABEL}>
              Gift value
            </TableHead>
            <TableHead className="text-right">Content</TableHead>
            <TableHead className="text-right">Content rate</TableHead>
            <TableHead className="text-right" title="Orders Amazon counted for this creator's tracking links">
              Orders from our links
            </TableHead>
            <TableHead className="text-right" title="Sales Amazon counted for this creator's tracking links">
              Sales from our links
            </TableHead>
            <TableHead className="text-right" title={`Sales from our links for every $1 of gifts (${GIFT_VALUE_LABEL})`}>
              Sales per $ gifted
            </TableHead>
            <TableHead>Last worked with</TableHead>
            <TableHead>Rachna says</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.length === 0 ? (
            <EmptyRow colSpan={12}>No creators match these filters.</EmptyRow>
          ) : (
            shown.map((row, index) => (
              <TableRow key={row.id}>
                <TableCell className="text-muted-foreground tabular-nums">{(page - 1) * PAGE_SIZE + index + 1}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-2.5">
                    <Avatar name={row.name} />
                    <div className="min-w-0">
                      <CreatorName id={row.id} name={row.name} className="font-bold text-foreground hover:text-primary-text" />
                      <ProfileLinks profiles={row.profiles} inline />
                      {row.location ? <div className="text-xs font-medium text-muted-foreground">{row.location}</div> : null}
                      {row.tier ? (
                        <div className="text-xs font-semibold text-foreground" title={row.gmvAsOf ? `Checked as of ${formatPlainDay(row.gmvAsOf)}` : "No “as of” date on file: from the old sheet, or typed in without one"}>
                          Amazon <span className="capitalize">{row.tier}</span>
                          {row.gmv !== null ? <span className="font-medium text-muted-foreground"> · own sales ${row.gmv.toLocaleString("en-US", { maximumFractionDigits: 0 })}/mo{row.gmvAsOf ? ` (as of ${formatPlainDay(row.gmvAsOf)})` : ""}</span> : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  <div>{row.followers ? formatCount(row.followers) : ""}</div>
                  {row.engagement ? <div className="text-xs text-muted-foreground">{row.engagement.toFixed(1)}% eng.</div> : null}
                </TableCell>
                <TableCell className="text-right tabular-nums">{row.gifts || ""}</TableCell>
                <TableCell className="text-right tabular-nums">
                  <MoneyLines money={row.money} show={(entry) => (entry.giftUsd === null ? null : `${formatDollars(entry.giftUsd)}${entry.currentPrice ? "*" : ""}`)} />
                </TableCell>
                <TableCell className="text-right tabular-nums" title={!period.range && row.content > row.postsEver ? `${row.content} delivered, ${row.postsEver} post links on file` : undefined}>
                  {row.content || ""}
                </TableCell>
                <TableCell className="text-right tabular-nums">{row.rate === null ? "" : `${row.rate}%`}</TableCell>
                <TableCell className="text-right tabular-nums">
                  <MoneyLines money={row.money} show={(entry) => (entry.tracked ? String(entry.orders) : null)} />
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  <MoneyLines money={row.money} show={(entry) => (entry.tracked ? formatDollars(entry.salesUsd) : null)} />
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  <MoneyLines money={row.money} show={(entry) => (entry.perDollar === null ? null : `$${entry.perDollar.toFixed(1)}`)} />
                </TableCell>
                <TableCell className="text-muted-foreground">
                  <div>{formatDay(row.lastCollaboration) || "Not yet"}</div>
                  <div className="text-xs">Added {formatDay(row.added)}</div>
                </TableCell>
                <TableCell className="whitespace-normal">
                  {/* The longest verdicts ("Took the gift, no post") wrap to two lines rather than widen the table. */}
                  <span title={row.record?.text}>
                    <Pill tone={GRADES[row.grade].tone} className="h-auto max-w-[9.5rem] rounded-lg py-1 leading-tight whitespace-normal">
                      {GRADES[row.grade].label}
                    </Pill>
                  </span>
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
      <p className="mt-2 text-xs text-muted-foreground">
        Gift value is the {GIFT_VALUE_LABEL.charAt(0).toLowerCase() + GIFT_VALUE_LABEL.slice(1)}; * means an older gift valued at today&apos;s price. Orders and sales come from the Amazon Attribution files; an empty cell means the creator has no tracking link with figures yet. Sales per $ gifted is also empty when no gift was sent in the period chosen. A creator who worked with both brands gets one line per brand.
      </p>

      {lastPage > 1 ? (
        <div className="mt-4 flex items-center justify-between">
          <span className="text-muted-foreground">
            Page {page} of {lastPage}
          </span>
          <div className="flex gap-2">
            {page > 1 ? (
              <Button asChild size="sm" variant="outline">
                <Link href={href({ page: String(page - 1) })}>Previous</Link>
              </Button>
            ) : null}
            {page < lastPage ? (
              <Button asChild size="sm" variant="outline">
                <Link href={href({ page: String(page + 1) })}>Next</Link>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

/** One brand's figure, or one line per brand (with its short name) when the creator has money in both. Never added. */
function MoneyLines({ money, show }: { money: BrandMoney[]; show: (entry: BrandMoney) => string | null }) {
  const lines = money.map((entry) => ({ brandId: entry.brandId, text: show(entry) })).filter((line): line is { brandId: string; text: string } => line.text !== null);
  if (lines.length === 0) return null;
  if (money.length === 1) return <>{lines[0].text}</>;
  return (
    <>
      {lines.map((line) => (
        <div key={line.brandId} className="whitespace-nowrap">
          <span className="text-xs text-muted-foreground">{brandShortName(line.brandId)}</span> {line.text}
        </div>
      ))}
    </>
  );
}
