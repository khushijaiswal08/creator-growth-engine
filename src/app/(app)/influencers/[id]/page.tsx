import type { CreatorStatus } from "@prisma/client";
import { cn } from "cn";
import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { notFound } from "next/navigation";
import { setInfluencerArchived } from "@/actions/influencers";
import { ActionMenu, MENU_ITEM_CLASS } from "@/components/action-menu";
import { ActivityList } from "@/components/activity-list";
import { AttributionLinkCard } from "@/components/attribution-link";
import { Avatar } from "@/components/avatar";
import { EditDetailsButton, LogReplyButton } from "@/components/creator-actions";
import { AmazonCreatorForm } from "@/components/creator-connections-form";
import { AddProfileForm, AddToCampaignForm, EditInfluencerForm } from "@/components/influencer-forms";
import { EnterGiftButton } from "@/components/gift-entry";
import { SelectionLinkEditor } from "@/components/selection-link-editor";
import { AddPostForm, CopyButton, LogReplyForm } from "@/components/journey-forms";
import { PostNumbersForm } from "@/components/post-numbers-form";
import { MessageButton, MessageComposer } from "@/components/message-button";
import { ProductPhoto } from "@/components/product-photo";
import { CreatorStatusPill, Pill } from "@/components/status-pill";
import { StatusSelect } from "@/components/status-select";
import { Tabs } from "@/components/tabs";
import { openAddress } from "@/lib/address-crypto";
import { amazonStorefrontUrl } from "@/lib/amazon-handle";
import { amazonShown } from "@/lib/brands";
import { isAmazonCreator } from "@/lib/channels";
import { suggestedAdGroupName } from "@/lib/amazon-reports";
import { conversionRate } from "@/lib/amazon-stats";
import { presignView } from "@/lib/content-storage";
import { dropboxWebUrl } from "@/lib/dropbox";
import { CONTENT_STATUS_LABELS, USAGE_LABELS } from "@/lib/content-upload";
import { appBaseUrl } from "@/lib/app-url";
import { activityOfInfluencer, allowed, viewed } from "@/lib/brand-scope";
import { LATEST_METRICS } from "@/lib/creator-card-data";
import { db } from "@/lib/db";
import { openCampaignIn } from "@/lib/due";
import { formatPlainDay } from "@/lib/creator-connections";
import { capitalize, formatCount, formatDay, formatDollars, isoDay, plural, timeAgo } from "@/lib/format";
import { TIER_ORDER } from "@/lib/ranking";
import { GIFT_STATUS_LABELS, GIFT_STATUS_TONES } from "@/lib/gifts";
import { CAMPAIGN_TIMINGS_SELECT, deliverySteps, suggestedTemplate } from "@/lib/next-action";
import { describeProduct } from "@/lib/product-list";
import { kindLabel } from "@/lib/product-kind";
import { displayHandle, PLATFORM_LABELS, PLATFORM_SHORT, profileUrl } from "@/lib/profile-url";
import { requireUser } from "@/lib/session";
import { CONTENT_STATUS_TONES, CREATOR_STATUS_LABELS, sendBlockedReason, USAGE_TONES } from "@/lib/status";
import { loadSuppressions } from "@/lib/suppression";
import { describeTrackRecord, trackRecordFor } from "@/lib/track-record";

export const metadata: Metadata = { title: "Creator" };

const ACTIVITY_LIMIT = 100;
const MESSAGE_LIMIT = 60;
const TIMELINE_SHOWN = 8;

// The journey as eight marks on one bar. Every status lands on one mark, on "not started", or on a closed outcome.
const STEPS = ["Contacted", "Replied", "Agreed", "Address in", "Shipped", "Delivered", "Content due", "Done"] as const;
const NOT_STARTED: ReadonlySet<CreatorStatus> = new Set(["discovered", "scored", "approved", "review_later"]);

function stepOf(status: CreatorStatus, delivered: boolean): number | "closed" | "not_started" {
  if (NOT_STARTED.has(status)) return "not_started";
  switch (status) {
    case "outreach_scheduled":
    case "contacted":
    case "follow_up_due":
      return 0;
    case "replied":
    case "interested":
    case "negotiating":
      return 1;
    case "agreed":
      return 2;
    case "address_collected":
      return 3;
    case "product_shipped":
      return delivered ? 5 : 4;
    case "content_expected":
      return 6;
    case "content_received":
    case "content_posted":
    case "completed":
      return 7;
    default:
      return "closed";
  }
}

/** Where the creator's content link stands: sent, opened, and whether anything came in. Opening alone never counts as content. */
function contentLinkLine(link: { uploadSentAt: Date | null; uploadOpenedAt: Date | null; contentAssets: unknown[]; posts: unknown[] }): string {
  const sent = link.uploadSentAt ? `Content link sent ${formatDay(link.uploadSentAt)}.` : "Content link not sent yet.";
  if (link.contentAssets.length > 0) return `${sent} ${link.contentAssets.length} ${link.contentAssets.length === 1 ? "file" : "files"} received.`;
  if (link.posts.length > 0) return `${sent} Post link received, no files yet.`;
  if (link.uploadOpenedAt) return `${sent} Opened ${formatDay(link.uploadOpenedAt)}, nothing sent yet.`;
  return link.uploadSentAt ? `${sent} Not opened yet.` : sent;
}

export default async function InfluencerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ notice?: string }>;
}) {
  const user = await requireUser();
  const { id } = await params;
  const { notice } = await searchParams;
  const now = new Date();

  // Whether this person may open the creator at all is decided by their own brand. What the page
  // then shows (campaigns, journeys, activity) follows the brand they are looking at, so the other
  // brand's work with the same creator never appears on a one-brand screen.
  const scope = allowed(user);
  const view = viewed(user);
  // A Ridhi view shows no Amazon handle, tier, sales or tracking links (10 Dec 2026, Yahika).
  const amazon = amazonShown(view.brandId);
  // Everything that needs only the id and the brand in view is read alongside the creator. The
  // access decision below still comes first: for a creator this person may not open, these
  // results are dropped and nothing of them is shown.
  const [influencer, activities, messages, allCampaigns, templates, elsewhere, postsSoFar, trackRecords] = await Promise.all([
    db.influencer.findFirst({
      where: { id, ...scope.influencers },
      include: {
        profiles: { orderBy: { platform: "asc" } },
        campaigns: {
          where: view.creators,
          orderBy: { createdAt: "desc" },
          include: {
            campaign: {
              select: {
                id: true,
                brandId: true,
                name: true,
                creatorConnections: true,
                ...CAMPAIGN_TIMINGS_SELECT,
              },
            },
            owner: { select: { name: true } },
            giftOrders: {
              where: { status: { not: "cancelled" } },
              orderBy: { createdAt: "desc" },
              include: { product: { select: { title: true, color: true, size: true, sku: true, imageUrl: true, price: true } } },
            },
            posts: {
              orderBy: { createdAt: "desc" },
              select: {
                id: true,
                url: true,
                format: true,
                postedAt: true,
                createdAt: true,
                hasDisclosure: true,
                mentionsBrand: true,
                productShown: true,
                metrics: LATEST_METRICS,
              },
            },
            attributionLinks: { where: { archived: false }, orderBy: { createdAt: "asc" }, select: { id: true, url: true, adGroupName: true, asin: true } },
            contentAssets: {
              where: { archived: false, status: { not: "uploading" } },
              orderBy: { receivedAt: "desc" },
              take: 30,
              select: { id: true, fileName: true, kind: true, contentType: true, storageKey: true, status: true, usageRights: true, receivedAt: true },
            },
          },
        },
      },
    }),
    db.activity.findMany({
      where: activityOfInfluencer(view, id),
      orderBy: { createdAt: "desc" },
      take: ACTIVITY_LIMIT,
      include: {
        user: { select: { name: true } },
        campaignCreator: { select: { campaign: { select: { name: true } } } },
      },
    }),
    db.message.findMany({
      where: { campaignCreator: { influencerId: id, ...view.creators } },
      orderBy: { sentAt: "desc" },
      take: MESSAGE_LIMIT,
      select: {
        id: true,
        campaignCreatorId: true,
        direction: true,
        channel: true,
        body: true,
        sentAt: true,
        user: { select: { name: true } },
        template: { select: { name: true } },
        campaignCreator: { select: { campaign: { select: { name: true } } } },
      },
    }),
    db.campaign.findMany({
      where: openCampaignIn(view),
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    db.template.findMany({
      // General templates; each campaign's own come with the Message window's check, for that creator's campaign only.
      where: { archived: false, campaignId: null },
      orderBy: { name: "asc" },
      select: { id: true, name: true, purpose: true, body: true },
    }),
    // Campaigns of the brand not on screen. Only the number is used, never their details.
    view.brandId ? db.campaignCreator.count({ where: { influencerId: id, NOT: view.creators } }) : 0,
    // Posts recorded so far across the brand in view, so Rachna can cheer the tenth.
    db.post.count({ where: { campaignCreator: view.creators } }),
    trackRecordFor([id], view),
  ]);
  if (!influencer) notFound();
  // Archiving hides a creator from everyone, so someone tied to one brand cannot do it to a shared creator.
  const mayArchive = scope.brandId === null || elsewhere === 0;

  const joined = new Set(influencer.campaigns.map((link) => link.campaignId));
  const openCampaigns = allCampaigns.filter((campaign) => !joined.has(campaign.id));
  const baseUrl = await appBaseUrl();
  const trackRecord = trackRecords.get(id);
  const record = describeTrackRecord(trackRecord);
  const messageProfiles = influencer.profiles.map(({ id, platform, handle }) => ({ id, platform, handle }));

  const links = influencer.campaigns.map((link) => ({ ...link, giftOrders: link.giftOrders.map((gift) => openAddress(gift)) }));
  const active = links[0] ?? null;
  const gifts = links.flatMap((link) => link.giftOrders.map((gift) => ({ ...gift, campaignName: link.campaign.name })));
  const posts = links.flatMap((link) => link.posts.map((post) => ({ ...post, campaignName: link.campaign.name })));
  // The lookups that need the loaded creator, run together.
  const [suppressions, linkStats, files] = await Promise.all([
    loadSuppressions([influencer]),
    // What Amazon Attribution counted for each of the active campaign's links, all time.
    active
      ? db.attributionStat
          .groupBy({ by: ["linkId"], where: { linkId: { in: active.attributionLinks.map((link) => link.id) } }, _sum: { clicks: true, purchases: true, productSales: true } })
          .then((rows) => new Map(rows.map((row) => [row.linkId, { clicks: row._sum.clicks ?? 0, purchases: row._sum.purchases ?? 0, sales: row._sum.productSales === null ? 0 : Number(row._sum.productSales) }])))
      : new Map<string, { clicks: number; purchases: number; sales: number }>(),
    // Signed view addresses, made only for this creator's files on a page the person may open; they expire within the hour.
    Promise.all(
      links.flatMap((link) => link.contentAssets.map(async (asset) => ({ ...asset, campaignName: link.campaign.name, viewUrl: await presignView(asset.storageKey, asset.contentType) }))),
    ),
  ]);
  const suppressed = suppressions.reasonFor(influencer);

  const followers = influencer.profiles.reduce<number | null>((best, profile) => (profile.followers !== null && (best === null || profile.followers > best) ? profile.followers : best), null);
  const engagement = influencer.profiles.find((profile) => profile.engagementRate !== null)?.engagementRate ?? null;
  const lastPost = influencer.profiles.reduce<Date | null>((best, profile) => (profile.lastPostAt && (!best || profile.lastPostAt > best) ? profile.lastPostAt : best), null);
  const gmv = influencer.amazonMonthlyGmvUsd === null ? null : Number(influencer.amazonMonthlyGmvUsd);
  const details = { id: influencer.id, name: influencer.name, email: influencer.email, location: influencer.location, usSignal: influencer.usSignal, notes: influencer.notes, affiliateQuote: influencer.affiliateQuote, amazonHandle: influencer.amazonHandle, amazon };

  const targetFor = (link: (typeof links)[number]) => ({
    campaignCreatorId: link.id,
    influencerName: influencer.name,
    status: link.status,
    profiles: messageProfiles,
    email: influencer.email,
    amazonCreator: isAmazonCreator(influencer),
    amazonHandle: influencer.amazonHandle,
    creatorConnections: link.campaign.creatorConnections,
    blockedReason: sendBlockedReason(link.status, suppressed, influencer.archived),
    purpose: suggestedTemplate(link.status, link.nextAction),
  });

  const timeline = activities.slice(0, TIMELINE_SHOWN);

  return (
    <MessageComposer templates={templates} senderName={user.name}>
      <p className="eyebrow mb-3">
        <Link href="/influencers" className="hover:text-foreground">
          Creators
        </Link>{" "}
        › {influencer.name}
      </p>

      {notice === "exists" ? (
        <p role="status" className="card mb-4 px-4 py-2.5 text-sm">
          That profile or Amazon handle was already in Setu, so the same creator was used instead of making a duplicate. If you picked a campaign, they are now in it.
        </p>
      ) : null}

      {/* Who they are, in one card. */}
      <header className="card mb-5 flex flex-wrap items-start gap-5 p-5">
        <Avatar name={influencer.name} className="size-16 text-[20px]" />
        <div className="grid min-w-0 flex-1 gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="mr-1">{influencer.name}</h1>
            {influencer.usSignal !== null && influencer.usSignal >= 80 ? <Pill tone="success">US confirmed</Pill> : influencer.usSignal !== null && influencer.usSignal >= 50 ? <Pill tone="neutral">US likely</Pill> : null}
            {amazon && influencer.amazonTier ? <Pill tone="neutral">Amazon: {influencer.amazonTier} tier</Pill> : null}
            {record ? <Pill tone={record.tone}>{record.text}</Pill> : null}
            {influencer.archived ? <Pill tone="neutral">Archived</Pill> : null}
            {suppressed ? <Pill tone="danger">Do not contact: {suppressed}</Pill> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            {influencer.profiles.map((profile) => (
              <a key={profile.id} href={profileUrl(profile.platform, profile.handle)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 font-semibold text-primary-text hover:underline" title={PLATFORM_LABELS[profile.platform]}>
                <span className="chip px-1.5 py-0 text-[11px]">{PLATFORM_SHORT[profile.platform]}</span>
                {displayHandle(profile.handle)}
              </a>
            ))}
            {amazon && influencer.amazonHandle ? (
              <a href={amazonStorefrontUrl(influencer.amazonHandle)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 font-semibold text-primary-text hover:underline" title="Amazon storefront">
                <span className="chip px-1.5 py-0 text-[11px]">Amazon</span>@{influencer.amazonHandle}
              </a>
            ) : null}
            {influencer.email ? <span className="text-muted-foreground">{influencer.email}</span> : null}
            {influencer.profiles.length === 0 && !influencer.email && !(amazon && influencer.amazonHandle) ? <span className="text-muted-foreground">No contact details yet</span> : null}
          </div>
          <dl className="mt-1 flex flex-wrap gap-x-7 gap-y-2">
            <Stat label="Followers" value={followers === null ? "–" : formatCount(followers)} />
            <Stat label="Engagement" value={engagement === null ? "–" : `${engagement}%`} />
            <Stat label="Location" value={influencer.location ?? "–"} />
            {amazon ? <Stat label="Amazon sales, monthly avg" value={gmv === null ? "–" : `${formatDollars(gmv)}${influencer.amazonGmvAsOf ? ` (as of ${formatPlainDay(influencer.amazonGmvAsOf)})` : ""}`} /> : null}
            <Stat label="Last post" value={lastPost ? timeAgo(lastPost, now) : "–"} />
            <Stat label="Content delivered" value={trackRecord && trackRecord.gifts > 0 ? `${trackRecord.delivered} of ${plural(trackRecord.gifts, "gift")}` : "–"} />
          </dl>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {active ? <LogReplyButton campaignCreatorId={active.id} campaignName={active.campaign.name} /> : null}
          {active ? <MessageButton target={targetFor(active)} size="default" variant="action" /> : null}
          <ActionMenu>
            {active?.giftOrders[0] ? (
              <Link href="/orders" className={MENU_ITEM_CLASS}>
                Open in Gifts
              </Link>
            ) : null}
            {active ? (
              <Link href={`/campaigns/${active.campaign.id}`} className={MENU_ITEM_CLASS}>
                Open the campaign board
              </Link>
            ) : null}
            {mayArchive ? (
              <form action={setInfluencerArchived.bind(null, influencer.id, !influencer.archived)}>
                <button type="submit" className={MENU_ITEM_CLASS}>
                  {influencer.archived ? "Restore from archive" : "Archive this creator"}
                </button>
              </form>
            ) : (
              <p className="px-3 py-2 text-xs text-muted-foreground">Also works with another brand, so only an admin can archive.</p>
            )}
          </ActionMenu>
        </div>
      </header>

      <Tabs
        tabs={[
          { key: "overview", label: "Overview" },
          { key: "messages", label: "Messages", count: messages.length },
          { key: "gifts", label: "Gifts", count: gifts.length },
          { key: "content", label: "Content", count: posts.length + files.length },
          { key: "history", label: "History", count: activities.length },
          { key: "notes", label: "Notes" },
        ]}
        panels={{
          overview: (
            <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] xl:grid-rows-[auto_1fr]">
              <div className="grid content-start gap-5">
                {links.length === 0 ? (
                  <section className="card p-5">
                    <h2>Journey</h2>
                    <p className="mt-2 text-muted-foreground">
                      {elsewhere > 0 && scope.brandId === null
                        ? "Not in a campaign of the brand you are looking at. Choose their brand at the top to see their work with this creator."
                        : "Not in any campaign yet."}
                    </p>
                    {openCampaigns.length > 0 ? <AddToCampaignForm influencerId={influencer.id} campaigns={openCampaigns} /> : null}
                  </section>
                ) : null}

                {links.map((link) => {
                  const gift = link.giftOrders[0];
                  const position = stepOf(link.status, Boolean(gift?.deliveredAt));
                  const firstOut = messages.filter((m) => m.campaignCreatorId === link.id && m.direction === "outbound").at(-1)?.sentAt ?? link.lastContactedAt;
                  const firstIn = link.repliedAt ?? messages.filter((m) => m.campaignCreatorId === link.id && m.direction === "inbound").at(-1)?.sentAt ?? null;
                  const moved = (to: string) => activities.filter((a) => a.campaignCreatorId === link.id && a.kind === "status_change" && a.body.includes(` to ${to}`)).at(-1)?.createdAt ?? null;
                  const dates: (Date | null)[] = [
                    firstOut,
                    firstIn,
                    moved("Agreed"),
                    gift?.createdAt ?? moved("Address collected"),
                    gift?.shippedAt ?? null,
                    gift?.deliveredAt ?? null,
                    link.contentDueAt,
                    link.posts[0]?.postedAt ?? link.posts[0]?.createdAt ?? moved("Completed") ?? moved("Content posted"),
                  ];
                  const sequence = link.status === "content_expected" && gift?.deliveredAt ? deliverySteps(gift.deliveredAt, link.campaign) : [];
                  const sentAfter = (from: Date, to: Date | null) => messages.some((m) => m.campaignCreatorId === link.id && m.direction === "outbound" && m.sentAt >= from && (!to || m.sentAt < to));

                  return (
                    <div key={link.id} className="grid gap-5">
                      <section className="card p-5">
                        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
                          <h2>Journey</h2>
                          <Link href={`/campaigns/${link.campaign.id}`} className="chip">
                            {link.campaign.name}
                          </Link>
                          <span className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
                            {link.owner ? `Owner: ${link.owner.name}` : "No owner yet"}
                            <StatusSelect campaignCreatorId={link.id} status={link.status} label={`Status in ${link.campaign.name}`} />
                          </span>
                        </div>
                        {position === "closed" ? (
                          <p>
                            <Pill tone={link.status === "on_hold" ? "neutral" : "danger"}>{link.status === "on_hold" ? "On hold" : `Closed: ${CREATOR_STATUS_LABELS[link.status]}`}</Pill>
                          </p>
                        ) : (
                          <ol className="grid grid-cols-4 gap-1.5 sm:grid-cols-8 sm:gap-2" aria-label="Journey steps">
                            {STEPS.map((label, index) => {
                              const state = position === "not_started" ? "todo" : index < position ? "done" : index === position ? "current" : "todo";
                              return (
                                <li key={label} className="grid gap-1.5" aria-current={state === "current" ? "step" : undefined}>
                                  <span aria-hidden className={cn("h-1.5 rounded-full", state === "todo" ? "bg-border" : state === "done" ? "bg-success-text" : "bg-primary")} />
                                  <span className={cn("text-[11px] leading-tight font-semibold sm:text-xs", state === "current" ? "text-primary-text" : state === "done" ? "text-foreground" : "text-muted-foreground")}>{label}</span>
                                  <span className="text-[11px] leading-tight text-muted-foreground">{state !== "todo" && dates[index] ? formatDay(dates[index]) : state === "todo" && index === 6 && dates[6] ? `by ${formatDay(dates[6])}` : ""}</span>
                                </li>
                              );
                            })}
                          </ol>
                        )}
                      </section>

                      <section className="card border-[#f1c7d4] bg-[#fffafb] p-5 dark:border-[color:var(--rachna-line)] dark:bg-primary-faint" data-rachna-point={link.nextAction ? `${link.nextAction} (${link.campaign.name})` : undefined}>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
                          <div className="min-w-0 flex-1">
                            <p className="label text-primary-text">
                              Next step{link.nextActionDueAt ? ` · ${link.waitingOn === "creator" ? "chase from" : "since"} ${formatDay(link.nextActionDueAt)}` : ""}
                            </p>
                            <p className="mt-0.5 text-[17px] font-bold">{link.nextAction ?? (position === "not_started" ? "Not contacted yet" : "Nothing more to do")}</p>
                            <p className="text-sm text-muted-foreground">
                              {link.lastContactedAt ? `Last message ${formatDay(link.lastContactedAt)}.` : "No message logged yet."}
                              {link.collaborationType ? ` ${link.collaborationType}` : ""}
                              {link.requestedFee !== null ? `, asked $${link.requestedFee}` : ""}
                              {link.approvedFee !== null ? `, approved $${link.approvedFee}` : ""}
                              {link.collaborationType || link.requestedFee !== null ? "." : ""}
                            </p>
                          </div>
                          {/* The button does the next step: a gift to approve or to order opens the gift itself, not a message (30 Nov 2026). */}
                          {link.nextAction === "Approve the gift order" || link.nextAction === "Place the Amazon order" ? (
                            <Button asChild size="default" variant="action">
                              <Link href={`/orders?status=${link.nextAction === "Approve the gift order" ? "needs_approval" : "approved"}&creator=${link.id}`}>{link.nextAction === "Approve the gift order" ? "Approve the items" : "Open the gift"}</Link>
                            </Button>
                          ) : (
                            <MessageButton target={targetFor(link)} size="default" variant="action" label="Open message" />
                          )}
                        </div>
                        {sequence.length > 0 ? (
                          <ol className="mt-4 grid gap-1 border-t border-[#f1c7d4] pt-3 dark:border-[color:var(--rachna-line)] text-sm">
                            {sequence.map((step, index) => {
                              const reached = now >= step.at;
                              const done = reached && sentAfter(step.at, sequence[index + 1]?.at ?? null);
                              const current = link.nextAction === step.action;
                              return (
                                <li key={step.action} className="grid grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-2">
                                  <span aria-hidden className={cn("font-bold", done ? "text-success-text" : current ? "text-primary-text" : "text-muted-foreground")}>{done ? "✓" : current ? "●" : "○"}</span>
                                  <span className={cn(current && "font-semibold")}>{step.action}</span>
                                  <span className={cn("text-xs", current ? "font-semibold text-primary-text" : "text-muted-foreground")}>
                                    {done ? "done" : current ? (reached ? "due now" : formatDay(step.at)) : reached ? "skipped" : formatDay(step.at)}
                                  </span>
                                </li>
                              );
                            })}
                          </ol>
                        ) : null}
                        {!gift && position !== "closed" ? (
                          <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-[#f1c7d4] pt-3 dark:border-[color:var(--rachna-line)] text-sm">
                            <p className="text-muted-foreground">
                              {link.selectionToken
                                ? link.selectionSentAt
                                  ? `Selection link sent ${formatDay(link.selectionSentAt)}. Waiting for the creator to choose.`
                                  : "The creator has not been sent their selection link yet. The Message button fills it in for you."
                                : "Selection link:"}{" "}
                              <span className="font-semibold text-foreground">
                                {link.selectionLimit > 1 ? `Up to ${link.selectionLimit} pieces` : "1 piece"}, {link.selectionProductIds.length > 0 ? `${link.selectionProductIds.length} chosen ${link.selectionProductIds.length === 1 ? "product" : "products"}` : "the campaign's products"}.
                              </span>
                            </p>
                            {link.selectionToken ? <CopyButton text={`${baseUrl}/select/${link.selectionToken}`} label="Copy selection link" /> : null}
                            <SelectionLinkEditor campaignCreatorId={link.id} creatorName={influencer.name} />
                          </div>
                        ) : null}
                        {link.uploadSentAt || link.uploadOpenedAt || link.dropboxFolder ? (
                          <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-[#f1c7d4] pt-3 dark:border-[color:var(--rachna-line)] text-sm">
                            <p className="text-muted-foreground">{contentLinkLine(link)}</p>
                            {link.dropboxFolder ? (
                              <a className="link" href={dropboxWebUrl(link.dropboxFolder)} target="_blank" rel="noopener noreferrer">
                                Open their Dropbox folder
                              </a>
                            ) : null}
                          </div>
                        ) : null}
                      </section>
                    </div>
                  );
                })}

                <section className="card p-5">
                  <div className="mb-2 flex items-center justify-between">
                    <h2>Timeline</h2>
                    <a href="#history" className="link text-xs">
                      Full history
                    </a>
                  </div>
                  {timeline.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Nothing logged yet.</p>
                  ) : (
                    <ol>
                      {timeline.map((item) => (
                        <li key={item.id} className="grid grid-cols-[28px_minmax(0,1fr)_auto] items-start gap-3 border-t py-2.5 first:border-0">
                          <span aria-hidden className={cn("flex size-7 items-center justify-center rounded-full text-[12px] font-bold", item.kind === "message_logged" ? "bg-primary-soft text-primary-text" : item.kind === "status_change" ? "bg-info-soft text-info-text" : "bg-surface-2 text-accent-text")}>
                            {item.kind === "message_logged" ? "✉" : item.kind === "status_change" ? "→" : "•"}
                          </span>
                          <p className="text-sm break-words">
                            <span className="font-semibold">{item.automated ? "Automation" : item.user.name}</span> · {item.body}
                          </p>
                          <span className="text-xs whitespace-nowrap text-muted-foreground">{formatDay(item.createdAt)}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>

              </div>

              <aside className="grid content-start gap-5 xl:row-span-2">
                {active?.giftOrders[0] ? (
                  <section className="card p-5">
                    <div className="mb-3 flex items-center justify-between">
                      <h2>Current gift</h2>
                      <Pill tone={GIFT_STATUS_TONES[active.giftOrders[0].status]}>{GIFT_STATUS_LABELS[active.giftOrders[0].status]}</Pill>
                    </div>
                    <GiftLine gift={active.giftOrders[0]} />
                    {active.giftOrders.length > 1 ? (
                      <p className="mt-2 text-xs text-muted-foreground">
                        {active.giftOrders.length - 1} earlier {active.giftOrders.length === 2 ? "gift" : "gifts"} in this campaign: see Gifts below.
                      </p>
                    ) : null}
                    <div className="mt-3">
                      <EnterGiftButton campaignCreatorId={active.id} campaignName={active.campaign.name} another />
                    </div>
                  </section>
                ) : active ? (
                  <section className="card p-5">
                    <h2>Gift</h2>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {active.selectionToken
                        ? "Nothing chosen yet. Waiting for the creator to use their selection link."
                        : "Nothing chosen yet. Once they agree, Message with the product selection template makes their private link."}{" "}
                      If they sent their choice and address by message instead, enter it here.
                    </p>
                    <div className="mt-3">
                      <EnterGiftButton campaignCreatorId={active.id} campaignName={active.campaign.name} />
                    </div>
                  </section>
                ) : null}

                <section className="card p-5">
                  <div className="mb-3 flex items-center justify-between">
                    <h2>About</h2>
                    <EditDetailsButton influencer={details} />
                  </div>
                  <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
                    <dt className="text-muted-foreground">Email</dt>
                    <dd className="break-words">{influencer.email ?? "Not known"}</dd>
                    <dt className="text-muted-foreground">Location</dt>
                    <dd>{influencer.location ?? "Not known"}</dd>
                    {amazon ? <dt className="text-muted-foreground">Amazon handle</dt> : null}
                    {amazon ? <dd>
                      {influencer.amazonHandle ? (
                        <a href={amazonStorefrontUrl(influencer.amazonHandle)} target="_blank" rel="noopener noreferrer" className="link">
                          @{influencer.amazonHandle}
                        </a>
                      ) : (
                        <span className="text-muted-foreground">None</span>
                      )}
                    </dd> : null}
                    <dt className="text-muted-foreground">US signal</dt>
                    <dd>{influencer.usSignal ?? "Not assessed"}</dd>
                    {amazon && (influencer.amazonTier || gmv !== null) ? (
                      <>
                        <dt className="text-muted-foreground">Amazon</dt>
                        <dd>
                          {[influencer.amazonTier ? `${influencer.amazonTier} tier` : null, gmv !== null ? `${formatDollars(gmv)} avg monthly` : null].filter(Boolean).join(", ")}
                          {influencer.amazonGmvDetail ? <span className="block text-xs text-muted-foreground">{influencer.amazonGmvDetail}</span> : null}
                          <span className="block text-xs text-muted-foreground">{influencer.amazonGmvAsOf ? `As of ${formatPlainDay(influencer.amazonGmvAsOf)}` : "No “as of” date on file"}</span>
                        </dd>
                      </>
                    ) : null}
                    <dt className="text-muted-foreground">Affiliate quote</dt>
                    <dd>{influencer.affiliateQuote ?? <span className="text-muted-foreground">None</span>}</dd>
                    <dt className="text-muted-foreground">Notes</dt>
                    <dd className="whitespace-pre-line">{influencer.notes ?? <span className="text-muted-foreground">None</span>}</dd>
                  </dl>
                  {amazon ? <details className="disclosure mt-4">
                    <summary>{influencer.amazonTier || gmv !== null ? "Update Amazon tier and sales" : "Add Amazon tier and sales"}</summary>
                    <AmazonCreatorForm influencerId={influencer.id} tier={influencer.amazonTier} gmvUsd={gmv} asOf={influencer.amazonGmvAsOf ? isoDay(influencer.amazonGmvAsOf) : null} tierOptions={TIER_ORDER} />
                  </details> : null}
                  <details className="disclosure mt-2">
                    <summary>Add another profile</summary>
                    <AddProfileForm influencerId={influencer.id} />
                  </details>
                </section>

                {links.length > 0 ? (
                  <section className="card p-5">
                    <h2 className="mb-3">Collaborations</h2>
                    <ul className="grid gap-2.5 text-sm">
                      {links.map((link) => (
                        <li key={link.id} className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <Link href={`/campaigns/${link.campaign.id}`} className="font-semibold hover:text-primary-text">
                              {link.campaign.name}
                            </Link>
                            <p className="truncate text-xs text-muted-foreground">
                              {link.giftOrders[0] ? [kindLabel(link.giftOrders[0].product.title), link.giftOrders[0].product.color].filter(Boolean).join(", ") : "No gift yet"}
                              {link.posts.length > 0 ? ` · ${plural(link.posts.length, "post")}` : ""}
                            </p>
                          </div>
                          <CreatorStatusPill status={link.status} />
                        </li>
                      ))}
                    </ul>
                    {openCampaigns.length > 0 ? (
                      <details className="mt-4">
                        <summary className="inline-flex h-8 cursor-pointer list-none items-center rounded-md border border-border-strong bg-surface px-3 text-[13px] font-semibold hover:bg-surface-2 [&::-webkit-details-marker]:hidden">Add to another campaign</summary>
                        <AddToCampaignForm influencerId={influencer.id} campaigns={openCampaigns} />
                      </details>
                    ) : null}
                  </section>
                ) : null}
              </aside>

              {/* Under the timeline on a laptop (its boxes need room), after the gift and About on a phone (30 Nov 2026). */}
              <div className="xl:col-start-1 xl:row-start-2">
                {active && amazon && amazonShown(active.campaign.brandId) ? (
                  <AttributionLinkCard
                    campaignCreatorId={active.id}
                    campaignName={active.campaign.name}
                    suggestedName={suggestedAdGroupName(influencer.profiles[0]?.platform ?? null, influencer.profiles[0]?.handle ?? null, active.id)}
                    links={active.attributionLinks.map((link) => {
                      const totals = linkStats.get(link.id) ?? { clicks: 0, purchases: 0, sales: 0 };
                      return { id: link.id, url: link.url, adGroupName: link.adGroupName, landing: link.asin ? `Product page ${link.asin}` : link.url ? "Amazon page" : "Linked by its Attribution name (no tracking link to copy)", ...totals, conversion: conversionRate(totals) };
                    })}
                  />
                ) : null}
              </div>
            </div>
          ),

          messages: (
            <section className="card overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3">
                <h2>Messages</h2>
                {active ? <MessageButton target={targetFor(active)} size="sm" variant="action" label="New message" /> : null}
              </div>
              {messages.length === 0 ? (
                <p className="px-5 py-10 text-center text-muted-foreground">No messages logged yet. Every message sent with the Message button, and every reply logged, shows here.</p>
              ) : (
                <ol className="grid gap-3 p-5">
                  {messages.map((message) => (
                    <li key={message.id} className={cn("max-w-[85%] rounded-lg border px-4 py-3", message.direction === "outbound" ? "justify-self-end bg-primary-soft/40" : "justify-self-start bg-surface-2/60")}>
                      <p className="mb-1 text-xs text-muted-foreground">
                        {message.direction === "outbound" ? `${message.user.name} sent` : `${influencer.name} replied`}
                        {message.template ? ` · ${message.template.name}` : ""} · {message.channel === "dm" ? "DM" : message.channel === "amazon" ? "Amazon Creator Connections" : "Email"} · {formatDay(message.sentAt)} · {message.campaignCreator.campaign.name}
                      </p>
                      <p className="text-sm whitespace-pre-line">{message.body}</p>
                    </li>
                  ))}
                </ol>
              )}
              {active ? (
                <details className="disclosure border-t px-5 py-4">
                  <summary>Log a reply</summary>
                  <div className="pt-3">
                    <LogReplyForm campaignCreatorId={active.id} />
                  </div>
                </details>
              ) : null}
            </section>
          ),

          gifts: (
            <section className="card overflow-hidden">
              <div className="flex items-center justify-between border-b px-5 py-3">
                <h2>Gifts</h2>
                <Link href="/orders" className="link text-xs">
                  Open Gifts
                </Link>
              </div>
              {gifts.length === 0 ? (
                <p className="px-5 py-10 text-center text-muted-foreground">No gift yet.</p>
              ) : (
                <ul className="grid gap-4 p-5">
                  {gifts.map((gift) => (
                    <li key={gift.id} className="grid gap-2">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-muted-foreground">{gift.campaignName}</span>
                        <Pill tone={GIFT_STATUS_TONES[gift.status]}>{GIFT_STATUS_LABELS[gift.status]}</Pill>
                      </div>
                      <GiftLine gift={gift} />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ),

          content: (
            <section className="card overflow-hidden">
              <div className="border-b px-5 py-3">
                <h2>Content</h2>
              </div>
              {files.length > 0 ? (
                <div className="border-b px-5 py-4">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <h3>Files from the creator</h3>
                    <Link href="/content" className="link text-xs">
                      Open the library
                    </Link>
                  </div>
                  <ul className="grid gap-1.5">
                    {files.map((asset) => (
                      <li key={asset.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                        <a className="link min-w-0 truncate font-semibold" href={asset.viewUrl} target="_blank" rel="noopener noreferrer">
                          {asset.fileName}
                        </a>
                        <span className="text-muted-foreground">
                          {asset.kind === "video" ? "Video" : asset.kind === "photo" ? "Photo" : "File"}
                          {asset.receivedAt ? ` · ${formatDay(asset.receivedAt)}` : ""} · {asset.campaignName}
                        </span>
                        <Pill tone={CONTENT_STATUS_TONES[asset.status]}>{CONTENT_STATUS_LABELS[asset.status]}</Pill>
                        {asset.usageRights ? <Pill tone={USAGE_TONES[asset.usageRights]}>{USAGE_LABELS[asset.usageRights]}</Pill> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {posts.length === 0 ? (
                <p className="px-5 pt-6 pb-2 text-center text-muted-foreground">{files.length === 0 ? "Nothing recorded yet. Message \u203a \u201cSend your files\u201d gives the creator a link to upload their videos and photos." : "No post links recorded yet."}</p>
              ) : (
                <ul className="grid gap-2 p-5 pb-0">
                  {posts.map((post) => (
                    <li key={post.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                      <a className="link" href={post.url} target="_blank" rel="noopener noreferrer">
                        {post.format ? capitalize(post.format) : "Post"}
                      </a>
                      <span className="text-muted-foreground">
                        {post.postedAt ? `posted ${formatDay(post.postedAt)}` : `recorded ${formatDay(post.createdAt)}`} · {post.campaignName}
                      </span>
                      {post.mentionsBrand ? <Pill tone="success">Brand tagged</Pill> : null}
                      {post.productShown ? <Pill tone="success">Product shown</Pill> : null}
                      {post.hasDisclosure ? <Pill tone="success">Disclosure</Pill> : null}
                      <div className="basis-full">
                        <PostNumbersForm amazon={amazon} postId={post.id} latest={post.metrics[0] ? { ...post.metrics[0], salesUsd: post.metrics[0].salesUsd === null ? null : Number(post.metrics[0].salesUsd) } : null} />
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {active ? (
                <div className="p-5">
                  <h3 className="mb-3">Record a post</h3>
                  <AddPostForm campaignCreatorId={active.id} postsSoFar={postsSoFar} />
                </div>
              ) : null}
            </section>
          ),

          history: (
            <section className="card overflow-hidden">
              <div className="flex items-center justify-between border-b px-5 py-3">
                <h2>History</h2>
                <span className="text-xs text-muted-foreground">{activities.length === ACTIVITY_LIMIT ? `Latest ${ACTIVITY_LIMIT}` : `${activities.length} entries`}</span>
              </div>
              <ActivityList items={activities} />
            </section>
          ),

          notes: (
            <section className="card p-5">
              <h2 className="mb-1">Notes and details</h2>
              <p className="text-sm text-muted-foreground">Anything the team should know before the next message: preferred colours, posting days, how they like to be approached.</p>
              <EditInfluencerForm influencer={details} />
            </section>
          ),
        }}
      />
    </MessageComposer>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-[15px] font-bold">{value}</dd>
    </div>
  );
}

function GiftLine({
  gift,
}: {
  gift: {
    id: string;
    status: keyof typeof GIFT_STATUS_LABELS;
    shippedAt: Date | null;
    deliveredAt: Date | null;
    city: string;
    state: string;
    carrier: string | null;
    trackingNumber: string | null;
    approvalNote: string | null;
    product: { title: string; color: string | null; size: string | null; sku: string; imageUrl: string | null; price: { toString(): string } | null };
  };
}) {
  const place = [gift.city, gift.state].filter(Boolean).join(", ");
  return (
    <div className="flex items-start gap-3">
      <ProductPhoto url={gift.product.imageUrl} size={56} className="size-14 shrink-0 rounded-md" />
      <div className="grid min-w-0 gap-0.5 text-sm">
        <p className="font-semibold">{describeProduct(gift.product)}</p>
        <p className="text-xs text-muted-foreground">
          SKU {gift.product.sku}
          {gift.product.price ? ` · $${gift.product.price.toString()}` : ""}
        </p>
        <p className="text-xs text-muted-foreground">
          {gift.deliveredAt ? `Delivered ${formatDay(gift.deliveredAt)}` : gift.shippedAt ? `Shipped ${formatDay(gift.shippedAt)}` : "Not shipped yet"}
          {place ? ` to ${place}` : ""}
          {gift.carrier || gift.trackingNumber ? ` · ${[gift.carrier, gift.trackingNumber].filter(Boolean).join(" ")}` : ""}
        </p>
        {gift.approvalNote && gift.status === "needs_approval" ? <p className="text-xs text-warning-text">Needs approval: {gift.approvalNote}</p> : null}
        <Link href="/orders" className="link text-xs">
          Open in Gifts
        </Link>
      </div>
    </div>
  );
}
