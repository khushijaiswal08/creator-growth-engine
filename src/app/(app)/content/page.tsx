import type { ContentStatus, CreatorStatus, Prisma } from "@prisma/client";
import { ExternalLink } from "lucide-react";
import { AddPostDialog } from "@/components/add-post-dialog";
import type { Metadata } from "next";
import Link from "next/link";
import { Avatar } from "@/components/avatar";
import { ContentCard, type ContentCardData } from "@/components/content-card";
import { CreatorName } from "@/components/creator-card";
import { PageHeader } from "@/components/panel";
import { CreatorStatusPill, Pill } from "@/components/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { viewed } from "@/lib/brand-scope";
import { brandsLabel } from "@/lib/brands";
import { presignView, storageMode } from "@/lib/content-storage";
import { dropboxConfigured } from "@/lib/dropbox";
import { PostSuggestions, type PostSuggestion } from "@/components/post-suggestions";
import { CONTENT_STATUS_LABELS, USAGE_LABELS } from "@/lib/content-upload";
import { db } from "@/lib/db";
import { openCampaignIn } from "@/lib/due";
import { formatDay } from "@/lib/format";
import { describeProduct } from "@/lib/product-list";
import { profileLabel, profileUrl } from "@/lib/profile-url";
import { requireUser } from "@/lib/session";

export const metadata: Metadata = { title: "Content" };

const POST_LIMIT = 100;
const MISSING_LIMIT = 100;

/** The gift went out (or the files came in) and no post link is on record yet. "No content" is kept: the team may still find the post. */
const NEEDS_POST_LINK = ["product_shipped", "content_expected", "content_received", "no_content"] as const satisfies readonly CreatorStatus[];
const FILE_LIMIT = 60;

/** Every status that counts as a file in the library (an unfinished upload is not one). */
const LIBRARY_STATUSES = ["received", "approved", "changes_requested"] as const satisfies readonly ContentStatus[];

const FILE_FILTERS = [
  { key: "review", label: "To review", statuses: ["received"] },
  { key: "approved", label: "Approved", statuses: ["approved"] },
  { key: "changes", label: "Changes asked", statuses: ["changes_requested"] },
  { key: "all", label: "All files", statuses: LIBRARY_STATUSES },
] as const satisfies readonly { key: string; label: string; statuses: readonly ContentStatus[] }[];

const megabytes = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(0.1, bytes / 1e6).toFixed(1)} MB`);

const FORMAT_LABELS: Record<string, string> = { reel: "Reel", story: "Story", post: "Feed post", carousel: "Carousel", video: "Video", short: "Short", pin: "Pin" };

/**
 * Two tabs: the library of creators' original files (sent through their
 * upload link, each with what the creator allows and the team's decision)
 * and every post recorded, newest first.
 */
export default async function ContentPage({ searchParams }: { searchParams: Promise<{ campaign?: string; tab?: string; files?: string }> }) {
  const user = await requireUser();
  const view = viewed(user);
  const params = await searchParams;

  const loadCampaigns = () => db.campaign.findMany({ where: openCampaignIn(view), orderBy: { name: "asc" }, select: { id: true, name: true } });
  // A ?campaign= choice is checked against this list before it narrows anything (an unknown or
  // out-of-scope id falls back to every campaign); without one, the list loads alongside the rest.
  const known = params.campaign ? await loadCampaigns() : null;
  const chosen = known?.find((campaign) => campaign.id === params.campaign) ?? null;
  const tab = params.tab === "posts" || params.tab === "missing" ? params.tab : "files";
  const filter = FILE_FILTERS.find((option) => option.key === params.files) ?? FILE_FILTERS[0];
  const creatorScope: Prisma.CampaignCreatorWhereInput = { ...view.creators, ...(chosen ? { campaignId: chosen.id } : {}) };
  const inScope: Prisma.ContentAssetWhereInput = { archived: false, campaignCreator: creatorScope };
  const postsWhere: Prisma.PostWhereInput = { campaignCreator: creatorScope };
  const link = (next: { tab?: string; files?: string; campaign?: string | null }) => {
    const query = new URLSearchParams();
    const nextTab = next.tab ?? tab;
    if (nextTab !== "files") query.set("tab", nextTab);
    const nextFiles = next.files ?? (nextTab === "files" ? filter.key : undefined);
    if (nextTab === "files" && nextFiles && nextFiles !== "review") query.set("files", nextFiles);
    const campaignId = next.campaign === undefined ? chosen?.id : next.campaign;
    if (campaignId) query.set("campaign", campaignId);
    return `/content${query.size ? `?${query}` : ""}`;
  };

  // Creators who have the gift and no post on record: a teammate can find the post on Instagram and paste its link.
  const missingWhere: Prisma.CampaignCreatorWhereInput = {
    ...creatorScope,
    AND: [{ campaign: { status: { not: "archived" } } }],
    status: { in: [...NEEDS_POST_LINK] },
    influencer: { archived: false },
    posts: { none: {} },
  };

  const [campaigns, fileCounts, assets, posts, total, missing, missingTotal] = await Promise.all([
    known ?? loadCampaigns(),
    db.contentAsset.groupBy({ by: ["status"], where: { ...inScope, status: { not: "uploading" } }, _count: { _all: true } }),
    tab === "files"
      ? db.contentAsset.findMany({
          where: { ...inScope, status: { in: [...filter.statuses] } },
          orderBy: { receivedAt: "desc" },
          take: FILE_LIMIT,
          select: {
            id: true,
            kind: true,
            fileName: true,
            contentType: true,
            sizeBytes: true,
            storageKey: true,
            status: true,
            usageRights: true,
            postUrl: true,
            receivedAt: true,
            creatorNote: true,
            reviewNote: true,
            reviewedBy: { select: { name: true } },
            product: { select: { title: true, color: true, size: true } },
            campaignCreator: { select: { campaign: { select: { name: true } }, influencer: { select: { id: true, name: true } } } },
          },
        })
      : Promise.resolve([]),
    tab === "posts"
      ? db.post.findMany({
          where: postsWhere,
          orderBy: [{ postedAt: "desc" }, { createdAt: "desc" }],
          take: POST_LIMIT,
          select: {
            id: true,
            url: true,
            format: true,
            postedAt: true,
            createdAt: true,
            hasDisclosure: true,
            mentionsBrand: true,
            productShown: true,
            collabInvite: true,
            socialProfile: { select: { platform: true, handle: true } },
            campaignCreator: { select: { campaign: { select: { id: true, name: true } }, influencer: { select: { id: true, name: true } } } },
          },
        })
      : Promise.resolve([]),
    db.post.count({ where: postsWhere }),
    tab === "missing"
      ? db.campaignCreator.findMany({
          where: missingWhere,
          orderBy: [{ contentDueAt: { sort: "asc", nulls: "last" } }, { updatedAt: "desc" }],
          take: MISSING_LIMIT,
          select: {
            id: true,
            status: true,
            contentDueAt: true,
            campaign: { select: { id: true, name: true } },
            influencer: { select: { id: true, name: true, profiles: { select: { platform: true, handle: true }, orderBy: { platform: "asc" } } } },
          },
        })
      : Promise.resolve([]),
    db.campaignCreator.count({ where: missingWhere }),
  ]);
  const countOf = (statuses: readonly ContentStatus[]) => fileCounts.filter((row) => statuses.includes(row.status)).reduce((sum, row) => sum + row._count._all, 0);
  const files = countOf(LIBRARY_STATUSES);

  // Signed addresses are made here, on the server, only for files this person may see; they expire within the hour.
  const cards: ContentCardData[] = await Promise.all(
    assets.map(async (asset) => ({
      id: asset.id,
      kind: asset.kind,
      fileName: asset.fileName,
      sizeLabel: megabytes(asset.sizeBytes),
      status: asset.status as ContentCardData["status"],
      statusLabel: CONTENT_STATUS_LABELS[asset.status],
      usage: asset.usageRights,
      usageLabel: asset.usageRights ? USAGE_LABELS[asset.usageRights] : null,
      viewUrl: await presignView(asset.storageKey, asset.contentType),
      inDropbox: asset.storageKey.startsWith("dropbox:"),
      downloadUrl: await presignView(asset.storageKey, asset.contentType, asset.fileName),
      creator: asset.campaignCreator.influencer,
      campaign: asset.campaignCreator.campaign.name,
      product: asset.product ? describeProduct(asset.product) : null,
      postUrl: asset.postUrl,
      receivedLabel: asset.receivedAt ? formatDay(asset.receivedAt) : "",
      creatorNote: asset.creatorNote,
      reviewNote: asset.status === "changes_requested" ? asset.reviewNote : null,
      reviewedBy: asset.reviewedBy?.name ?? null,
    })),
  );

  // Posts the post finder suggests for this view's creators, waiting for a person.
  const found = await db.postCandidate.findMany({
    where: { status: "suggested", campaignCreator: creatorScope },
    orderBy: { postedAt: "desc" },
    take: 30,
    select: {
      id: true,
      url: true,
      caption: true,
      postedAt: true,
      likes: true,
      comments: true,
      views: true,
      matchedOn: true,
      socialProfile: { select: { handle: true } },
      campaignCreator: { select: { campaign: { select: { name: true } }, influencer: { select: { id: true, name: true } } } },
    },
  });
  const suggestions: PostSuggestion[] = found.map((item) => ({
    id: item.id,
    url: item.url,
    creatorId: item.campaignCreator.influencer.id,
    creatorName: item.campaignCreator.influencer.name,
    handle: item.socialProfile.handle,
    campaign: item.campaignCreator.campaign.name,
    postedOn: formatDay(item.postedAt),
    matchedOn: item.matchedOn,
    caption: item.caption ? item.caption.slice(0, 300) : null,
    numbers: [item.views !== null ? `${item.views.toLocaleString("en-US")} views` : null, item.likes !== null ? `${item.likes.toLocaleString("en-US")} likes` : null, item.comments !== null ? `${item.comments.toLocaleString("en-US")} comments` : null].filter(Boolean).join(" · ") || "No public numbers",
  }));

  return (
    <>
      <PageHeader
        title="Content"
        meta={`${brandsLabel(view.brandId, "All brands")} · ${files} ${files === 1 ? "file" : "files"}, ${countOf(["received"])} to review · ${total} ${total === 1 ? "post" : "posts"}${chosen ? ` in ${chosen.name}` : ""}`}
      />

      {suggestions.length > 0 ? <PostSuggestions suggestions={suggestions} /> : null}

      <nav aria-label="Content" className="tabs mb-5">
        <Link href={link({ tab: "files", files: "review" })} className="tab" aria-current={tab === "files" ? "true" : undefined}>
          Files <span className="count-pill">{files}</span>
        </Link>
        <Link href={link({ tab: "posts" })} className="tab" aria-current={tab === "posts" ? "true" : undefined}>
          Posts <span className="count-pill">{total}</span>
        </Link>
        <Link href={link({ tab: "missing" })} className="tab" aria-current={tab === "missing" ? "true" : undefined}>
          Needs post link <span className="count-pill">{missingTotal}</span>
        </Link>
      </nav>

      {campaigns.length > 1 ? (
        <nav aria-label="Campaign" className="mb-5 flex flex-wrap gap-1.5">
          <Link href={link({ campaign: null })} className="chip" aria-current={chosen === null ? "true" : undefined}>
            All campaigns
          </Link>
          {campaigns.map((campaign) => (
            <Link key={campaign.id} href={link({ campaign: campaign.id })} className="chip" aria-current={chosen?.id === campaign.id ? "true" : undefined}>
              {campaign.name}
            </Link>
          ))}
        </nav>
      ) : null}

      {tab === "files" ? (
        <>
          <nav aria-label="Files" className="mb-5 flex flex-wrap gap-1.5">
            {FILE_FILTERS.map((option) => (
              <Link key={option.key} href={link({ files: option.key })} className="chip" aria-current={filter.key === option.key ? "true" : undefined}>
                {option.label} <span className="tabular-nums opacity-70">{countOf(option.statuses)}</span>
              </Link>
            ))}
          </nav>
          {cards.length === 0 ? (
            <section className="card px-5 py-12 text-center">
              <p className="font-bold text-foreground">{files === 0 ? "No files yet" : `Nothing ${filter.key === "all" ? "here" : filter.label.toLowerCase()}`}</p>
              <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                {storageMode() || dropboxConfigured()
                  ? "Send a creator their upload link with the Message button: the template \u201cSend your files\u201d puts it in. Their raw content (photos and videos, sorted into folders) and story recordings land here."
                  : "File uploads switch on once the storage keys are added. Until then, creators can reply with a link to their files."}
              </p>
            </section>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
              {cards.map((card) => (
                <ContentCard key={card.id} asset={card} />
              ))}
            </div>
          )}
          {assets.length === FILE_LIMIT ? <p className="mt-4 text-xs text-muted-foreground">Showing the newest {FILE_LIMIT}. Pick a campaign to see older files.</p> : null}
        </>
      ) : tab === "missing" ? (
        <section className="card overflow-hidden">
          {missing.length === 0 ? (
            <p className="px-4 py-12 text-center text-muted-foreground">Every creator with a gift has a post link on record.</p>
          ) : (
            <>
              <p className="border-b px-4 py-3 text-sm text-muted-foreground">
                These creators have the gift but no post link yet. If they posted and didn&apos;t send the link, open their Instagram, find the reel or post, and add its link.
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Creator</TableHead>
                    <TableHead>Campaign</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Content due</TableHead>
                    <TableHead className="text-right">Post</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {missing.map((row) => {
                    const profile = row.influencer.profiles.find((item) => item.platform === "instagram") ?? row.influencer.profiles[0];
                    return (
                      <TableRow key={row.id}>
                        <TableCell>
                          <div className="flex items-center gap-2.5">
                            <Avatar name={row.influencer.name} className="size-7 text-[11px]" />
                            <CreatorName id={row.influencer.id} name={row.influencer.name} className="font-semibold hover:text-primary-text" />
                          </div>
                        </TableCell>
                        <TableCell>
                          <Link href={`/campaigns/${row.campaign.id}`} className="hover:text-primary-text">
                            {row.campaign.name}
                          </Link>
                        </TableCell>
                        <TableCell>
                          <CreatorStatusPill status={row.status} />
                        </TableCell>
                        <TableCell className="text-muted-foreground">{row.contentDueAt ? formatDay(row.contentDueAt) : "–"}</TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            {profile ? (
                              <a href={profileUrl(profile.platform, profile.handle)} target="_blank" rel="noopener noreferrer" className="link inline-flex items-center gap-1 text-sm">
                                Open {profile.platform === "instagram" ? "Instagram" : profileLabel(profile.platform, profile.handle)}
                                <ExternalLink className="size-3.5" />
                              </a>
                            ) : null}
                            <AddPostDialog campaignCreatorId={row.id} creatorName={row.influencer.name} />
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              {missingTotal > missing.length ? <p className="border-t px-4 py-3 text-xs text-muted-foreground">Showing {missing.length} of {missingTotal}, content due soonest first. Pick a campaign to narrow the list.</p> : null}
            </>
          )}
        </section>
      ) : (
      <section className="card overflow-hidden">
        {posts.length === 0 ? (
          <p className="px-4 py-12 text-center text-muted-foreground">No posts recorded yet. Add a post link from the Needs post link tab, or from the creator&apos;s page under Content.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Creator</TableHead>
                <TableHead>Campaign</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Where</TableHead>
                <TableHead>Posted</TableHead>
                <TableHead>Checks</TableHead>
                <TableHead className="text-right">Link</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {posts.map((post) => (
                <TableRow key={post.id}>
                  <TableCell>
                    <div className="flex items-center gap-2.5">
                      <Avatar name={post.campaignCreator.influencer.name} className="size-7 text-[11px]" />
                      <CreatorName id={post.campaignCreator.influencer.id} name={post.campaignCreator.influencer.name} className="font-semibold hover:text-primary-text" />
                    </div>
                  </TableCell>
                  <TableCell>
                    <Link href={`/campaigns/${post.campaignCreator.campaign.id}`} className="hover:text-primary-text">
                      {post.campaignCreator.campaign.name}
                    </Link>
                  </TableCell>
                  <TableCell>{post.format ? (FORMAT_LABELS[post.format] ?? post.format) : "Post"}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {profileLabel(post.socialProfile.platform, post.socialProfile.handle)}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{formatDay(post.postedAt ?? post.createdAt)}</TableCell>
                  <TableCell>
                    <span className="flex flex-wrap gap-1">
                      {post.mentionsBrand ? <Pill tone="success">Brand tagged</Pill> : null}
                      {post.productShown ? <Pill tone="success">Product shown</Pill> : null}
                      {post.hasDisclosure ? <Pill tone="success">Disclosure</Pill> : null}
                      {post.collabInvite ? <Pill tone="info">Collab invite</Pill> : null}
                      {!post.mentionsBrand && !post.productShown && !post.hasDisclosure && !post.collabInvite ? <span className="text-xs text-muted-foreground">none ticked</span> : null}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <a href={post.url} target="_blank" rel="noopener noreferrer" className="link">
                      Open
                    </a>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>
      )}
    </>
  );
}
