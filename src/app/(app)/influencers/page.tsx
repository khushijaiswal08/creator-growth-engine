import { Plus, Search, Trophy, Upload, UserPlus, X } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { AutoSubmitSelect } from "@/components/auto-submit-select";
import { Avatar } from "@/components/avatar";
import { CreatorName } from "@/components/creator-card";
import { EmptyRow, PageHeader, Panel } from "@/components/panel";
import { ProfileLinks } from "@/components/profile-links";
import { RankingFilter } from "@/components/ranking-filter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { viewed } from "@/lib/brand-scope";
import {
  CREATOR_SORT_GROUPS,
  CREATOR_SORTS,
  CREATORS_PAGE_SIZE,
  type CreatorsParams,
  creatorsActiveCount,
  creatorsChips,
  creatorsCleared,
  creatorsNarrowed,
  creatorsPanel,
  creatorsParams,
  creatorsQuery,
  loadCreatorsList,
} from "@/lib/creators-list";
import { formatCents } from "@/lib/format";
import { withQuery } from "@/lib/query-string";
import { type RawRankingParams, sortOrderWords } from "@/lib/ranking";
import { requireUser } from "@/lib/session";

export const metadata: Metadata = { title: "Creators" };

const PATH = "/influencers";

/** The address for a set of choices, back on page 1. */
const firstPageHref = (choice: CreatorsParams) => withQuery(PATH, { ...creatorsQuery(choice), page: undefined });

/**
 * Every creator in view. The toolbar is a search box, a Filter button (the Creator ranking's filters plus
 * Show archived) and two Sort selects (what and which end first). Every choice lives in the address bar, so a
 * copied link opens the same view; the work is done in src/lib/creators-list.ts.
 */
export default async function InfluencersPage({ searchParams }: { searchParams: Promise<RawRankingParams> }) {
  const view = viewed(await requireUser());
  const choice = creatorsParams(await searchParams);
  const { q, archived: showArchived, page, sort, reversed } = choice;
  const { rows: influencers, figures, matched, total, context } = await loadCreatorsList(view, choice);

  const none = <span className="text-faint">–</span>;
  const whole = (value: number | null | undefined) => (value === null || value === undefined ? none : value.toLocaleString("en-US"));
  const money = (value: number | null | undefined) => (value === null || value === undefined ? none : formatCents(value));

  const query: Record<string, string | undefined> = { ...creatorsQuery(choice), page: undefined };
  const pageHref = (target: number) => withQuery(PATH, { ...query, page: target > 1 ? String(target) : undefined });
  const lastPage = Math.max(1, Math.ceil(matched / CREATORS_PAGE_SIZE));
  /** The other choices as hidden fields, so the search box and the Sort selects keep them (and go back to page 1). */
  const hidden = (except: string[]) =>
    Object.entries(query)
      .filter((entry): entry is [string, string] => Boolean(entry[1]) && !except.includes(entry[0]))
      .map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />);
  const words = sortOrderWords(sort);
  const narrowed = creatorsNarrowed(choice);
  const chips = creatorsChips(choice, context);
  const clearAll = firstPageHref(creatorsCleared(choice));
  const kind = showArchived ? "archived" : "active";
  const count = (value: number) => value.toLocaleString("en-US");
  const sortWords = sort === "name" && !reversed ? "" : ` · sorted by ${CREATOR_SORTS[sort]}, ${reversed ? words.reversedShort : words.normalShort}`;
  const meta = (narrowed ? `Showing ${count(matched)} of ${count(total)} ${kind}` : `${count(matched)} ${kind}`) + sortWords;

  return (
    <>
      <PageHeader title="Creators" meta={meta}>
        <Button asChild variant="outline">
          <Link href="/import">
            <Upload strokeWidth={2.4} />
            Import CSV
          </Link>
        </Button>
        <Button asChild variant="outline">
          <Link id="creators-ranking" href="/influencers/ranking">
            <Trophy strokeWidth={2.4} />
            Ranking
          </Link>
        </Button>
        <Button asChild variant="outline">
          <Link id="creators-invite-back" href="/influencers/invite-back">
            <UserPlus strokeWidth={2.4} />
            Invite back
          </Link>
        </Button>
        <Button asChild variant="action">
          <Link href="/influencers/new">
            <Plus strokeWidth={2.6} />
            Add creator
          </Link>
        </Button>
      </PageHeader>

      {/* The Filter panel opens under this whole row (relative), outside the table's card so it is never cut off.
          On a phone the search and the Filter button share the first row, and Sort by and Order each get the full width. */}
      <div className="relative mb-3 grid grid-cols-2 items-end gap-2 md:flex md:flex-wrap">
        <form id="creators-search" method="get" role="search" className="min-w-0 md:w-80">
          {hidden(["q"])}
          <label className="grid gap-1 text-xs text-muted-foreground">
            Search name, handle, email or place
            <span className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-faint" strokeWidth={2.4} />
              <Input name="q" type="search" defaultValue={q} className="h-[42px] w-full pl-10 max-md:h-11" />
            </span>
          </label>
          <button type="submit" className="sr-only">
            Search
          </button>
        </form>
        <RankingFilter
          key={JSON.stringify(query)}
          groups={creatorsPanel(choice, context)}
          active={creatorsActiveCount(choice)}
          keep={{ sort: query.sort, dir: query.dir, q: query.q }}
          path={PATH}
          panelId="creators-filters"
        />
        <form method="get" className="col-span-2 grid gap-2 md:flex md:items-end">
          {hidden(["sort", "dir"])}
          <label className="grid gap-1 text-xs text-muted-foreground">
            Sort by
            <AutoSubmitSelect name="sort" defaultValue={sort} className="md:w-56">
              {CREATOR_SORT_GROUPS.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.keys.map((key) => (
                    <option key={key} value={key}>
                      {CREATOR_SORTS[key]}
                    </option>
                  ))}
                </optgroup>
              ))}
            </AutoSubmitSelect>
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            Order
            <AutoSubmitSelect name="dir" defaultValue={reversed ? "asc" : ""} className="md:w-60">
              <option value="">{words.normal}</option>
              <option value="asc">{words.reversed}</option>
            </AutoSubmitSelect>
          </label>
          <noscript>
            <Button type="submit" variant="outline">
              Sort
            </Button>
          </noscript>
        </form>
      </div>

      {chips.length > 0 ? (
        // A phone gets 44px chips with room between them: they are the one-tap way to drop a single filter there.
        <div role="group" aria-label="Filters on" className="mb-4 flex flex-wrap items-center gap-1.5 max-md:gap-2">
          {chips.map((chip) => (
            <Link key={chip.label} href={firstPageHref(chip.without)} className="chip max-w-full max-md:h-11 max-md:px-4 max-md:text-sm" title={`Remove ${chip.label}`} aria-label={`Remove ${chip.label}`}>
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

      <Panel>
        <Table id="creators-table">
          <TableHeader>
            <TableRow>
              {/* The name stays in view while the wide table scrolls sideways. */}
              <TableHead className="sticky left-0 z-[1]">Name</TableHead>
              <TableHead>Profiles</TableHead>
              <TableHead className="text-right">Campaigns</TableHead>
              <TableHead className="text-right">Gifts</TableHead>
              <TableHead className="text-right">Gift value</TableHead>
              <TableHead className="text-right">Content</TableHead>
              <TableHead className="text-right">Views</TableHead>
              <TableHead className="text-right">Clicks</TableHead>
              <TableHead className="text-right">Orders</TableHead>
              <TableHead className="text-right">Sales</TableHead>
              {/* Only on wide screens, so the table fits a laptop without hiding columns off the edge (30 Nov 2026). */}
              <TableHead className="max-2xl:hidden">Email</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {influencers.length === 0 ? (
              <EmptyRow colSpan={11}>
                {narrowed ? (
                  <>
                    No creators match these filters.{" "}
                    <Link href={clearAll} className="font-semibold text-accent-text hover:underline">
                      Clear all
                    </Link>
                  </>
                ) : (
                  "No creators yet. Add one, or use the import."
                )}
              </EmptyRow>
            ) : (
              influencers.map((influencer) => {
                const figure = figures.get(influencer.id);
                return (
                  <TableRow key={influencer.id} className="group/row">
                    <TableCell className="sticky left-0 z-[1] bg-surface group-hover/row:bg-[#fbfbfc] dark:group-hover/row:bg-surface-2">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={influencer.name} />
                        <CreatorName id={influencer.id} name={influencer.name} className="font-bold text-foreground hover:text-primary-text" />
                      </div>
                    </TableCell>
                    <TableCell>
                      <ProfileLinks profiles={influencer.profiles} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{influencer._count.campaigns}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.gifts ?? 0)}</TableCell>
                    <TableCell className="text-right tabular-nums">{money(figure?.giftValueUsd)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.content ?? 0)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.views)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.clicks)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(figure?.orders)}</TableCell>
                    <TableCell className="text-right font-semibold tabular-nums">{money(figure?.salesUsd)}</TableCell>
                    <TableCell className="text-muted-foreground max-2xl:hidden">{influencer.email}</TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>

        {lastPage > 1 ? (
          <div className="flex items-center justify-between border-t px-5 py-3">
            <span className="text-sm font-medium text-muted-foreground">
              Page {page} of {lastPage}
            </span>
            <div className="flex gap-2">
              {page > 1 ? (
                <Button asChild size="sm" variant="outline">
                  <Link href={pageHref(page - 1)}>Previous</Link>
                </Button>
              ) : null}
              {page < lastPage ? (
                <Button asChild size="sm" variant="outline">
                  <Link href={pageHref(page + 1)}>Next</Link>
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </Panel>
    </>
  );
}
