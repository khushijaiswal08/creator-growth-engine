"use server";

import { revalidatePath } from "next/cache";
import { allowed } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import {
  attributePost,
  discoverySlice,
  DISCOVERY_SOURCES,
  dismissPost,
  startDiscovery,
  type AttributeOutcome,
  type DiscoverySource,
  type DiscoverySummary,
} from "@/lib/discovery";
import { checkMarketplaceFields, type FieldCheck } from "@/lib/fetching/adapters/creator-marketplace";
import { parseMarketplaceFilters, type MarketplaceFilters } from "@/lib/marketplace-filters";
import { requireUser } from "@/lib/session";

type DiscoveryActionResult ={ ok: true; summary: DiscoverySummary } | { ok: false; error: string };

/** Admin only. Starts a discovery for the campaign and does its first slice. `marketplaceFilters` is used for the Creator Marketplace only and kept on the run. */
export async function startDiscoveryAction(campaignId: string, source: string, marketplaceFilters?: unknown): Promise<DiscoveryActionResult> {
  const user = await requireUser();
  if (user.role !== "admin") return { ok: false, error: "Only an admin can run discovery." };
  if (!DISCOVERY_SOURCES.includes(source as DiscoverySource)) return { ok: false, error: "Unknown discovery source." };
  let marketplace: MarketplaceFilters | undefined;
  if (source === "meta_marketplace" && marketplaceFilters !== undefined && marketplaceFilters !== null) {
    const parsed = parseMarketplaceFilters(marketplaceFilters);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    marketplace = parsed.filters;
  }

  const campaign = await db.campaign.findFirst({ where: { id: campaignId, ...allowed(user).campaigns }, select: { id: true } });
  if (!campaign) return { ok: false, error: "This campaign no longer exists." };

  const running = await db.discoveryRun.findFirst({
    where: { campaignId, status: "running", startedAt: { gt: new Date(Date.now() - 30 * 60 * 1000) } },
    select: { id: true },
  });
  if (running) return { ok: false, error: "A discovery is already running for this campaign. Wait for it to finish." };

  const summary = await startDiscovery({ campaignId, source: source as DiscoverySource, userId: user.id, marketplace });
  revalidateCampaign(campaignId);
  return { ok: true, summary };
}

/** Admin only: which fields Meta offers for a Creator Marketplace creator. Names only; the token never leaves the server. */
export async function checkMarketplaceFieldsAction(): Promise<FieldCheck> {
  const user = await requireUser();
  if (user.role !== "admin") return { ok: false, error: "Only an admin can check the Creator Marketplace fields." };
  return checkMarketplaceFields();
}

/** Continues a running discovery by one slice, for the screen that started it. */
export async function continueDiscoveryAction(runId: string): Promise<DiscoveryActionResult> {
  const user = await requireUser();
  if (user.role !== "admin") return { ok: false, error: "Only an admin can run discovery." };
  const run = await visibleRun(user, runId);
  if (!run) return { ok: false, error: "That discovery run does not exist." };

  const summary = await discoverySlice(runId);
  if (summary.done) revalidateCampaign(run.campaignId);
  return { ok: true, summary };
}

/** A reviewer names the account behind an Instagram post Meta would not attribute. */
export async function attributePostAction(runId: string, permalink: string, handle: string): Promise<AttributeOutcome> {
  const user = await requireUser();
  const run = await visibleRun(user, runId);
  if (!run) return { ok: false, error: "That discovery run does not exist." };
  const result = await attributePost({ runId, permalink, handle, userId: user.id, userName: user.name });
  if (result.ok) revalidateCampaign(run.campaignId);
  return result;
}

/** A reviewer drops a waiting Instagram post from the queue without naming its author. */
export async function dismissPostAction(runId: string, permalink: string): Promise<{ ok: boolean }> {
  const user = await requireUser();
  const run = await visibleRun(user, runId);
  if (!run) return { ok: false };
  const ok = await dismissPost({ runId, permalink });
  if (ok) revalidatePath(`/campaigns/${run.campaignId}/review`);
  return { ok };
}

function revalidateCampaign(campaignId: string) {
  revalidatePath(`/campaigns/${campaignId}`);
  revalidatePath(`/campaigns/${campaignId}/review`);
  revalidatePath("/influencers");
}

/** The run, only if it belongs to a brand this user may see. */
function visibleRun(user: Parameters<typeof allowed>[0], runId: string) {
  return db.discoveryRun.findFirst({ where: { id: runId, campaign: allowed(user).campaigns }, select: { campaignId: true } });
}
