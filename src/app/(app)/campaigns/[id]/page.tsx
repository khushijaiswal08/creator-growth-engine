import { withBase } from "@/lib/base-path";
import type { CreatorStatus, Platform, Prisma, TemplatePurpose } from "@prisma/client";
import { cn } from "cn";
import { Check, ChevronRight, GripVertical, Plus, Search } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CampaignRemoval } from "@/components/campaign-removal";
import { ActionMenu, MENU_ITEM_CLASS } from "@/components/action-menu";
import { Avatar } from "@/components/avatar";
import { BoardFilter, type BoardFilters } from "@/components/board-filter";
import { DiscoveryPanel } from "@/components/discovery-panel";
import { MarketplaceSearch } from "@/components/marketplace-search";
import { marketplaceSearchOptions } from "@/lib/marketplace-options";
import { AutomationSettingsForm, CampaignBriefForm, CreatorConnectionsCampaignForm } from "@/components/journey-forms";
import { CampaignTemplateForm, FeaturedProductsForm } from "@/components/campaign-messages-forms";
import { MessageButton, MessageComposer } from "@/components/message-button";
import { EmptyRow } from "@/components/panel";
import { PipelineBoard, type BoardCard } from "@/components/pipeline-board";
import { marketplaceFields, missingMarketplaceSettings } from "@/lib/fetching/adapters/creator-marketplace";
import { marketplaceConnection } from "@/lib/meta-connection";
import { isWarmth } from "@/lib/reply-reader";
import { ProfileLinks } from "@/components/profile-links";
import { ScoringButton } from "@/components/scoring-button";
import { CampaignStatusPill, CreatorStatusPill } from "@/components/status-pill";
import { StatusSelect } from "@/components/status-select";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { allowed } from "@/lib/brand-scope";
import { amazonShown, brandName } from "@/lib/brands";
import { isAmazonCreator, REACHABLE_INFLUENCER_SELECT } from "@/lib/channels";
import { creatorSearchWhere } from "@/lib/creator-search";
import { db } from "@/lib/db";
import { RUN_STATUS_LABELS, SOURCE_LABELS } from "@/lib/discovery";
import { formatCalendarDay, formatDateTime, formatDay } from "@/lib/format";
import { suggestedTemplate } from "@/lib/next-action";
import { CLOSED_STATUSES, LANES } from "@/lib/pipeline";
import { OFFER_STATUS_WHERE } from "@/lib/product-list";
import { PLATFORMS } from "@/lib/profile-url";
import { kindLabel, kindLabels } from "@/lib/product-kind";
import { moveFeaturedProduct, removeFeaturedProduct, setCampaignTemplateArchived, writeCampaignVersion } from "@/actions/campaign-messages";
import { inSavedOrder, MAX_FEATURED } from "@/lib/campaign-messages";
import { PURPOSE_LABELS, TEMPLATE_VAR_HELP, TEMPLATE_VARS } from "@/lib/template";
import { unscoredWhere } from "@/lib/scoring";
import { requireUser } from "@/lib/session";
import { CREATOR_STATUS_LABELS, CREATOR_STATUSES, parseCreatorStatus, sendBlockedReason } from "@/lib/status";
import { loadSuppressions } from "@/lib/suppression";

export const metadata: Metadata = { title: "Campaign" };

const PAGE_SIZE = 100;
const VIEWS = ["board", "list", "messages", "discovery", "settings"] as const;
type View = (typeof VIEWS)[number];

// Discovery calls outside APIs from a Server Action on this page.
export const maxDuration = 300;

type Query = { view?: string; pasted?: string; added?: string; status?: string; q?: string; page?: string; mine?: string; owner?: string; platform?: string; followers?: string };

export default async function CampaignPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Query> }) {
  const user = await requireUser();
  const { id } = await params;
  const query = await searchParams;
  const isAdmin = user.role === "admin";
  const filter = parseCreatorStatus(query.status ?? "");
  const q = (query.q ?? "").trim();
  const mine = query.mine === "1";
  const filters: BoardFilters = {
    owner: query.owner ?? "",
    platform: PLATFORMS.includes(query.platform as Platform) ? (query.platform as Platform) : "",
    followers: /^\d+$/.test(query.followers ?? "") ? query.followers! : "",
  };
  const page = Math.max(1, Number.parseInt(query.page ?? "1", 10) || 1);
  const requested = (VIEWS as readonly string[]).includes(query.view ?? "") ? (query.view as View) : filter ? "list" : "board";
  const view: View = (requested === "discovery" || requested === "settings") && !isAdmin ? "board" : requested;

  // Everything the toolbar narrows: search, owner, platform, followers, "only mine".
  const influencerWhere: Prisma.InfluencerWhereInput = {
    ...(q ? creatorSearchWhere(q) : {}),
    ...(filters.platform || filters.followers
      ? { profiles: { some: { ...(filters.platform ? { platform: filters.platform as Platform } : {}), ...(filters.followers ? { followers: { gte: Number(filters.followers) } } : {}) } } }
      : {}),
  };
  const narrowed = Object.keys(influencerWhere).length > 0;
  const ownerId = mine ? user.id : filters.owner || null;
  const base: Prisma.CampaignCreatorWhereInput = { campaignId: id, ...(ownerId ? { ownerId } : {}), ...(narrowed ? { influencer: influencerWhere } : {}) };
  const now = new Date();

  // The access check runs alongside the reads, which are all keyed by this campaign id. Another brand's
  // campaign is "not found" for someone tied to one brand, exactly like one that does not exist, and
  // notFound() throws the other results away before anything renders.
  const [campaign, counts, templates, owners, board, list] = await Promise.all([
    db.campaign.findFirst({ where: { id, ...allowed(user).campaigns } }),
    db.campaignCreator.groupBy({ by: ["status"], where: { campaignId: id }, _count: { _all: true } }),
    db.template.findMany({ where: { archived: false, campaignId: null }, orderBy: { name: "asc" }, select: { id: true, name: true, purpose: true, body: true } }),
    db.user.findMany({ where: { isSystem: false, ownedCreators: { some: { campaignId: id } } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    view === "board" ? loadBoard(base, influencerWhere, now) : null,
    view === "list" ? loadList(base, filter, page) : null,
  ]);
  if (!campaign) notFound();
  const countByStatus = new Map(counts.map((row) => [row.status, row._count._all]));
  const total = counts.reduce((sum, row) => sum + row._count._all, 0);
  const toReview = (countByStatus.get("discovered") ?? 0) + (countByStatus.get("scored") ?? 0);

  const tabHref = (target: View) => (target === "board" ? `/campaigns/${id}` : `/campaigns/${id}?view=${target}`);
  const keep = new URLSearchParams();
  if (q) keep.set("q", q);
  if (mine) keep.set("mine", "1");
  if (filters.owner) keep.set("owner", filters.owner);
  if (filters.platform) keep.set("platform", filters.platform);
  if (filters.followers) keep.set("followers", filters.followers);

  return (
    <>
      <p className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-muted-foreground">
        <Link href="/campaigns" className="hover:text-foreground">
          Campaigns
        </Link>
        <ChevronRight aria-hidden className="size-3.5" strokeWidth={2.4} />
        {brandName(campaign.brandId)}
      </p>
      <header className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 title={campaign.brief}>{campaign.name}</h1>
            <CampaignStatusPill status={campaign.status} />
          </div>
          {campaign.deadline || campaign.targetPosts !== null ? (
            <p className="mt-1 text-[14px] font-medium text-muted-foreground">
              {[campaign.deadline ? `Deadline ${formatCalendarDay(campaign.deadline)}` : null, campaign.targetPosts !== null ? `Target ${campaign.targetPosts} posts` : null].filter(Boolean).join(" · ")}
            </p>
          ) : null}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2.5">
          {view === "board" || view === "list" ? (
            <>
              <BoardFilter owners={owners} values={filters} view={view} q={q} mine={mine} />
              <form method="get">
                {view === "list" ? <input type="hidden" name="view" value="list" /> : null}
                {filter ? <input type="hidden" name="status" value={filter} /> : null}
                {q ? <input type="hidden" name="q" value={q} /> : null}
                {filters.owner ? <input type="hidden" name="owner" value={filters.owner} /> : null}
                {filters.platform ? <input type="hidden" name="platform" value={filters.platform} /> : null}
                {filters.followers ? <input type="hidden" name="followers" value={filters.followers} /> : null}
                {mine ? null : <input type="hidden" name="mine" value="1" />}
                <Button type="submit" variant="outline" aria-pressed={mine} className={cn(mine && "border-primary bg-primary-faint text-primary")}>
                  {mine ? <Check className="size-4" strokeWidth={2.6} /> : null}
                  Only mine
                </Button>
              </form>
            </>
          ) : null}
          <Button asChild variant="action">
            <Link href={`/influencers/new?campaignId=${campaign.id}`}>
              <Plus className="size-[17px]" strokeWidth={2.2} />
              Add creator
            </Link>
          </Button>
          <ActionMenu>
            <a href={withBase(`/campaigns/${campaign.id}/export`)} className={MENU_ITEM_CLASS}>
              Export CSV
            </a>
            <Link href={`/campaigns/${campaign.id}/review`} className={MENU_ITEM_CLASS}>
              Open the review queue
            </Link>
            {campaign.status !== "completed" && campaign.status !== "archived" ? (
              <Link href={`/influencers/invite-back?campaign=${campaign.id}`} className={MENU_ITEM_CLASS}>
                Invite back proven creators
              </Link>
            ) : null}
            {isAdmin ? (
              <Link href={tabHref("discovery")} className={MENU_ITEM_CLASS}>
                Run discovery or scoring
              </Link>
            ) : null}
            {isAdmin ? (
              <Link href={`${tabHref("settings")}#remove`} className={MENU_ITEM_CLASS}>
                {campaign.status === "archived" ? "Restore campaign" : total === 0 ? "Delete campaign" : "Archive campaign"}
              </Link>
            ) : null}
          </ActionMenu>
        </div>
      </header>

      <nav id="campaign-tabs" aria-label="Campaign sections" className="tabs mb-5">
        <Link href={tabHref("board")} className="tab" aria-current={view === "board" ? "true" : undefined}>
          Board
        </Link>
        <Link href={tabHref("list")} className="tab" aria-current={view === "list" ? "true" : undefined}>
          List
        </Link>
        <Link href={`/campaigns/${campaign.id}/review`} className="tab">
          Review queue <span className={cn("count-pill", toReview > 0 && "bg-warning-soft text-warning-text")}>{toReview}</span>
        </Link>
        <Link href={tabHref("messages")} className="tab" aria-current={view === "messages" ? "true" : undefined}>
          Products & messages
        </Link>
        {isAdmin ? (
          <Link href={tabHref("discovery")} className="tab" aria-current={view === "discovery" ? "true" : undefined}>
            Discovery
          </Link>
        ) : null}
        {isAdmin ? (
          <Link href={tabHref("settings")} className="tab" aria-current={view === "settings" ? "true" : undefined}>
            Settings
          </Link>
        ) : null}
      </nav>

      {view === "board" || view === "list" ? (
        <div id="board-toolbar" className="mb-4 flex flex-wrap items-center gap-3">
          <form method="get" className="relative">
            {view === "list" ? <input type="hidden" name="view" value="list" /> : null}
            {filter ? <input type="hidden" name="status" value={filter} /> : null}
            {mine ? <input type="hidden" name="mine" value="1" /> : null}
            {filters.owner ? <input type="hidden" name="owner" value={filters.owner} /> : null}
            {filters.platform ? <input type="hidden" name="platform" value={filters.platform} /> : null}
            {filters.followers ? <input type="hidden" name="followers" value={filters.followers} /> : null}
            <label htmlFor="q" className="sr-only">
              Search creators in this campaign
            </label>
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3.5 size-[17px] -translate-y-1/2 text-muted-foreground" strokeWidth={2} />
            <input id="q" name="q" type="search" defaultValue={q} placeholder={view === "board" ? "Search this board" : "Search creators"} className="h-[42px] w-[300px] max-w-full rounded-xl border bg-surface pr-3 pl-11 text-sm font-medium outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-[3px] focus-visible:ring-ring/20 max-md:h-11" />
          </form>
          {q || mine || filters.owner || filters.platform || filters.followers ? (
            <Link href={tabHref(view)} className="link text-sm">
              Clear filters
            </Link>
          ) : null}
          <span className="ml-auto flex items-center gap-3 text-[12.5px] font-semibold text-faint">
            <span>
              {total.toLocaleString("en-US")} {total === 1 ? "creator" : "creators"}
              {board && board.due > 0 ? ` · ${board.due} need you today` : null}
            </span>
            {view === "board" ? (
              <span className="hidden items-center gap-1.5 md:inline-flex">
                <GripVertical className="size-4" strokeWidth={2} />
                Drag a card to move it
              </span>
            ) : null}
          </span>
        </div>
      ) : null}

      {board ? <BoardView campaignId={id} data={board} keep={keep} templates={templates} senderName={user.name} now={now} creatorConnections={campaign.creatorConnections} /> : null}
      {list ? <ListView campaignId={id} data={list} keep={keep} filter={filter} page={page} countByStatus={countByStatus} total={total} templates={templates} senderName={user.name} now={now} creatorConnections={campaign.creatorConnections} /> : null}
      {view === "messages" ? <MessagesView campaign={campaign} pasted={count(query.pasted)} added={count(query.added)} /> : null}
      {view === "discovery" && isAdmin ? <DiscoveryView campaign={campaign} /> : null}
      {view === "settings" && isAdmin ? <SettingsView campaign={campaign} creators={total} /> : null}
    </>
  );
}

type Templates = { id: string; name: string; purpose: TemplatePurpose; body: string }[];

const DONE_STATUSES: CreatorStatus[] = [...LANES[LANES.length - 1].statuses, ...CLOSED_STATUSES];

/** The board's cards, its done counts, and how many need someone today (" · 3 need you today" on the toolbar). */
async function loadBoard(base: Prisma.CampaignCreatorWhereInput, influencer: Prisma.InfluencerWhereInput, now: Date) {
  const [rows, done, due] = await Promise.all([
    db.campaignCreator.findMany({
      where: { ...base, status: { notIn: DONE_STATUSES }, influencer: { ...influencer, archived: false } },
      orderBy: [{ nextActionDueAt: "asc" }, { influencer: { name: "asc" } }],
      select: {
        id: true,
        status: true,
        nextAction: true,
        nextActionDueAt: true,
        waitingOn: true,
        fitScore: true,
        replyWarmth: true,
        replyRead: true,
        influencer: { select: REACHABLE_INFLUENCER_SELECT },
      },
    }),
    db.campaignCreator.groupBy({ by: ["status"], where: { ...base, status: { in: DONE_STATUSES } }, _count: { _all: true } }),
    db.campaignCreator.count({ where: { ...base, status: { notIn: CLOSED_STATUSES }, nextActionDueAt: { lte: now }, waitingOn: { not: "creator" } } }),
  ]);
  return { rows, done, due };
}

async function BoardView({
  campaignId,
  data: { rows, done },
  keep,
  templates,
  senderName,
  now,
  creatorConnections,
}: {
  campaignId: string;
  data: Awaited<ReturnType<typeof loadBoard>>;
  keep: URLSearchParams;
  templates: Templates;
  senderName: string;
  now: Date;
  /** An Amazon Creator Connections campaign: Send message starts on Amazon (7 Dec 2026). */
  creatorConnections: boolean;
}) {
  const suppressions = await loadSuppressions(rows.map((row) => row.influencer));
  const cards: BoardCard[] = rows.map((row) => {
    const suppressed = suppressions.reasonFor(row.influencer);
    const first = row.influencer.profiles[0];
    return {
      id: row.id,
      influencerId: row.influencer.id,
      name: row.influencer.name,
      handle: first ? `@${first.handle}` : null,
      followers: first?.followers ?? null,
      status: row.status,
      nextAction: row.nextAction,
      dueAt: row.nextActionDueAt,
      waitingOn: row.waitingOn,
      fitScore: row.fitScore,
      warmth: isWarmth(row.replyWarmth) ? row.replyWarmth : null,
      readSummary: row.replyRead,
      profiles: row.influencer.profiles.map(({ id, platform, handle }) => ({ id, platform, handle })),
      email: row.influencer.email,
      amazonCreator: isAmazonCreator(row.influencer),
      amazonHandle: row.influencer.amazonHandle,
      creatorConnections,
      blockedReason: sendBlockedReason(row.status, suppressed),
      purpose: suggestedTemplate(row.status, row.nextAction),
    };
  });
  // Posted and completed first, then the closed outcomes by size.
  const doneRows = done.map((row) => ({ status: row.status, count: row._count._all })).sort((a, b) => Number(CLOSED_STATUSES.includes(a.status)) - Number(CLOSED_STATUSES.includes(b.status)) || b.count - a.count);
  const list = new URLSearchParams(keep);
  list.set("view", "list");

  return (
    <MessageComposer templates={templates} senderName={senderName}>
      <PipelineBoard cards={cards} done={doneRows} reviewHref={`/campaigns/${campaignId}/review`} listHref={`/campaigns/${campaignId}?${list}`} now={now} />
    </MessageComposer>
  );
}

/** One page of the list, and how many rows match in all. */
async function loadList(base: Prisma.CampaignCreatorWhereInput, filter: CreatorStatus | null, page: number) {
  const where: Prisma.CampaignCreatorWhereInput = { ...base, ...(filter ? { status: filter } : {}) };
  const [creators, matching] = await Promise.all([
    db.campaignCreator.findMany({
      where,
      orderBy: [{ influencer: { name: "asc" } }, { id: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      // Only what a row shows or the send checks read: the full influencer row carries notes and GMV detail.
      select: {
        id: true,
        status: true,
        lastContactedAt: true,
        nextAction: true,
        nextActionDueAt: true,
        waitingOn: true,
        owner: { select: { name: true } },
        influencer: {
          select: {
            id: true,
            name: true,
            location: true,
            archived: true,
            email: true,
            amazonTier: true,
            amazonHandle: true,
            profiles: { orderBy: { platform: "asc" }, select: { id: true, platform: true, handle: true, followers: true } },
          },
        },
      },
    }),
    db.campaignCreator.count({ where }),
  ]);
  return { creators, matching };
}

async function ListView({
  campaignId,
  data: { creators, matching },
  keep,
  filter,
  page,
  countByStatus,
  total,
  templates,
  senderName,
  now,
  creatorConnections,
}: {
  campaignId: string;
  data: Awaited<ReturnType<typeof loadList>>;
  keep: URLSearchParams;
  filter: CreatorStatus | null;
  page: number;
  countByStatus: Map<CreatorStatus, number>;
  total: number;
  templates: Templates;
  senderName: string;
  now: Date;
  /** An Amazon Creator Connections campaign: Send message starts on Amazon (7 Dec 2026). */
  creatorConnections: boolean;
}) {
  const suppressions = await loadSuppressions(creators.map((creator) => creator.influencer));
  const lastPage = Math.max(1, Math.ceil(matching / PAGE_SIZE));

  // Links keep the search and filters; changing the status goes back to page 1.
  const listHref = (status: CreatorStatus | null, target = 1) => {
    const next = new URLSearchParams(keep);
    next.set("view", "list");
    if (status) next.set("status", status);
    if (target > 1) next.set("page", String(target));
    return `/campaigns/${campaignId}?${next}`;
  };

  return (
    <section className="card overflow-hidden">
      <nav aria-label="Filter by status" className="flex flex-wrap gap-1.5 border-b px-4 py-3">
        <Link href={listHref(null)} aria-current={filter === null ? "true" : undefined} className="chip">
          All <span className="tabular-nums">{total}</span>
        </Link>
        {CREATOR_STATUSES.filter((status) => countByStatus.has(status) || status === filter).map((status) => (
          <Link key={status} href={listHref(status)} aria-current={status === filter ? "true" : undefined} className="chip">
            {CREATOR_STATUS_LABELS[status]} <span className="tabular-nums">{countByStatus.get(status) ?? 0}</span>
          </Link>
        ))}
        <span className="ml-auto self-center text-xs text-muted-foreground tabular-nums">{matching === 0 ? "0 creators" : `${(page - 1) * PAGE_SIZE + 1}-${Math.min(page * PAGE_SIZE, matching)} of ${matching}`}</span>
      </nav>

      <MessageComposer templates={templates} senderName={senderName}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Creator</TableHead>
              <TableHead>Profiles</TableHead>
              <TableHead>Stage</TableHead>
              <TableHead>Owner</TableHead>
              <TableHead>Last contacted</TableHead>
              <TableHead>Next step</TableHead>
              <TableHead className="text-right">Move / message</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {creators.length === 0 ? (
              <EmptyRow colSpan={7}>{filter ? `No creators with status ${CREATOR_STATUS_LABELS[filter]}.` : "No creators match. Clear the search or the filters, or add one."}</EmptyRow>
            ) : (
              creators.map((creator) => {
                const { influencer } = creator;
                const suppressed = suppressions.reasonFor(influencer);
                const blockedReason = sendBlockedReason(creator.status, suppressed, influencer.archived);
                const late = Boolean(creator.nextActionDueAt && creator.nextActionDueAt <= now && creator.waitingOn !== "creator");
                return (
                  <TableRow key={creator.id}>
                    <TableCell>
                      <div className="flex items-center gap-2.5">
                        <Avatar name={influencer.name} />
                        <div className="min-w-0">
                          <Link href={`/influencers/${influencer.id}`} className="font-semibold hover:text-primary-text">
                            {influencer.name}
                          </Link>
                          {influencer.location ? <div className="text-xs text-muted-foreground">{influencer.location}</div> : null}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <ProfileLinks profiles={influencer.profiles} amazonHandle={influencer.amazonHandle} />
                    </TableCell>
                    <TableCell>
                      <CreatorStatusPill status={creator.status} />
                    </TableCell>
                    <TableCell>{creator.owner?.name ?? <span className="text-muted-foreground">Unassigned</span>}</TableCell>
                    <TableCell className="text-muted-foreground">{formatDay(creator.lastContactedAt) || "–"}</TableCell>
                    <TableCell className="min-w-48 max-w-64 whitespace-normal">
                      {creator.nextAction ? (
                        <>
                          {creator.nextAction}
                          {creator.nextActionDueAt ? (
                            <div className={cn("text-xs", late ? "font-semibold text-danger-text" : "text-muted-foreground")}>
                              {late ? "due since " : "from "}
                              {formatDay(creator.nextActionDueAt)}
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-muted-foreground">None</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-2">
                        <StatusSelect campaignCreatorId={creator.id} status={creator.status} label={`Status for ${influencer.name}`} />
                        <MessageButton
                          target={{
                            campaignCreatorId: creator.id,
                            influencerName: influencer.name,
                            status: creator.status,
                            profiles: influencer.profiles.map(({ id, platform, handle }) => ({ id, platform, handle })),
                            email: influencer.email,
                            amazonCreator: isAmazonCreator(influencer),
                            amazonHandle: influencer.amazonHandle,
                            creatorConnections,
                            blockedReason,
                            purpose: suggestedTemplate(creator.status, creator.nextAction),
                          }}
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </MessageComposer>

      {lastPage > 1 ? (
        <div className="flex items-center justify-between border-t px-4 py-2.5">
          <span className="text-sm text-muted-foreground">
            Page {Math.min(page, lastPage)} of {lastPage}
          </span>
          <div className="flex gap-2">
            {page > 1 ? (
              <Button asChild size="sm" variant="outline">
                <Link href={listHref(filter, Math.min(page - 1, lastPage))}>Previous</Link>
              </Button>
            ) : null}
            {page < lastPage ? (
              <Button asChild size="sm" variant="outline">
                <Link href={listHref(filter, page + 1)}>Next</Link>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

/**
 * A campaign's own products and messages (5 Dec 2026, Yahika: "Christmas 2026" sends Christmas pieces with
 * Christmas wording). Anyone on the campaign's brand may change them, like the campaign's timers.
 */
/** A small whole number from the address, or null. */
function count(value: string | undefined): number | null {
  return value && /^\d{1,3}$/.test(value) ? Number(value) : null;
}

async function MessagesView({
  campaign,
  pasted = null,
  added = null,
}: {
  campaign: { id: string; name: string; brandId: string; featuredProductIds: string[]; creatorConnections: boolean };
  /** Product lines pasted on the New campaign form, and how many became products (8 Dec 2026). */
  pasted?: number | null;
  added?: number | null;
}) {
  const [found, offered, general, own, settings] = await Promise.all([
    campaign.featuredProductIds.length > 0
      ? db.product.findMany({
          where: { id: { in: campaign.featuredProductIds }, brandId: campaign.brandId },
          select: { id: true, asin: true, title: true, color: true, size: true, stock: true, imageUrl: true, archived: true, giftable: true },
        })
      : [],
    // The same rule the selection link uses (giftableProductsWhere), so the page says exactly what creators will see.
    campaign.featuredProductIds.length > 0
      ? db.product.findMany({ where: { AND: [OFFER_STATUS_WHERE.offered, { brandId: campaign.brandId }, { id: { in: campaign.featuredProductIds } }] }, select: { id: true } })
      : [],
    db.template.findMany({ where: { campaignId: null, archived: false }, orderBy: { name: "asc" }, select: { id: true, name: true, purpose: true, body: true } }),
    db.template.findMany({ where: { campaignId: campaign.id }, orderBy: { name: "asc" }, select: { id: true, name: true, purpose: true, body: true, archived: true, replacesId: true } }),
    db.brandSettings.findUnique({ where: { brandId: campaign.brandId }, select: { amazonStoreUrl: true } }),
  ]);
  const products = inSavedOrder(campaign.featuredProductIds, found);
  const versionOf = new Map(own.filter((t) => t.replacesId && !t.archived).map((t) => [t.replacesId!, t]));
  // Campaign-only messages, and versions whose general template was archived since (still editable here).
  const extras = own.filter((t) => !t.replacesId || !general.some((g) => g.id === t.replacesId));
  const usesStore = own.some((t) => !t.archived && t.body.includes("{store_link}"));
  const offeredIds = new Set(offered.map((p) => p.id));
  const hidden = (product: (typeof products)[number]) => !offeredIds.has(product.id);
  const stockText = (product: (typeof products)[number]) =>
    product.archived
      ? "Not live on Amazon"
      : !product.giftable
        ? "Switched off for creators"
        : product.stock === 0
          ? "Out of stock"
          : hidden(product)
            ? "No link or photo, so it is not on the selection link"
            : product.stock === null
              ? "Stock not known"
              : `${product.stock} in stock`;

  return (
    <div className="grid gap-5">
      {pasted !== null && added !== null ? (
        <p role="status" className={cn("rounded-md px-4 py-3 text-sm", added === pasted ? "bg-success-soft text-success-text" : "bg-warning-soft text-warning-text")}>
          Campaign created. {added} of the {pasted} product {pasted === 1 ? "link was" : "links were"} added to its selection link.
          {added < pasted ? " Paste the others again in the box below to see why they were left out." : ""}
        </p>
      ) : null}
      {/* Here, not in the admin-only Settings tab (7 Dec 2026): the person running the campaign (Aditi) switches it herself. */}
      {/* Not for a brand with no Amazon tools (Ridhi, 10 Dec 2026). */}
      {amazonShown(campaign.brandId) ? (
        <section className="card overflow-hidden">
          <div className="border-b px-4 py-3">
            <h2>Amazon Creator Connections</h2>
          </div>
          <CreatorConnectionsCampaignForm campaignId={campaign.id} on={campaign.creatorConnections} />
        </section>
      ) : null}
      <section className="card overflow-hidden">
        <div className="border-b px-4 py-3">
          <h2>Products for this campaign</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {"{campaign_products}"} lists these in messages, in this order, and the selection link offers only these. With none, the selection link offers every product as before.
          </p>
        </div>
        {products.length > 0 ? (
          <ul className="divide-y">
            {products.map((product, index) => (
              <li key={product.id} className="flex items-center gap-3 px-4 py-2.5">
                {product.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element -- small Amazon photos, as on the Products page
                  <img src={product.imageUrl} alt="" className="size-11 shrink-0 rounded-lg border object-cover" />
                ) : (
                  <span aria-hidden className="size-11 shrink-0 rounded-lg border bg-muted" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold">{[product.color, kindLabel(product.title), product.size].filter(Boolean).join(" · ")}</p>
                  <p className={cn("text-xs", hidden(product) ? "text-destructive" : "text-muted-foreground")}>
                    {stockText(product)}
                    {product.asin ? ` · ${product.asin}` : " · no ASIN, so it is left out of messages"}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <form action={moveFeaturedProduct.bind(null, campaign.id, product.id, "up")}>
                    <Button type="submit" size="xs" variant="ghost" disabled={index === 0} aria-label="Move up">
                      ↑
                    </Button>
                  </form>
                  <form action={moveFeaturedProduct.bind(null, campaign.id, product.id, "down")}>
                    <Button type="submit" size="xs" variant="ghost" disabled={index === products.length - 1} aria-label="Move down">
                      ↓
                    </Button>
                  </form>
                  <form action={removeFeaturedProduct.bind(null, campaign.id, product.id)}>
                    <Button type="submit" size="xs" variant="outline">
                      Remove
                    </Button>
                  </form>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        {products.length > 0 && offeredIds.size === 0 ? (
          <p role="alert" className="border-t px-4 py-2.5 text-sm text-destructive">
            None of these can be chosen right now, so the selection link shows nothing. Add an in-stock product, or remove them all to offer every product again.
          </p>
        ) : null}
        <div className="border-t p-4">
          <FeaturedProductsForm campaignId={campaign.id} full={products.length >= MAX_FEATURED} />
        </div>
      </section>

      <section className="card overflow-hidden">
        <div className="border-b px-4 py-3">
          <h2>Messages for this campaign</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">In this campaign the Message window uses these versions; messages without one use the general text.</p>
        </div>
        <ul className="divide-y">
          {general.map((template) => {
            const version = versionOf.get(template.id);
            return (
              <li key={template.id} className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">{template.name}</span>
                  <span className="text-xs text-muted-foreground">{PURPOSE_LABELS[template.purpose]}</span>
                  <span className={cn("text-xs font-semibold", version ? "text-primary" : "text-muted-foreground")}>{version ? `${campaign.name} version` : "General text"}</span>
                  <div className="ml-auto">
                    {version ? (
                      <form action={setCampaignTemplateArchived.bind(null, campaign.id, version.id, true)}>
                        <Button type="submit" size="xs" variant="outline">
                          Use the general message again
                        </Button>
                      </form>
                    ) : (
                      <form action={writeCampaignVersion.bind(null, campaign.id, template.id)}>
                        <Button type="submit" size="xs" variant="soft">
                          Write a {campaign.name} version
                        </Button>
                      </form>
                    )}
                  </div>
                </div>
                {version ? (
                  // Open while it still has the general text, so a version just written shows the text to change.
                  <details className="mt-1" open={version.body === template.body}>
                    <summary className="link cursor-pointer text-sm">Edit the {campaign.name} version</summary>
                    <CampaignTemplateForm campaignId={campaign.id} template={version} />
                  </details>
                ) : null}
              </li>
            );
          })}
          {extras.map((template) => (
            <li key={template.id} className="px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn("text-sm font-semibold", template.archived && "text-muted-foreground line-through")}>{template.name}</span>
                <span className="text-xs text-muted-foreground">{PURPOSE_LABELS[template.purpose]}</span>
                <span className="text-xs font-semibold text-primary">
                  {template.replacesId ? `${campaign.name} version (general message no longer used)` : `Only in ${campaign.name}`}
                </span>
                <div className="ml-auto">
                  <form action={setCampaignTemplateArchived.bind(null, campaign.id, template.id, !template.archived)}>
                    <Button type="submit" size="xs" variant="outline">
                      {template.archived ? "Use again" : "Stop using"}
                    </Button>
                  </form>
                </div>
              </div>
              {template.archived ? null : (
                <details className="mt-1">
                  <summary className="link cursor-pointer text-sm">Edit</summary>
                  <CampaignTemplateForm campaignId={campaign.id} template={template} />
                </details>
              )}
            </li>
          ))}
        </ul>
        <details className="border-t px-4 py-3">
          <summary className="link cursor-pointer text-sm font-semibold">Add a message only for this campaign</summary>
          <CampaignTemplateForm campaignId={campaign.id} />
        </details>
        <div className="border-t px-4 py-3">
          <p className="mb-1.5 text-xs font-semibold text-muted-foreground">Placeholders</p>
          <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[max-content_minmax(0,1fr)]">
            {/* No {name} or {sender}: messages open without a greeting and speak as the brand (Khushi, 5 Dec 2026). */}
            {TEMPLATE_VARS.filter((name) => name !== "name" && name !== "sender").map((name) => (
              <div key={name} className="contents">
                <dt className="font-mono">{`{${name}}`}</dt>
                <dd className="text-muted-foreground">{TEMPLATE_VAR_HELP[name]}</dd>
              </div>
            ))}
          </dl>
          {usesStore && !settings?.amazonStoreUrl ? (
            <p className="mt-2 text-xs text-destructive">
              A message here uses {"{store_link}"}, but this brand has no Amazon store page yet. Add it in{" "}
              <Link href="/settings" className="link">
                Settings
              </Link>
              .
            </p>
          ) : null}
        </div>
      </section>
    </div>
  );
}

async function DiscoveryView({ campaign }: { campaign: { id: string; nicheKeywords: string[]; negativeKeywords: string[] } }) {
  const [runs, unscored, connection] = await Promise.all([
    db.discoveryRun.findMany({ where: { campaignId: campaign.id }, orderBy: { startedAt: "desc" }, take: 8, include: { startedBy: { select: { name: true } } } }),
    db.campaignCreator.count({ where: unscoredWhere(campaign.id) }),
    marketplaceConnection().catch(() => null),
  ]);
  // Only who the search runs as goes to the browser, never the token.
  const searchAccount = connection ? { igUsername: connection.igUsername, source: connection.source } : null;
  return (
    <div className="grid gap-5">
      <section className="card overflow-hidden">
        <div className="border-b px-4 py-3">
          <h2>Find and score creators</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Searches by the campaign&apos;s keywords{campaign.nicheKeywords.length > 0 ? `: ${campaign.nicheKeywords.join(", ")}` : " (none set yet)"}
            {campaign.negativeKeywords.length > 0 ? `; avoiding ${campaign.negativeKeywords.join(", ")}` : ""}.
          </p>
        </div>
        <DiscoveryPanel campaignId={campaign.id} hasKeywords={campaign.nicheKeywords.length > 0} marketplace={{ missing: missingMarketplaceSettings(), fields: marketplaceFields() }} />
        <div className="border-t p-4">
          <ScoringButton campaignId={campaign.id} unscored={unscored} />
        </div>
      </section>
      <MarketplaceSearch campaignId={campaign.id} account={searchAccount} options={marketplaceSearchOptions()} />
      {runs.length > 0 ? (
        <section className="card overflow-hidden">
          <div className="border-b px-4 py-3">
            <h2>Recent runs</h2>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Run</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Result</TableHead>
                <TableHead className="text-right">Found</TableHead>
                <TableHead className="text-right">New</TableHead>
                <TableHead className="text-right">Already yours</TableHead>
                <TableHead className="text-right">Skipped</TableHead>
                <TableHead className="text-right">Quota</TableHead>
                <TableHead>Note</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.map((run) => (
                <TableRow key={run.id}>
                  <TableCell>
                    {formatDateTime(run.startedAt)}
                    <div className="text-xs text-muted-foreground">{run.startedBy.name}</div>
                  </TableCell>
                  <TableCell>{SOURCE_LABELS[run.source]}</TableCell>
                  <TableCell>{RUN_STATUS_LABELS[run.status]}</TableCell>
                  <TableCell className="text-right tabular-nums">{run.found}</TableCell>
                  <TableCell className="text-right tabular-nums">{run.added}</TableCell>
                  <TableCell className="text-right tabular-nums">{run.alreadyKnown}</TableCell>
                  <TableCell className="text-right tabular-nums">{run.skipped}</TableCell>
                  <TableCell className="text-right tabular-nums">{run.quotaUsed}</TableCell>
                  <TableCell className="max-w-md whitespace-normal text-muted-foreground">{run.note}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      ) : null}
    </div>
  );
}

async function SettingsView({
  campaign,
  creators,
}: {
  creators: number;
  campaign: {
    id: string;
    name: string;
    status: string;
    brandId: string;
    brief: string;
    nicheKeywords: string[];
    negativeKeywords: string[];
    giftArticles: string[];
    followUpAfterDays: number;
    maxFollowUps: number;
    closeAfterDays: number;
    arrivalCheckDays: number;
    selectionWaitDays: number;
    deliveryWaitDays: number;
    contentReminderDays: number;
    contentDueDays: number;
    noContentAfterDays: number;
    creatorConnections: boolean;
  };
}) {
  const [articles, discoveryRuns] = await Promise.all([
    db.product.findMany({ where: { ...OFFER_STATUS_WHERE.offered, brandId: campaign.brandId }, distinct: ["title"], orderBy: { title: "asc" }, select: { title: true } }),
    db.discoveryRun.count({ where: { campaignId: campaign.id } }),
  ]);
  return (
    <div className="grid gap-5">
      <section className="card p-5">
        <h2>Brief and keywords</h2>
        <CampaignBriefForm campaignId={campaign.id} brief={campaign.brief} niche={campaign.nicheKeywords} avoid={campaign.negativeKeywords} />
      </section>
      <section className="card overflow-hidden">
        <div className="border-b px-4 py-3">
          <h2>Timers and which products creators may choose</h2>
        </div>
        <AutomationSettingsForm
          campaignId={campaign.id}
          values={{
            followUpAfterDays: campaign.followUpAfterDays,
            maxFollowUps: campaign.maxFollowUps,
            closeAfterDays: campaign.closeAfterDays,
            arrivalCheckDays: campaign.arrivalCheckDays,
            selectionWaitDays: campaign.selectionWaitDays,
            deliveryWaitDays: campaign.deliveryWaitDays,
            contentReminderDays: campaign.contentReminderDays,
            contentDueDays: campaign.contentDueDays,
            noContentAfterDays: campaign.noContentAfterDays,
          }}
          articles={kindLabels(articles.map((product) => product.title)).sort((a, b) => a.localeCompare(b))}
          chosenArticles={campaign.giftArticles}
        />
      </section>
      <CampaignRemoval campaignId={campaign.id} name={campaign.name} creators={creators} discoveryRuns={discoveryRuns} archived={campaign.status === "archived"} />
    </div>
  );
}
