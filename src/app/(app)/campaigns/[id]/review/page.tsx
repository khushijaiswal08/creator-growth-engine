import { withBase } from "@/lib/base-path";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { NativeSelect } from "@/components/native-select";
import { PageHeader, Panel } from "@/components/panel";
import { PendingPosts } from "@/components/pending-posts";
import { ReviewQueue, type ReviewCard } from "@/components/review-queue";
import { ScoringButton } from "@/components/scoring-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { allowed, withinBrand } from "@/lib/brand-scope";
import { loadProfileInsights } from "@/lib/creator-insights-data";
import { db } from "@/lib/db";
import { pendingPosts, SOURCE_LABELS } from "@/lib/discovery";
import { formatCount, formatDay } from "@/lib/format";
import { PLATFORM_LABELS, PLATFORMS } from "@/lib/profile-url";
import { findPossibleDuplicates, loadReviewQueuePage, parseReviewFilters, reviewFilterQuery } from "@/lib/review-queue";
import { unscoredWhere } from "@/lib/scoring";
import { requireUser } from "@/lib/session";
import { US_SIGNAL_LABELS, US_SIGNALS } from "@/lib/status";
import { describeTrackRecord, trackRecordFor } from "@/lib/track-record";

export const metadata: Metadata = { title: "Review queue" };

// AI scoring runs from a Server Action on this page.
export const maxDuration = 300;

const CARDS_PER_PAGE = 30;
const FILTER_SOURCES = ["youtube", "meta_free", "meta_marketplace", "csv", "manual"] as const;

export default async function ReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUser();
  const { id } = await params;
  const filters = parseReviewFilters(await searchParams);

  const scope = allowed(user);
  // The queue reads start with the access check; for a campaign this person may not see,
  // they are thrown away by notFound() before anything renders.
  const [campaign, { items: shown, waiting }, waitingPosts, unscored] = await Promise.all([
    db.campaign.findFirst({ where: { id, ...scope.campaigns }, select: { id: true, name: true, brandId: true } }),
    loadReviewQueuePage(id, filters, CARDS_PER_PAGE),
    pendingPosts(id),
    user.role === "admin"
      ? db.campaignCreator.count({ where: unscoredWhere(id) })
      : 0,
  ]);
  if (!campaign) notFound();
  // Look-alikes are only looked for among this campaign's brand: a person another brand works with is no duplicate here (9 Dec 2026).
  const [duplicates, records, insights] = await Promise.all([
    findPossibleDuplicates(shown, (withinBrand(scope, campaign.brandId) ?? scope).influencers),
    trackRecordFor(shown.map((item) => item.influencerId), scope),
    loadProfileInsights(shown.flatMap((item) => item.profiles.map(({ id, platform }) => ({ id, platform }))), new Date()),
  ]);

  const cards: ReviewCard[] = shown.map((item) => ({
    trackRecord: describeTrackRecord(records.get(item.influencerId)),
    campaignCreatorId: item.campaignCreatorId,
    influencerId: item.influencerId,
    name: item.name,
    location: item.location,
    priorityReview: item.priorityReview,
    score: item.score,
    lowFit: item.lowFit,
    usSignal: item.usSignal,
    emailStatus: item.emailStatus,
    reasons: item.reasons,
    profiles: item.profiles.map((profile) => ({ ...profile, followers: formatCount(profile.followers) })),
    latestPostUrl: item.latestPostUrl,
    latestPostDay: formatDay(item.latestPostAt),
    duplicates: duplicates.get(item.campaignCreatorId) ?? [],
    insights: item.profiles.map((profile) => ({
      profileId: profile.id,
      platform: profile.platform,
      handle: profile.handle,
      activity: insights.get(profile.id)?.activity ?? null,
      supplied: insights.get(profile.id)?.supplied ?? null,
    })),
  }));

  const query = reviewFilterQuery(filters);
  const filtered = query !== "";

  return (
    <>
      <PageHeader
        title="Review queue"
        meta={
          <>
            <Link href={`/campaigns/${campaign.id}`} className="link">
              {campaign.name}
            </Link>
            {`, ${waiting} waiting${filtered ? " with these filters" : ""}`}
            {waiting > cards.length ? `, showing the first ${cards.length}` : ""}
          </>
        }
      >
        <Button asChild variant="outline">
          <a href={withBase(`/campaigns/${campaign.id}/review/export${query ? `?${query}` : ""}`)}>Export CSV</a>
        </Button>
      </PageHeader>

      {user.role === "admin" ? (
        <Panel className="mb-4">
          <div className="p-4">
            <ScoringButton campaignId={campaign.id} unscored={unscored} />
          </div>
        </Panel>
      ) : null}

      <Panel className="mb-4">
        <form method="get" className="flex flex-wrap items-end gap-3 p-4">
          <label className="grid gap-1 text-sm font-medium">
            Platform
            <NativeSelect name="platform" defaultValue={filters.platform ?? ""} className="h-8 w-36">
              <option value="">Any</option>
              {PLATFORMS.map((platform) => (
                <option key={platform} value={platform}>
                  {PLATFORM_LABELS[platform]}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Minimum score
            <Input name="minScore" type="number" min={0} max={100} step={1} defaultValue={filters.minScore ?? ""} className="h-8 w-28" />
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Email
            <NativeSelect name="email" defaultValue={filters.email ?? ""} className="h-8 w-36">
              <option value="">Any</option>
              <option value="found">Found</option>
              <option value="not_found">Not found</option>
            </NativeSelect>
          </label>
          <label className="grid gap-1 text-sm font-medium">
            US signal
            <NativeSelect name="us" defaultValue={filters.us ?? ""} className="h-8 w-40">
              <option value="">Any</option>
              {US_SIGNALS.map((signal) => (
                <option key={signal} value={signal}>
                  {US_SIGNAL_LABELS[signal]}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Source
            <NativeSelect name="source" defaultValue={filters.source ?? ""} className="h-8 w-56">
              <option value="">Any</option>
              {FILTER_SOURCES.map((source) => (
                <option key={source} value={source}>
                  {SOURCE_LABELS[source]}
                </option>
              ))}
            </NativeSelect>
          </label>
          <Button type="submit" size="sm" variant="outline">
            Apply filters
          </Button>
          {filtered ? (
            <Link href={`/campaigns/${campaign.id}/review`} className="pb-1.5 link">
              Clear
            </Link>
          ) : null}
          <p className="ml-auto pb-1.5 text-muted-foreground">
            Keys: <kbd className="font-semibold">A</kbd> approve, <kbd className="font-semibold">R</kbd> reject,{" "}
            <kbd className="font-semibold">L</kbd> review later
          </p>
        </form>
      </Panel>

      <PendingPosts posts={waitingPosts.map(({ runId, post }) => ({ runId, ...post }))} />

      <ReviewQueue cards={cards} />
    </>
  );
}
