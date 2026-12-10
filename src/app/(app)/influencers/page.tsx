import { Plus, Search, Trash2, Trophy, Upload, UserPlus, X } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AutoSubmitSelect } from "@/components/auto-submit-select";
import { Avatar } from "@/components/avatar";
import { BinButton } from "@/components/bin-button";
import { CreatorName } from "@/components/creator-card";
import { EmptyRow, PageHeader, Panel } from "@/components/panel";
import { ProfileLinks } from "@/components/profile-links";
import { RankingFilter } from "@/components/ranking-filter";
import { SortSelects } from "@/components/sort-selects";
import { StatusNoteCell } from "@/components/status-note-cell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { withBase } from "@/lib/base-path";
import { viewed } from "@/lib/brand-scope";
import { brandShortName } from "@/lib/brands";
import {
  CREATOR_SORT_GROUPS,
  CREATOR_SORTS,
  type CreatorsParams,
  creatorsActiveCount,
  creatorsChips,
  creatorsCleared,
  creatorsEmptyKind,
  creatorsLastPage,
  creatorsNarrowed,
  creatorsPanel,
  creatorsParams,
  creatorsQuery,
  campaignChoiceGroups,
  loadCreatorsList,
} from "@/lib/creators-list";
import { formatCents, formatDay } from "@/lib/format";
import { withQuery } from "@/lib/query-string";
import { type RawRankingParams, sortOrderWords } from "@/lib/ranking";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/session";
import { STATUS_NOTE_MAX } from "@/lib/status-note";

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
  const [{ rows: influencers, figures, statuses, matched, total, context }, binCount] = await Promise.all([
    loadCreatorsList(view, choice),
    // How many creators are in the Bin (archived), for the Bin button.
    db.influencer.count({ where: { AND: [view.influencers, { archived: true }] } }),
  ]);

  const none = <span className="text-faint">–</span>;
  const whole = (value: number | null | undefined) => (value === null || value === undefined ? none : value.toLocaleString("en-US"));
  const money = (value: number | null | undefined) => (value === null || value === undefined ? none : formatCents(value));

  const query: Record<string, string | undefined> = { ...creatorsQuery(choice), page: undefined };
  const pageHref = (target: number) => withQuery(PATH, { ...query, page: target > 1 ? String(target) : undefined });
  const lastPage = creatorsLastPage(matched);
  // A page past the end (an old link, or creators archived since) goes to the last page there is.
  if (page > lastPage) redirect(pageHref(lastPage));
  /** The other choices as hidden fields, so the search box keeps them (and goes back to page 1). */
  const hidden = (except: string[]) =>
    Object.entries(query)
      .filter((entry): entry is [string, string] => Boolean(entry[1]) && !except.includes(entry[0]))
      .map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />);
  const words = sortOrderWords(sort);
  // The Campaign drop-down: only campaigns in view (the brand's own); all brands at once puts the brand in front of each name.
  const campaignGroups = campaignChoiceGroups(context.campaigns, view.brandId ? undefined : (brandId) => `${brandShortName(brandId)} · `);
  const chosenCampaign = choice.filters.campaign;
  const narrowed = creatorsNarrowed(choice);
  const chips = creatorsChips(choice, context);
  const clearAll = firstPageHref(creatorsCleared(choice));
  const empty = creatorsEmptyKind(choice);
  const kind = showArchived ? "in the Bin" : "active";
  const count = (value: number) => value.toLocaleString("en-US");
  const sortWords = sort === "name" && !reversed ? "" : ` · sorted by ${CREATOR_SORTS[sort]}, ${reversed ? words.reversedShort : words.normalShort}`;
  const meta = (narrowed ? `Showing ${count(matched)} of ${count(total)} ${kind}` : `${count(matched)} ${kind}`) + sortWords;

  return (
    <>
      <PageHeader title={showArchived ? "Bin: creators" : "Creators"} meta={meta}>
        {showArchived ? (
          <Button asChild variant="outline">
            <Link id="creators-bin" href={firstPageHref({ ...choice, archived: false })}>
              Back to creators
            </Link>
          </Button>
        ) : binCount > 0 ? (
          <Button asChild variant="outline">
            <Link id="creators-bin" href={firstPageHref({ ...choice, archived: true })}>
              <Trash2 strokeWidth={2.4} />
              Bin ({count(binCount)})
            </Link>
          </Button>
        ) : null}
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
        <form id="creators-campaign" method="get" action={withBase(PATH)} className="col-span-2 min-w-0">
          {hidden(["campaign"])}
          <label className="grid gap-1 text-xs text-muted-foreground">
            Campaign
            <AutoSubmitSelect key={`campaign:${chosenCampaign}`} name="campaign" defaultValue={chosenCampaign} className="md:w-60">
              <option value="">All campaigns</option>
              {chosenCampaign && !context.campaigns.some((campaign) => campaign.id === chosenCampaign) ? <option value={chosenCampaign}>Not in this view</option> : null}
              {campaignGroups.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </AutoSubmitSelect>
          </label>
          <noscript>
            <button type="submit" className="sr-only">
              Show
            </button>
          </noscript>
        </form>
        <RankingFilter
          key={`filter:${JSON.stringify(query)}`}
          groups={creatorsPanel(choice, context)}
          active={creatorsActiveCount(choice)}
          keep={{ sort: query.sort, dir: query.dir, q: query.q }}
          path={PATH}
          panelId="creators-filters"
          clearLabel="Clear filters"
        />
        <SortSelects
          key={`sort:${JSON.stringify(query)}`}
          path={PATH}
          keep={Object.fromEntries(Object.entries(query).filter(([name]) => name !== "sort" && name !== "dir"))}
          sort={sort}
          defaultSort="name"
          reversed={reversed}
          groups={CREATOR_SORT_GROUPS.map((group) => ({ label: group.label, options: group.keys.map((key) => ({ value: key, label: CREATOR_SORTS[key] })) }))}
          orderWords={words}
          idPrefix="creators"
        />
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
              {/* The journey status, or the team's own note in its place (src/lib/status-note.ts). */}
              <TableHead>Status</TableHead>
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
              <TableHead className="w-12 text-right">
                <span className="sr-only">Bin</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {influencers.length === 0 ? (
              <EmptyRow colSpan={13}>
                {empty === "filters" ? (
                  <>
                    No creators match these filters.{" "}
                    <Link href={clearAll} className="font-semibold text-accent-text hover:underline">
                      Clear all
                    </Link>
                  </>
                ) : empty === "search" ? (
                  <>
                    No creators match that search.{" "}
                    <Link href={clearAll} className="font-semibold text-accent-text hover:underline">
                      Clear search
                    </Link>
                  </>
                ) : (
                  "No creators yet. Add one, or use the import."
                )}
              </EmptyRow>
            ) : (
              influencers.map((influencer) => {
                const figure = figures.get(influencer.id);
                const link = statuses.get(influencer.id);
                return (
                  <TableRow key={influencer.id} className="group/row">
                    <TableCell className="sticky left-0 z-[1] bg-surface group-hover/row:bg-[#fbfbfc] dark:group-hover/row:bg-surface-2">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={influencer.name} />
                        <CreatorName id={influencer.id} name={influencer.name} className="font-bold text-foreground hover:text-primary-text" />
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="w-44 2xl:w-auto">
                        <ProfileLinks profiles={influencer.profiles} />
                      </div>
                    </TableCell>
                    <TableCell>
                      {link ? (
                        <StatusNoteCell
                          key={`${link.id}:${link.statusNote ?? ""}`}
                          campaignCreatorId={link.id}
                          creatorName={influencer.name}
                          campaignName={link.campaign.name}
                          status={link.status}
                          note={link.statusNote}
                          noteWho={link.statusNoteAt ? `by ${link.statusNoteBy ?? "someone"} on ${formatDay(link.statusNoteAt)}` : null}
                          max={STATUS_NOTE_MAX}
                        />
                      ) : (
                        none
                      )}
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
                    <TableCell className="text-right">
                      <BinButton kind="creator" id={influencer.id} name={influencer.name} binned={showArchived} />
                    </TableCell>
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
