import type { CampaignStatus, Prisma } from "@prisma/client";
import { type BrandScope, brandsIn } from "@/lib/brand-scope";
import { type CreatorFigures, creatorFiguresFor, creatorFiguresWhere } from "@/lib/creator-figures";
import { creatorSearchWhere } from "@/lib/creator-search";
import { db } from "@/lib/db";
import { dayValueInZone } from "@/lib/format";
import { topFollowers } from "@/lib/profile-url";
import {
  activeFilterCount,
  filterChips,
  filterPanel,
  loadRankingRows,
  matchesFilters,
  type PanelContext,
  type PanelGroup,
  type RankingNames,
  type RankingParams,
  type RawRankingParams,
  rankingParams,
  rankingQuery,
  sortBlanksLast,
  STAGES,
  zoneDayStart,
} from "@/lib/ranking";
import { DELIVERED_STATUSES } from "@/lib/status";

/**
 * The Creators list's Filter and Sort (3 Dec 2026): the same Filter panel as the Creator ranking (its filters,
 * read and written by the ranking's own helpers) plus Show archived, and a Sort by every column of the table.
 *
 * Kept fast on purpose. Most filters become one database query (brand scope, archive, search, size, platform,
 * tier, own Amazon sales, email, dates added, worked with us, posted, and the campaign filters). Only a filter
 * or sort that needs a ranking figure (Rachna says, content rate, 2 or more gifts, last worked with, our links,
 * in the US, do not contact, the Last worked with sort) reads the ranking's figures for the creators the
 * database left, in its fixed set of queries; a sort by a table figure reads those figures for every match in
 * the four queries the table uses. Every sort, name and date added included, is done here by sortCreators and
 * never by the database, so the order (and so the pages) is the same whichever filters are on, and A to Z is
 * the ranking's own A to Z: the database's collation puts capitals or punctuation elsewhere.
 */

export const CREATOR_SORTS = {
  name: "Name",
  added: "Date added",
  recent: "Last worked with",
  followers: "Followers",
  campaigns: "Campaigns",
  gifts: "Gifts",
  giftValue: "Gift value",
  content: "Content",
  views: "Views",
  clicks: "Clicks",
  orders: "Orders",
  sales: "Sales",
} as const;
export type CreatorSortKey = keyof typeof CREATOR_SORTS;
export const CREATOR_SORT_KEYS = Object.keys(CREATOR_SORTS) as CreatorSortKey[];

/** The Sort by menu's sections. Every sort is in exactly one. */
export const CREATOR_SORT_GROUPS: { label: string; keys: CreatorSortKey[] }[] = [
  { label: "Name and dates", keys: ["name", "added", "recent"] },
  { label: "Size", keys: ["followers"] },
  { label: "Our work with them", keys: ["campaigns", "gifts", "giftValue", "content"] },
  { label: "Results", keys: ["views", "clicks", "orders", "sales"] },
];

/** The sorts that read the table's own figures (creator-figures.ts) for every match. */
const FIGURE_SORTS = ["gifts", "giftValue", "content", "views", "clicks", "orders", "sales"] as const satisfies readonly CreatorSortKey[];
type FigureSort = (typeof FIGURE_SORTS)[number];
const isFigureSort = (sort: CreatorSortKey): sort is FigureSort => (FIGURE_SORTS as readonly string[]).includes(sort);

export const CREATORS_PAGE_SIZE = 100;

export type CreatorsParams = {
  /** The ranking's filters (its period always all time, its search and sort unused). */
  filters: RankingParams;
  sort: CreatorSortKey;
  reversed: boolean;
  archived: boolean;
  /** The search box: name, email, location or handle, as before. */
  q: string;
  page: number;
};

const firstOf = (raw: RawRankingParams, key: string): string | undefined => {
  const value = raw[key];
  return Array.isArray(value) ? value[0] : value;
};

/** The address bar choices, cleaned; anything unknown falls back to the default (name A to Z, active creators). */
export function creatorsParams(raw: RawRankingParams): CreatorsParams {
  const sort = firstOf(raw, "sort");
  return {
    // The ranking reads the filters; the list's own sort, search and page are read here, and it has no period.
    filters: rankingParams({ ...raw, sort: undefined, dir: undefined, period: undefined, q: undefined, page: undefined }),
    sort: CREATOR_SORT_KEYS.includes(sort as CreatorSortKey) ? (sort as CreatorSortKey) : "name",
    reversed: firstOf(raw, "dir") === "asc",
    archived: firstOf(raw, "archived") === "1",
    q: (firstOf(raw, "q") ?? "").trim(),
    page: Math.max(1, Number.parseInt(firstOf(raw, "page") ?? "1", 10) || 1),
  };
}

/** The choices back as an address bar query (defaults left out, lists comma-joined). */
export function creatorsQuery(params: CreatorsParams): Record<string, string | undefined> {
  return {
    ...rankingQuery(params.filters),
    // After the ranking's query, whose own search is always empty here.
    q: params.q || undefined,
    archived: params.archived ? "1" : undefined,
    sort: params.sort === "name" ? undefined : params.sort,
    dir: params.reversed ? "asc" : undefined,
    period: undefined,
    page: params.page > 1 ? String(params.page) : undefined,
  };
}

/** The defaults with the sort and its order kept: what "Clear all" goes to. */
export function creatorsCleared(params: CreatorsParams): CreatorsParams {
  return { ...creatorsParams({}), sort: params.sort, reversed: params.reversed };
}

/** How many filters are on, for the "Filter (3)" button: the ranking's count plus Show archived. */
export function creatorsActiveCount(params: CreatorsParams): number {
  return activeFilterCount(params.filters) + (params.archived ? 1 : 0);
}

/** Whether anything narrows the list (a filter, Show archived or the search). */
export function creatorsNarrowed(params: CreatorsParams): boolean {
  return creatorsActiveCount(params) > 0 || Boolean(params.q);
}

/** The last page for this many matches (1 when there are none). A page past it goes back to it. */
export function creatorsLastPage(matched: number): number {
  return Math.max(1, Math.ceil(matched / CREATORS_PAGE_SIZE));
}

/** Which message an empty table shows: filters (or Show archived) on, only a search, or no creators at all. */
export function creatorsEmptyKind(params: CreatorsParams): "filters" | "search" | "none" {
  if (creatorsActiveCount(params) > 0) return "filters";
  return params.q ? "search" : "none";
}

/** One chip per active choice, the ranking's words, each with the choices that remain when it is removed. */
export function creatorsChips(params: CreatorsParams, names: RankingNames): { label: string; without: CreatorsParams }[] {
  const chips: { label: string; without: CreatorsParams }[] = [];
  if (params.archived) chips.push({ label: "Archived creators", without: { ...params, archived: false, page: 1 } });
  for (const chip of filterChips(params.filters, names)) chips.push({ label: chip.label, without: { ...params, filters: chip.without, page: 1 } });
  if (params.q) chips.push({ label: `Search: ${params.q}`, without: { ...params, q: "", page: 1 } });
  return chips;
}

/** The Filter panel: Show archived first, then the ranking's groups without the Period. */
export function creatorsPanel(params: CreatorsParams, context: PanelContext): PanelGroup[] {
  const groups = filterPanel(params.filters, context, { period: false }).map((group) => ({
    ...group,
    controls: group.controls.map((control) =>
      control.kind !== "followers" && control.param === "gifts"
        ? // The filter keeps the ranking's rule; the Gifts column counts every gift that is not cancelled.
          { ...control, help: "Counts gifts that went out (shipped or delivered). The Gifts column also counts gifts still waiting for approval or ordering." }
        : control,
    ),
  }));
  return [
    {
      title: "Show",
      controls: [
        {
          kind: "select",
          param: "archived",
          label: "Which creators",
          value: params.archived ? "1" : "",
          options: [
            { value: "", label: "Active creators (default)" },
            { value: "1", label: "Archived creators" },
          ],
        },
      ],
    },
    ...groups,
  ];
}

/* ---------- Where the work is done ---------- */

/**
 * The calendar day `offset` days from today on the team's clock, as a plain date (UTC midnight), for a date-only
 * column such as amazonGmvAsOf. zoneDayStart's instant would not do there: the database turns it into a date by
 * dropping the time, which lands on the day before in India and would let in a figure exactly 90 days old.
 */
export function zoneCalendarDay(offset: number, now = new Date()): Date {
  return new Date(Date.parse(`${dayValueInZone(now)}T00:00:00Z`) + offset * 86400000);
}

/** A gift that went out, as a query: the same rule as giftWentOut in gift-value.ts. */
const GIFT_WENT_OUT: Prisma.GiftOrderWhereInput = {
  status: { not: "cancelled" },
  OR: [{ shippedAt: { not: null } }, { deliveredAt: { not: null } }, { status: { in: ["shipped", "delivered", "exception"] } }],
};

/** Whether a filter or sort needs the ranking's figures, which the database cannot answer alone. */
export function needsRankingRows(params: CreatorsParams): boolean {
  const f = params.filters;
  return f.grade.length > 0 || f.rate !== "any" || f.gifts === "two" || f.last !== "any" || f.links !== "any" || f.us !== "any" || f.dnc !== "any" || params.sort === "recent";
}

/**
 * Every filter the database can answer exactly, as one query inside the brand scope. Relation filters always
 * carry the scope's campaign filter, so another brand's campaigns, gifts and posts never count. Filters it
 * cannot answer (see needsRankingRows) are left to matchesFilters; some of them still narrow here first.
 */
export function creatorsWhere(view: BrandScope, params: CreatorsParams, now = new Date()): Prisma.InfluencerWhereInput {
  const f = params.filters;
  const and: Prisma.InfluencerWhereInput[] = [view.influencers, { archived: params.archived }];
  const inView = (link: Prisma.CampaignCreatorWhereInput) => ({ campaigns: { some: { AND: [view.creators, link] } } });
  if (params.q) and.push(creatorSearchWhere(params.q));

  // Worked with us: a gift that went out in one of the brand's campaigns (giftsEver > 0).
  const worked = inView({ giftOrders: { some: GIFT_WENT_OUT } });
  // Posted for us: a post on file or a delivered collaboration (all-time content > 0).
  const posted = inView({ OR: [{ posts: { some: {} } }, { status: { in: [...DELIVERED_STATUSES] } }] });
  if (f.worked === "yes" || f.gifts === "one" || f.gifts === "two" || f.posted === "no") and.push(worked);
  if (f.worked === "no" || f.gifts === "none") and.push({ NOT: worked });
  if (f.posted === "yes") and.push(posted);
  if (f.posted === "no") and.push({ NOT: posted });

  if (f.added !== "any") and.push({ createdAt: { gte: zoneDayStart(f.added === "30-days" ? -29 : -89, now) } });

  // Size goes by the biggest profile (topFollowers): one profile at least From, none above To. No figure is left out.
  if (f.minFollowers > 0 || f.maxFollowers !== null) {
    and.push({ profiles: { some: { followers: { gte: Math.max(1, f.minFollowers) } } } });
    if (f.maxFollowers !== null) and.push({ profiles: { none: { followers: { gt: f.maxFollowers } } } });
  }
  if (f.platform.length > 0) and.push({ profiles: { some: { platform: { in: f.platform } } } });

  if (f.tier.length > 0) {
    const noTier: Prisma.InfluencerWhereInput = { OR: [{ amazonTier: null }, { amazonTier: "" }] };
    const any: Prisma.InfluencerWhereInput[] = [];
    for (const tier of f.tier) {
      if (tier === "none") any.push(noTier);
      else if (tier === "any") any.push({ NOT: noTier });
      else any.push({ amazonTier: { equals: tier, mode: "insensitive" } });
    }
    and.push({ OR: any });
  }
  if (f.gmv === "yes") and.push({ amazonMonthlyGmvUsd: { not: null } });
  if (f.gmv === "none") and.push({ amazonMonthlyGmvUsd: null });
  if (f.gmv === "recent") and.push({ amazonMonthlyGmvUsd: { not: null }, amazonGmvAsOf: { gte: zoneCalendarDay(-89, now) } });

  if (f.email === "yes") and.push({ AND: [{ email: { not: null } }, { email: { not: "" } }] });
  if (f.email === "no") and.push({ OR: [{ email: null }, { email: "" }] });

  // Stage, owner, campaign, deal and reply mood: one campaign in view has to match them all (linkMatches).
  const link: Prisma.CampaignCreatorWhereInput[] = [];
  if (f.stage.length > 0) link.push({ status: { in: f.stage.flatMap((stage) => [...STAGES[stage].statuses]) } });
  if (f.owner) link.push({ ownerId: f.owner === "none" ? null : f.owner });
  if (f.campaign) link.push({ campaignId: f.campaign });
  if (f.deal !== "any") link.push({ collaborationType: f.deal === "none" ? null : f.deal });
  if (f.warmth !== "any") link.push(f.warmth === "none" ? { OR: [{ replyWarmth: null }, { replyWarmth: "" }] } : { replyWarmth: f.warmth });
  if (link.length > 0) and.push(inView({ AND: link }));

  return { AND: and };
}

/** What a creator is sorted by. Followers 0 means no figure. */
export type CreatorSortEntry = {
  id: string;
  name: string;
  added: Date;
  followers: number;
  campaigns: number;
  lastWorked: Date | null;
  figures: CreatorFigures | undefined;
};

/** The figure a sort reads, or null when the table shows a dash for it (those go last in both orders). */
export function creatorSortValue(entry: CreatorSortEntry, sort: CreatorSortKey): number | null {
  const figures = entry.figures;
  switch (sort) {
    case "name":
      return null;
    case "added":
      return entry.added.getTime();
    case "recent":
      return entry.lastWorked?.getTime() ?? null;
    case "followers":
      return entry.followers || null;
    case "campaigns":
      return entry.campaigns;
    // The table shows 0 for these, never a dash.
    case "gifts":
      return figures?.gifts ?? 0;
    case "content":
      return figures?.content ?? 0;
    case "giftValue":
      return figures?.giftValueUsd ?? null;
    case "views":
      return figures?.views ?? null;
    case "clicks":
      return figures?.clicks ?? null;
    case "orders":
      return figures?.orders ?? null;
    case "sales":
      return figures?.salesUsd ?? null;
  }
}

/**
 * Sorts in place: biggest or newest first (A to Z for the name), ties by name, then by id. Creators with no
 * figure for the sort stay at the end in both orders, as on the ranking. The one sort of the list: every page
 * of every view goes through it, so a creator never moves between pages when a filter is added.
 */
export function sortCreators<T extends CreatorSortEntry>(entries: T[], sort: CreatorSortKey, reversed = false): T[] {
  const byName = (a: T, b: T) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (sort === "name") return sortBlanksLast(entries, byName, () => false, reversed);
  const value = (entry: T) => creatorSortValue(entry, sort);
  return sortBlanksLast(entries, (a, b) => (value(b) ?? -1) - (value(a) ?? -1) || byName(a, b), (entry) => value(entry) === null, reversed);
}


/** Only the columns the table shows: a profile's bio and recent captions are large and unused here. */
function displaySelect(view: BrandScope) {
  return {
    id: true,
    name: true,
    email: true,
    profiles: { orderBy: { platform: "asc" }, select: { id: true, platform: true, handle: true, followers: true } },
    // Counts the campaigns this person can see, not another brand's.
    _count: { select: { campaigns: { where: view.creators } } },
  } satisfies Prisma.InfluencerSelect;
}

/** What the Status column needs from a creator's campaign link. */
const statusSelect = {
  id: true,
  influencerId: true,
  status: true,
  statusNote: true,
  statusNoteAt: true,
  statusNoteBy: true,
  campaign: { select: { name: true } },
} satisfies Prisma.CampaignCreatorSelect;

export type CreatorStatusLink = Prisma.CampaignCreatorGetPayload<{ select: typeof statusSelect }>;

/**
 * The campaign link each row's Status column shows and edits. A link the team wrote a note on comes first, so the note
 * stays in the list when the creator joins or moves in another campaign (clearing the note lets it go). Without a note
 * it is the most recently active campaign in view, the same one the creator card puts first (src/lib/creator-card-data.ts).
 * When the list is narrowed to one campaign (the Campaign drop-down), the row shows and edits that campaign's link.
 */
async function statusLinksFor(ids: string[], view: BrandScope, campaignId = ""): Promise<Map<string, CreatorStatusLink>> {
  const byCreator = new Map<string, CreatorStatusLink>();
  if (ids.length === 0) return byCreator;
  const links = await db.campaignCreator.findMany({
    where: { AND: [view.creators, { influencerId: { in: ids } }, campaignId ? { campaignId } : {}] },
    orderBy: [{ statusNoteAt: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }, { id: "asc" }],
    select: statusSelect,
  });
  for (const link of links) if (!byCreator.has(link.influencerId)) byCreator.set(link.influencerId, link);
  return byCreator;
}

export type CreatorsListResult = {
  rows: Prisma.InfluencerGetPayload<{ select: ReturnType<typeof displaySelect> }>[];
  figures: Map<string, CreatorFigures>;
  /** Each row's campaign link for the Status column; missing for a creator in no campaign in view. */
  statuses: Map<string, CreatorStatusLink>;
  /** Creators that pass every filter (all pages). */
  matched: number;
  /** Active (or archived) creators in view before any filter or search, for "Showing 37 of 1,355". */
  total: number;
  context: CreatorsPanelContext;
};

/** A campaign the Campaign drop-down offers: inside the brand scope, with its brand and whether it is still running. */
export type CampaignChoice = { id: string; name: string; brandId: string; status: CampaignStatus };
export type CreatorsPanelContext = PanelContext & { campaigns: CampaignChoice[] };

/** The Campaign drop-down's sections: running campaigns first, then finished ones, then the Bin. */
export function campaignChoiceGroups(campaigns: CampaignChoice[], prefixBrand: (brandId: string) => string = () => ""): { label: string; options: { value: string; label: string }[] }[] {
  const option = (campaign: CampaignChoice) => ({ value: campaign.id, label: prefixBrand(campaign.brandId) + campaign.name });
  const groups = [
    { label: "Running", options: campaigns.filter((campaign) => campaign.status !== "completed" && campaign.status !== "archived").map(option) },
    { label: "Finished", options: campaigns.filter((campaign) => campaign.status === "completed").map(option) },
    { label: "In the Bin", options: campaigns.filter((campaign) => campaign.status === "archived").map(option) },
  ];
  return groups.filter((group) => group.options.length > 0);
}

/** One page of the Creators list, filtered and sorted as chosen, with what the Filter panel can offer in this view. */
export async function loadCreatorsList(view: BrandScope, params: CreatorsParams, now = new Date()): Promise<CreatorsListResult> {
  const where = creatorsWhere(view, params, now);
  const skip = (params.page - 1) * CREATORS_PAGE_SIZE;
  const select = displaySelect(view);
  const withTotal = creatorsNarrowed(params) ? db.influencer.count({ where: { AND: [view.influencers, { archived: params.archived }] } }) : null;
  const options = panelContext(view);

  // Every match's sort figures, in a fixed handful of queries, then one page of rows. The database never orders
  // the list (see the note at the top): its collation is not the ranking's A to Z.
  const rankingNeeded = needsRankingRows(params);
  const [ranking, base, campaignCounts, allFigures] = await Promise.all([
    rankingNeeded ? loadRankingRows(view, where, null) : null,
    rankingNeeded ? null : db.influencer.findMany({ where, select: { id: true, name: true, createdAt: true, profiles: { select: { followers: true } } } }),
    params.sort === "campaigns" ? db.campaignCreator.groupBy({ by: ["influencerId"], where: { AND: [view.creators, { influencer: where }] }, _count: { _all: true } }) : null,
    isFigureSort(params.sort) ? creatorFiguresWhere(where, view) : null,
  ]);
  const counts = new Map((campaignCounts ?? []).map((row) => [row.influencerId, row._count._all]));
  const entries: CreatorSortEntry[] = ranking
    ? // The ranking's own filter check, without its search (the list's search already ran in the database).
      ranking.rows
        .filter((row) => matchesFilters(row, { ...params.filters, q: "" }, now))
        .map((row) => ({ id: row.id, name: row.name, added: row.added, followers: row.followers, campaigns: 0, lastWorked: row.lastCollaboration, figures: undefined }))
    : (base ?? []).map((row) => ({ id: row.id, name: row.name, added: row.createdAt, followers: topFollowers(row.profiles), campaigns: 0, lastWorked: null, figures: undefined }));
  for (const entry of entries) {
    entry.campaigns = counts.get(entry.id) ?? 0;
    entry.figures = allFigures?.get(entry.id);
  }
  sortCreators(entries, params.sort, params.reversed);

  const pageIds = entries.slice(skip, skip + CREATORS_PAGE_SIZE).map((entry) => entry.id);
  const [found, figures, total, context, statuses] = await Promise.all([
    pageIds.length > 0 ? db.influencer.findMany({ where: { AND: [view.influencers, { id: { in: pageIds } }] }, select }) : [],
    allFigures ?? creatorFiguresFor(pageIds, view),
    withTotal,
    options,
    statusLinksFor(pageIds, view, params.filters.campaign),
  ]);
  const byId = new Map(found.map((row) => [row.id, row]));
  const rows = pageIds.map((id) => byId.get(id)).filter((row) => row !== undefined);
  return { rows, figures, statuses, matched: entries.length, total: total ?? entries.length, context };
}

/** What the Filter panel can offer in this view: tiers, platforms, owners and campaigns inside the brand scope. */
async function panelContext(view: BrandScope): Promise<CreatorsPanelContext> {
  const brandIds = brandsIn(view).map((brand) => brand.id);
  const [tiers, platforms, owners, campaigns, attribution] = await Promise.all([
    db.influencer.findMany({ where: { AND: [view.influencers, { amazonTier: { not: null } }] }, distinct: ["amazonTier"], select: { amazonTier: true } }),
    db.socialProfile.findMany({ where: { influencer: view.influencers }, distinct: ["platform"], select: { platform: true } }),
    db.campaignCreator.findMany({ where: { AND: [view.creators, { ownerId: { not: null } }] }, distinct: ["ownerId"], select: { owner: { select: { id: true, name: true } } } }),
    db.campaign.findMany({ where: view.campaigns, select: { id: true, name: true, brandId: true, status: true }, orderBy: { name: "asc" } }),
    db.reportImport.findFirst({ where: { kind: "attribution", brandId: { in: brandIds } }, select: { id: true } }),
  ]);
  return {
    // filterPanel puts the tiers in the portal's order.
    tiers: [...new Set(tiers.map((row) => row.amazonTier?.trim().toLowerCase()).filter((tier): tier is string => Boolean(tier)))],
    platforms: platforms.map((row) => row.platform),
    owners: owners
      .map((row) => row.owner)
      .filter((owner) => owner !== null)
      .sort((a, b) => a.name.localeCompare(b.name)),
    campaigns,
    linksAvailable: attribution !== null,
  };
}
