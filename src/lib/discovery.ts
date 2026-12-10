import { createId } from "@paralleldrive/cuid2";
import { Prisma, type DataSource, type RunStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { RUN_STATUS_LABELS, SOURCE_LABELS, type DiscoverySource } from "@/lib/discovery-labels";
import { getCreatorSource, NotImplementedError, type Candidate, type DiscoveryStep } from "@/lib/fetching";
import { lookupInstagramAccount, type MetaReport, type PendingPost } from "@/lib/fetching/adapters/meta-free";
import { describeMarketplaceFilters, parseMarketplaceFilters, type MarketplaceFilters } from "@/lib/marketplace-filters";
import { normalizeHandle, profileLabel } from "@/lib/profile-url";
import { profilePostRows } from "@/lib/public-posts";
import { SLICE_LOCK_MS, unlocked } from "@/lib/run-lock";
import { SEND_BLOCKED_STATUSES } from "@/lib/status";
import { loadSuppressions } from "@/lib/suppression";
import { youtubeBudget } from "@/lib/youtube-quota";

export { DISCOVERY_SOURCES, RUN_STATUS_LABELS, SOURCE_LABELS, type DiscoverySource } from "@/lib/discovery-labels";

export type DiscoverySummary = {
  runId: string;
  source: DataSource;
  status: RunStatus;
  found: number;
  added: number;
  alreadyKnown: number;
  skipped: number;
  quotaUsed: number;
  note: string | null;
  report: Record<string, unknown> | null;
  /** False while more slices are needed. */
  done: boolean;
};

const candidateKey = (candidate: Pick<Candidate, "platform" | "handle">) => `${candidate.platform}:${candidate.handle}`;

const RUN_INCLUDE = { campaign: { select: { id: true, name: true, brandId: true, brief: true, nicheKeywords: true, negativeKeywords: true } } } satisfies Prisma.DiscoveryRunInclude;
type RunRow = Prisma.DiscoveryRunGetPayload<{ include: typeof RUN_INCLUDE }>;

function summarise(run: RunRow, done: boolean): DiscoverySummary {
  return {
    runId: run.id,
    source: run.source,
    status: run.status,
    found: run.found,
    added: run.added,
    alreadyKnown: run.alreadyKnown,
    skipped: run.skipped,
    quotaUsed: run.quotaUsed,
    note: run.note,
    report: run.report as Record<string, unknown> | null,
    done,
  };
}

/**
 * Adds discovered creators to the campaign as `discovered`. The only duplicate
 * that counts is inside the campaign's own brand (9 Dec 2026: the brands work
 * with the same creators): someone already in this campaign or another campaign
 * of the same brand is "known" and left alone; someone Setu has only through
 * another brand (or through no campaign) is the same person attached to this
 * campaign, never a second copy. The do-not-contact list still blocks, and so
 * does a blacklisted or unsubscribed link in any brand. Every route into the
 * portal (a discovery slice, a Marketplace pick, a reviewer naming a post's
 * author) goes through here, so nobody skips the checks.
 */
async function admitCandidates(
  run: { id: string; source: DataSource; campaignId: string; campaignName: string; brandId: string },
  candidates: Candidate[],
  userId: string,
): Promise<{ added: number; alreadyKnown: number; skipped: number; outcomes: Map<string, "added" | "known" | "blocked"> }> {
  // The same account can come back from several keywords or posts.
  const unique = [...new Map(candidates.map((candidate) => [candidateKey(candidate), candidate])).values()];
  const outcomes = new Map<string, "added" | "known" | "blocked">();
  if (unique.length === 0) return { added: 0, alreadyKnown: 0, skipped: 0, outcomes };

  // Links are read for this campaign's brand only, so the decision never depends on another brand's campaigns.
  const stored = await db.socialProfile.findMany({
    where: { handle: { in: unique.map((candidate) => candidate.handle) } },
    select: {
      platform: true,
      handle: true,
      influencerId: true,
      influencer: {
        select: {
          email: true,
          archived: true,
          profiles: { select: { platform: true, handle: true } },
          campaigns: { where: { campaign: { brandId: run.brandId } }, select: { campaignId: true } },
        },
      },
    },
  });
  const storedByKey = new Map(stored.map((profile) => [candidateKey(profile), profile]));
  const existingIds = [...new Set(stored.map((profile) => profile.influencerId))];
  const [suppressions, sendBlocked] = await Promise.all([
    loadSuppressions([
      ...unique.map((candidate) => ({ email: candidate.email, profiles: [candidate] })),
      ...stored.map((profile) => ({ email: profile.influencer.email, profiles: profile.influencer.profiles })),
    ]),
    existingIds.length > 0
      ? db.campaignCreator.findMany({ where: { influencerId: { in: existingIds }, status: { in: [...SEND_BLOCKED_STATUSES] } }, select: { influencerId: true } })
      : Promise.resolve([]),
  ]);
  const blockedIds = new Set(sendBlocked.map((link) => link.influencerId));

  const influencers: Prisma.InfluencerCreateManyInput[] = [];
  const profiles: Prisma.SocialProfileCreateManyInput[] = [];
  const posts: Prisma.ProfilePostCreateManyInput[] = [];
  const links: Prisma.CampaignCreatorCreateManyInput[] = [];
  const activities: Prisma.ActivityCreateManyInput[] = [];
  /** People Setu already has only through another brand (or no campaign), attached to this campaign as they are. */
  const attached = new Map<string, { linkId: string; keys: string[] }>();
  const sourceLabel = SOURCE_LABELS[run.source];
  let alreadyKnown = 0;
  let skipped = 0;
  const markKnown = (key: string) => {
    alreadyKnown += 1;
    outcomes.set(key, "known");
  };
  const markBlocked = (key: string) => {
    skipped += 1;
    outcomes.set(key, "blocked");
  };

  for (const candidate of unique) {
    const key = candidateKey(candidate);
    const existing = storedByKey.get(key);
    if (existing) {
      const person = existing.influencer;
      // Already in this campaign or an earlier one of the same brand: the team has them.
      if (person.campaigns.length > 0) markKnown(key);
      else if (
        suppressions.reasonFor({ email: person.email, profiles: person.profiles }) ||
        suppressions.reasonFor({ email: candidate.email, profiles: [candidate] }) ||
        blockedIds.has(existing.influencerId)
      ) {
        markBlocked(key);
      }
      // In the bin: left alone (the bin works the same for every brand).
      else if (person.archived) markKnown(key);
      else {
        // Two handles of the same person in one batch make one link.
        const already = attached.get(existing.influencerId);
        if (already) already.keys.push(key);
        else attached.set(existing.influencerId, { linkId: createId(), keys: [key] });
        outcomes.set(key, "added");
      }
      continue;
    }
    if (suppressions.reasonFor({ email: candidate.email, profiles: [candidate] })) {
      markBlocked(key);
      continue;
    }
    const influencerId = createId();
    const linkId = createId();
    const label = profileLabel(candidate.platform, candidate.handle);
    influencers.push({ id: influencerId, name: candidate.name ?? candidate.handle, email: candidate.email, location: candidate.location ?? candidate.country });
    const profileId = createId();
    posts.push(...profilePostRows(profileId, candidate.recentPosts, candidate.fetchedAt ?? new Date()));
    profiles.push({
      id: profileId,
      influencerId,
      platform: candidate.platform,
      handle: candidate.handle,
      followers: candidate.followers,
      engagementRate: candidate.engagementRate,
      bio: candidate.bio,
      website: candidate.website,
      country: candidate.country,
      lastPostAt: candidate.lastPostAt,
      lastPostUrl: candidate.lastPostUrl,
      recentCaptions: candidate.recentCaptions,
      fetchNote: candidate.fetchNote,
      lastFetchedAt: candidate.fetchedAt,
      source: run.source,
    });
    links.push({ id: linkId, campaignId: run.campaignId, influencerId, status: "discovered", discoveryRunId: run.id });
    activities.push(
      { userId, influencerId, kind: "influencer_created", body: `Found by discovery (${sourceLabel}): ${label}.` },
      { userId, influencerId, campaignCreatorId: linkId, kind: "added_to_campaign", body: `Added to campaign "${run.campaignName}" as Discovered by discovery (${sourceLabel}).` },
    );
    outcomes.set(key, "added");
  }

  if (influencers.length > 0) {
    await db.$transaction([
      db.influencer.createMany({ data: influencers }),
      db.socialProfile.createMany({ data: profiles }),
      db.profilePost.createMany({ data: posts }),
      db.campaignCreator.createMany({ data: links }),
      db.activity.createMany({ data: activities }),
    ]);
  }

  let attachedCount = 0;
  if (attached.size > 0) {
    // The same fields a new creator's link gets. Their shared profile is not touched.
    // A second run adding the same person at the same moment is skipped, not an error.
    await db.campaignCreator.createMany({
      data: [...attached].map(([influencerId, { linkId }]) => ({ id: linkId, campaignId: run.campaignId, influencerId, status: "discovered" as const, discoveryRunId: run.id })),
      skipDuplicates: true,
    });
    const linkIds = [...attached.values()].map((entry) => entry.linkId);
    const made = new Set((await db.campaignCreator.findMany({ where: { id: { in: linkIds } }, select: { id: true } })).map((link) => link.id));
    const attachActivities: Prisma.ActivityCreateManyInput[] = [];
    for (const [influencerId, { linkId, keys }] of attached) {
      if (made.has(linkId)) {
        attachedCount += 1;
        attachActivities.push({ userId, influencerId, campaignCreatorId: linkId, kind: "added_to_campaign", body: `Added to campaign "${run.campaignName}" as Discovered by discovery (${sourceLabel}).` });
      } else {
        for (const key of keys) markKnown(key);
      }
    }
    if (attachActivities.length > 0) await db.activity.createMany({ data: attachActivities });
  }
  return { added: influencers.length + attachedCount, alreadyKnown, skipped, outcomes };
}

/** Starts a run and does its first slice. The screen or the job tick does the rest. */
export async function startDiscovery(args: { campaignId: string; source: DiscoverySource; userId: string; marketplace?: MarketplaceFilters }): Promise<DiscoverySummary> {
  const campaign = await db.campaign.findUniqueOrThrow({ where: { id: args.campaignId }, select: { id: true, nicheKeywords: true, negativeKeywords: true } });
  const run = await db.discoveryRun.create({
    data: {
      campaignId: campaign.id,
      startedById: args.userId,
      source: args.source,
      query: {
        nicheKeywords: campaign.nicheKeywords,
        negativeKeywords: campaign.negativeKeywords,
        // Kept on the run so every slice, from the screen or the job tick, sends the same filters.
        ...(args.source === "meta_marketplace" && args.marketplace ? { marketplace: args.marketplace as unknown as Prisma.InputJsonObject } : {}),
      },
      cursor: { phase: "start" },
    },
  });
  return discoverySlice(run.id);
}

/**
 * One slice of a running discovery: asks the adapter for the next step,
 * admits what it found, records what the live service answered, and finishes
 * the run when there is nothing left. Safe to call from two places: a lock
 * on the run keeps the screen and the scheduled tick from working the same
 * slice at once.
 */
export async function discoverySlice(runId: string, now = new Date()): Promise<DiscoverySummary> {
  const claimed = await db.discoveryRun.updateMany({
    where: { id: runId, status: "running", ...unlocked(now) },
    data: { lockedUntil: new Date(now.getTime() + SLICE_LOCK_MS) },
  });
  const run = await db.discoveryRun.findUniqueOrThrow({
    where: { id: runId },
    include: RUN_INCLUDE,
  });
  // Finished already, or another worker holds it: report as it stands.
  if (claimed.count === 0) return summarise(run, run.status !== "running");

  const cursor = run.cursor as Record<string, unknown> | null;
  const started = cursor !== null && (cursor as { phase?: string }).phase !== "start";
  let step: DiscoveryStep;
  try {
    const adapter = getCreatorSource(run.source);
    const brief = {
      nicheKeywords: run.campaign.nicheKeywords,
      negativeKeywords: run.campaign.negativeKeywords,
      // YouTube: what is left of today's 80% allowance, counting this run's earlier slices too.
      ...(run.source === "youtube" ? { quotaBudget: (await youtubeBudget(now)).remaining } : {}),
      ...(run.source === "meta_marketplace" ? { marketplace: runMarketplaceFilters(run.query) ?? undefined } : {}),
    };
    if (adapter.discoverStep) step = await adapter.discoverStep(brief, started ? cursor : null);
    else if (adapter.discover) step = { ...(await adapter.discover(brief)), cursor: null, done: true };
    else step = { candidates: await adapter.fetchCandidates(brief), status: "completed", quotaUsed: 0, skipped: 0, note: null, cursor: null, done: true };
  } catch (error) {
    step = {
      candidates: [],
      status: error instanceof NotImplementedError ? "not_configured" : "failed",
      quotaUsed: 0,
      skipped: 0,
      note: error instanceof Error ? error.message : "Discovery failed.",
      cursor: null,
      done: true,
    };
  }

  let admitted = { added: 0, alreadyKnown: 0, skipped: 0 };
  let note = step.note;
  let status = step.status;
  try {
    admitted = await admitCandidates({ id: run.id, source: run.source, campaignId: run.campaign.id, campaignName: run.campaign.name, brandId: run.campaign.brandId }, step.candidates, run.startedById);
  } catch (error) {
    console.error("Saving discovery results failed", error);
    status = "failed";
    note = [note, "The results of this step could not be saved. Run it again."].filter(Boolean).join(" ");
    step.done = true;
  }

  // A quota stop or failure in an earlier slice outranks a clean last slice.
  const earlier = (cursor as { _runStatus?: RunStatus } | null)?._runStatus;
  const worst: RunStatus = status !== "completed" ? status : (earlier ?? "completed");
  const finalStatus: RunStatus = step.done ? worst : "running";
  const updated = await db.discoveryRun.update({
    where: { id: run.id },
    data: {
      found: { increment: step.candidates.length },
      added: { increment: admitted.added },
      alreadyKnown: { increment: admitted.alreadyKnown },
      skipped: { increment: step.skipped + admitted.skipped },
      quotaUsed: { increment: step.quotaUsed },
      note: [run.note, note].filter(Boolean).join(" ") || null,
      report: (step.report as Prisma.InputJsonValue | undefined) ?? (run.report as Prisma.InputJsonValue | null) ?? undefined,
      cursor: step.done ? Prisma.DbNull : ({ ...(step.cursor ?? {}), _runStatus: worst } as Prisma.InputJsonObject),
      lockedUntil: null,
      ...(step.done ? { status: finalStatus, finishedAt: now } : {}),
    },
    include: RUN_INCLUDE,
  });

  if (step.done) {
    await db.activity.create({
      data: {
        userId: run.startedById,
        kind: "discovery_run",
        body: `Discovery (${SOURCE_LABELS[run.source]}) for "${run.campaign.name}": ${updated.found} found, ${updated.added} added, ${updated.alreadyKnown} already in this brand's campaigns, ${updated.skipped} skipped, ${updated.quotaUsed} ${run.source === "youtube" ? "quota units" : "API calls"}. ${RUN_STATUS_LABELS[updated.status]}.`,
      },
    });
  }
  return summarise(updated, step.done);
}

/** The Creator Marketplace filters stored on a run, or null for a run without them (older runs included). */
export function runMarketplaceFilters(query: unknown): MarketplaceFilters | null {
  const stored = query && typeof query === "object" ? (query as { marketplace?: unknown }).marketplace : undefined;
  if (!stored) return null;
  const parsed = parseMarketplaceFilters(stored);
  return parsed.ok ? parsed.filters : null;
}

export type PickedOutcome = { runId: string; added: number; alreadyKnown: number; skipped: number; outcomes: Record<string, "added" | "known" | "blocked"> };

/**
 * Creators a person picked from a live Creator Marketplace search go into the
 * campaign as Discovered through the same checks as a run (already in this
 * brand's campaigns, do-not-contact list). The pick is recorded as a finished run, so it
 * shows under Recent runs and the Review queue can trace it. Nobody is contacted.
 */
export async function admitPickedCreators(args: { campaignId: string; userId: string; candidates: Candidate[]; filters: MarketplaceFilters | null; quotaUsed: number; note: string | null }): Promise<PickedOutcome> {
  const campaign = await db.campaign.findUniqueOrThrow({ where: { id: args.campaignId }, select: { id: true, name: true, brandId: true, nicheKeywords: true, negativeKeywords: true } });
  const now = new Date();
  const run = await db.discoveryRun.create({
    data: {
      campaignId: campaign.id,
      startedById: args.userId,
      source: "meta_marketplace",
      // Finished from the start: the job tick only picks up running runs, and there is nothing more to fetch.
      status: "completed",
      finishedAt: now,
      query: {
        nicheKeywords: campaign.nicheKeywords,
        negativeKeywords: campaign.negativeKeywords,
        picked: args.candidates.map((candidate) => candidate.handle),
        ...(args.filters ? { marketplace: args.filters as unknown as Prisma.InputJsonObject } : {}),
      },
    },
  });
  const admitted = await admitCandidates({ id: run.id, source: "meta_marketplace", campaignId: campaign.id, campaignName: campaign.name, brandId: campaign.brandId }, args.candidates, args.userId);
  const filterText = args.filters ? describeMarketplaceFilters(args.filters) : null;
  const note = [`Picked by hand from a Creator Marketplace search${filterText && filterText !== "No filters" ? ` (${filterText})` : ""}.`, args.note].filter(Boolean).join(" ");
  await db.discoveryRun.update({
    where: { id: run.id },
    data: {
      found: args.candidates.length,
      added: admitted.added,
      alreadyKnown: admitted.alreadyKnown,
      skipped: admitted.skipped,
      quotaUsed: args.quotaUsed,
      note,
    },
  });
  await db.activity.create({
    data: {
      userId: args.userId,
      kind: "discovery_run",
      body: `Sent ${args.candidates.length} creators from a Creator Marketplace search to the Review queue of "${campaign.name}": ${admitted.added} added, ${admitted.alreadyKnown} already in this brand's campaigns, ${admitted.skipped} on the do-not-contact list.`,
    },
  });
  return {
    runId: run.id,
    added: admitted.added,
    alreadyKnown: admitted.alreadyKnown,
    skipped: admitted.skipped,
    outcomes: Object.fromEntries([...admitted.outcomes].map(([key, outcome]) => [key.replace(/^instagram:/, ""), outcome])),
  };
}

/** The whole run in one call, for scripts and tests. The screen uses start + slices. */
export async function runDiscovery(args: { campaignId: string; source: DiscoverySource; userId: string; marketplace?: MarketplaceFilters }): Promise<DiscoverySummary> {
  let summary = await startDiscovery(args);
  while (!summary.done) summary = await discoverySlice(summary.runId);
  return summary;
}

/** Posts from this campaign's Instagram runs whose author a reviewer still has to name. */
export async function pendingPosts(campaignId: string): Promise<{ runId: string; post: PendingPost }[]> {
  const runs = await db.discoveryRun.findMany({
    where: { campaignId, source: "meta_free", report: { not: Prisma.DbNull } },
    orderBy: { startedAt: "desc" },
    take: 10,
    select: { id: true, report: true },
  });
  // The same hashtag returns the same top posts on later runs, so a post can wait in several runs: it is shown once, from the newest run.
  const seen = new Set<string>();
  return runs.flatMap((run) =>
    ((run.report as MetaReport | null)?.pending ?? []).flatMap((post) => {
      if (seen.has(post.permalink)) return [];
      seen.add(post.permalink);
      return [{ runId: run.id, post }];
    }),
  );
}

/** A post that was named or skipped is forgotten in this campaign's other recent runs too, so it never comes back from an older run. */
async function forgetPost(campaignId: string, permalink: string, exceptRunId: string): Promise<void> {
  const runs = await db.discoveryRun.findMany({
    where: { campaignId, source: "meta_free", id: { not: exceptRunId }, report: { not: Prisma.DbNull } },
    orderBy: { startedAt: "desc" },
    take: 10,
    select: { id: true, report: true },
  });
  for (const run of runs) {
    const report = run.report as MetaReport | null;
    if (!report?.pending.some((item) => item.permalink === permalink)) continue;
    await db.discoveryRun.update({ where: { id: run.id }, data: { report: { ...report, pending: report.pending.filter((item) => item.permalink !== permalink) } as unknown as Prisma.InputJsonObject } });
  }
}

export type AttributeOutcome = { ok: true; outcome: "added" | "known" | "blocked"; statsFound: boolean | null } | { ok: false; error: string };

/**
 * A reviewer names the account behind a post Meta would not attribute. The
 * account is looked up for stats and then admitted exactly like a discovered
 * one: dedupe and the do-not-contact list still apply.
 */
export async function attributePost(args: { runId: string; permalink: string; handle: string; userId: string; userName: string }): Promise<AttributeOutcome> {
  const handle = normalizeHandle("instagram", args.handle);
  if (!handle) return { ok: false, error: "That does not look like an Instagram handle." };

  const run = await db.discoveryRun.findUniqueOrThrow({ where: { id: args.runId }, include: { campaign: { select: { id: true, name: true, brandId: true } } } });
  const report = run.report as MetaReport | null;
  const post = report?.pending.find((item) => item.permalink === args.permalink);
  if (!report || !post) return { ok: false, error: "That post is no longer waiting for a handle." };

  const { candidate, statsFound } = await lookupInstagramAccount(handle, post);
  const admitted = await admitCandidates({ id: run.id, source: "meta_free", campaignId: run.campaign.id, campaignName: run.campaign.name, brandId: run.campaign.brandId }, [candidate], args.userId);
  const outcome = admitted.outcomes.get(candidateKey(candidate)) ?? "known";

  const nextReport: MetaReport = {
    ...report,
    pending: report.pending.filter((item) => item.permalink !== args.permalink),
    attributed: [...(report.attributed ?? []), { permalink: args.permalink, handle, outcome, by: args.userName, at: new Date().toISOString() }],
  };
  await db.$transaction([
    db.discoveryRun.update({
      where: { id: run.id },
      data: { report: nextReport as unknown as Prisma.InputJsonObject, found: { increment: 1 }, added: { increment: outcome === "added" ? 1 : 0 }, alreadyKnown: { increment: outcome === "known" ? 1 : 0 }, skipped: { increment: outcome === "blocked" ? 1 : 0 } },
    }),
    db.activity.create({
      data: {
        userId: args.userId,
        kind: "discovery_run",
        body: `Named @${handle} as the author of a post from Instagram discovery for "${run.campaign.name}": ${outcome === "added" ? "added as Discovered" : outcome === "known" ? "already in this brand's campaigns" : "on the do-not-contact list, not added"}.`,
      },
    }),
  ]);
  await forgetPost(run.campaign.id, args.permalink, run.id);
  return { ok: true, outcome, statsFound };
}

/** A reviewer drops a post that is not worth naming. */
export async function dismissPost(args: { runId: string; permalink: string }): Promise<boolean> {
  const run = await db.discoveryRun.findUniqueOrThrow({ where: { id: args.runId }, select: { report: true, campaignId: true } });
  const report = run.report as MetaReport | null;
  if (!report?.pending.some((item) => item.permalink === args.permalink)) return false;
  await db.discoveryRun.update({
    where: { id: args.runId },
    data: { report: { ...report, pending: report.pending.filter((item) => item.permalink !== args.permalink) } as unknown as Prisma.InputJsonObject },
  });
  await forgetPost(run.campaignId, args.permalink, args.runId);
  return true;
}
