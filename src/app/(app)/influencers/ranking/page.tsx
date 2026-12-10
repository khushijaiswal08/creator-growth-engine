import { withBase } from "@/lib/base-path";
import { Download, UserPlus, Users, X } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Avatar } from "@/components/avatar";
import { CreatorName } from "@/components/creator-card";
import { EmptyRow, PageHeader } from "@/components/panel";
import { ProfileLinks } from "@/components/profile-links";
import { RankingFilter } from "@/components/ranking-filter";
import { SortSelects } from "@/components/sort-selects";
import { ReportTabs } from "@/components/report-tabs";
import { NoAttributionNote, ReportStatus } from "@/components/report-status";
import { Pill } from "@/components/status-pill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { viewed } from "@/lib/brand-scope";
import { amazonShown, brandName, brandShortName } from "@/lib/brands";
import { GRADES } from "@/lib/creator-card";
import { formatPlainDay } from "@/lib/creator-connections";
import { formatCount, formatDay, formatDollars, formatShortDay } from "@/lib/format";
import { GIFT_VALUE_LABEL } from "@/lib/gift-value";
import { withQuery } from "@/lib/query-string";
import {
  activeFilterCount,
  amazonFiltersShown,
  type BrandMoney,
  clearedParams,
  filterChips,
  filterPanel,
  loadRanking,
  type RankingParams,
  type RawRankingParams,
  rankingParams,
  rankingQuery,
  sortGroupsFor,
  SORTS,
  sortOrderWords,
  withoutAmazonFilters,
} from "@/lib/ranking";
import { hasAttribution, reportStatusFor } from "@/lib/report-status";
import { requireUser } from "@/lib/session";

export const metadata: Metadata = { title: "Creator ranking" };

const PAGE_SIZE = 100;
const PATH = "/influencers/ranking";

/** The address for a set of choices, back on page 1. */
const pageHref = (choice: RankingParams) => withQuery(PATH, { ...rankingQuery(choice), page: undefined });

/**
 * Every creator in view, ranked. The figures come from what the portal has
 * recorded (gifts, posts, follow-ups), from the imported Amazon Attribution
 * reports (what the creator's tracking links sold), and the creator's own
 * Amazon tier and monthly sales (with their "as of" date). The work is done in src/lib/ranking.ts, which the
 * CSV (./export) uses too.
 *
 * The toolbar is a search box, a Filter button (every filter in one panel) and two Sort selects (what and
 * which end first). Every choice lives in the address bar, so a copied link opens the same view.
 */
export default async function RankingPage({ searchParams }: { searchParams: Promise<RawRankingParams> }) {
  const view = viewed(await requireUser());
  // Ridhi's team does not use the Amazon filters: no Amazon group in the panel, and Amazon choices in the address are ignored.
  const amazon = amazonFiltersShown(view);
  const asked = rankingParams(await searchParams);
  const choice = amazon ? asked : withoutAmazonFilters(asked);
  const [result, statuses] = await Promise.all([loadRanking(view, choice), reportStatusFor(view)]);
  const { rows, total, tiers, platforms, owners, campaigns, period } = result;
  const { sort, reversed, q, page } = choice;

  const lastPage = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const query: Record<string, string | undefined> = { ...rankingQuery(choice), page: undefined };
  const href = (overrides: Record<string, string | undefined>) => withQuery(PATH, { ...query, ...overrides });
  const exportHref = withQuery("/influencers/ranking/export", query);
  /** The other choices as hidden fields, so the search box and the Sort selects keep them (and go back to page 1). */
  const hidden = (except: string[]) =>
    Object.entries(query)
      .filter((entry): entry is [string, string] => Boolean(entry[1]) && !except.includes(entry[0]))
      .map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />);
  const named = statuses.length > 1;
  const noFile = statuses.filter((status) => !hasAttribution(status));
  const periodWords = period.range ? `${period.label.toLowerCase()} (${formatShortDay(period.range.from)} to ${formatDay(new Date(period.range.to.getTime() - 1))})` : "all time";
  const words = sortOrderWords(sort);
  const names = { owners, campaigns };
  const groups = filterPanel(choice, { ...names, tiers, platforms, linksAvailable: statuses.some(hasAttribution) }, { amazon });
  const chips = filterChips(choice, names);
  const clearAll = pageHref(clearedParams(choice));

  return (
    <>
      <PageHeader title="Creator ranking" meta={`Showing ${rows.length.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} creators · sorted by ${SORTS[sort]}, ${reversed ? words.reversedShort : words.normalShort} · ${periodWords}`}>
        <Button asChild variant="outline">
          <a href={withBase(exportHref)}>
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
      <ReportTabs current="ranking" amazon={amazonShown(view.brandId)} />
      {/* Ridhi's ranking has no Amazon parts at all: no Amazon report status line and no "upload the Amazon file" note. */}
      {amazon ? <ReportStatus statuses={statuses} /> : null}

      {/* The Filter panel opens under this whole row (relative), so it never runs off the right edge. On a phone the
          search and the Filter button share the first row, and Sort by and Order each get the full width so their
          words are not cut off. */}
      <div className="relative mb-3 grid grid-cols-2 items-end gap-2 md:flex md:flex-wrap">
        <form method="get" role="search" className="min-w-0 md:w-64">
          {hidden(["q"])}
          <label className="grid gap-1 text-xs text-muted-foreground">
            Search name, handle or bio
            <Input name="q" type="search" defaultValue={q} className="h-[42px] w-full max-md:h-11" />
          </label>
          <button type="submit" className="sr-only">
            Search
          </button>
        </form>
        <RankingFilter key={`filter-${JSON.stringify(query)}`} groups={groups} active={activeFilterCount(choice)} keep={{ sort: query.sort, dir: query.dir, q: query.q }} path={PATH} clearLabel="Clear filters" />
        <SortSelects
          key={`sort-${JSON.stringify(query)}`}
          path={PATH}
          keep={Object.fromEntries(Object.entries(query).filter(([name]) => name !== "sort" && name !== "dir"))}
          sort={sort}
          defaultSort="posts"
          reversed={reversed}
          groups={sortGroupsFor(amazon).map((group) => ({ label: group.label, options: group.keys.map((key) => ({ value: key, label: SORTS[key] + (key === "engagement" ? " (few have it)" : "") })) }))}
          orderWords={words}
          idPrefix="ranking"
        />
      </div>

      {chips.length > 0 ? (
        // A phone gets 44px chips with room between them: they are the one-tap way to drop a single filter there.
        <div role="group" aria-label="Filters on" className="mb-4 flex flex-wrap items-center gap-1.5 max-md:gap-2">
          {chips.map((chip) => (
            <Link key={chip.label} href={pageHref(chip.without)} className="chip max-w-full max-md:h-11 max-md:px-4 max-md:text-sm" title={`Remove ${chip.label}`} aria-label={`Remove ${chip.label}`}>
              <span className="truncate">{chip.label}</span>
              <X className="size-3 shrink-0 max-md:size-4" strokeWidth={2.6} />
            </Link>
          ))}
          <Link href={clearAll} className="ml-1 inline-flex items-center px-1 text-xs font-semibold text-accent-text hover:text-foreground hover:underline max-md:min-h-11 max-md:px-3 max-md:text-sm">
            Clear all
          </Link>
        </div>
      ) : (
        <div className="mb-4" />
      )}

      {amazon && noFile.length > 0 ? (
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
            {amazon ? (
              <>
                <TableHead className="text-right" title="Orders Amazon counted for this creator's tracking links">
                  Orders from our links
                </TableHead>
                <TableHead className="text-right" title="Sales Amazon counted for this creator's tracking links">
                  Sales from our links
                </TableHead>
                <TableHead className="text-right" title={`Sales from our links for every $1 of gifts (${GIFT_VALUE_LABEL})`}>
                  Sales per $ gifted
                </TableHead>
              </>
            ) : null}
            <TableHead>Last worked with</TableHead>
            <TableHead>Rachna says</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.length === 0 ? (
            <EmptyRow colSpan={amazon ? 12 : 9}>
              No creators match these filters.{" "}
              <Link href={clearAll} className="font-semibold text-accent-text hover:underline">
                Clear all
              </Link>
            </EmptyRow>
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
                      {amazon && row.tier ? (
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
                {amazon ? (
                  <>
                    <TableCell className="text-right tabular-nums">
                      <MoneyLines money={row.money} show={(entry) => (entry.tracked ? String(entry.orders) : null)} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      <MoneyLines money={row.money} show={(entry) => (entry.tracked ? formatDollars(entry.salesUsd) : null)} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      <MoneyLines money={row.money} show={(entry) => (entry.perDollar === null ? null : `$${entry.perDollar.toFixed(1)}`)} />
                    </TableCell>
                  </>
                ) : null}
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
        Gift value is the {GIFT_VALUE_LABEL.charAt(0).toLowerCase() + GIFT_VALUE_LABEL.slice(1)}; * means an older gift valued at today&apos;s price.{amazon ? " Orders and sales come from the Amazon Attribution files; an empty cell means the creator has no tracking link with figures yet. Sales per $ gifted is also empty when no gift was sent in the period chosen." : ""} A creator who worked with more than one brand gets one line per brand. Creators with no figure for this sort are listed last.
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

/** One brand's figure, or one line per brand (with its short name) when the creator has money in more than one. Never added. */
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
