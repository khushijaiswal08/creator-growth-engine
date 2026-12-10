import type { CreatorStatus, Prisma } from "@prisma/client";
import type { BrandScope } from "@/lib/brand-scope";

/**
 * What needs a person today, most urgent first. A creator appears in one
 * group only. Shared by the home page (the task list) and the shell (the
 * count on the bell), so both always agree.
 */
export const QUEUES: {
  key: string;
  title: string;
  /** The chip name on Home's tabs. */
  short: string;
  statuses: CreatorStatus[];
  message: boolean;
}[] = [
  { key: "replies", title: "Reply today", short: "Replies", statuses: ["replied", "negotiating"], message: true },
  { key: "selection", title: "Send the product link", short: "Links", statuses: ["interested", "agreed"], message: true },
  { key: "followups", title: "Follow-ups due", short: "Follow-ups", statuses: ["follow_up_due"], message: true },
  { key: "first", title: "First messages", short: "First messages", statuses: ["approved", "outreach_scheduled"], message: true },
  { key: "gifts", title: "Gifts needing you", short: "Gifts", statuses: ["address_collected"], message: false },
  { key: "delivery", title: "Parcels to check", short: "Parcels", statuses: ["product_shipped"], message: false },
  { key: "content", title: "Content to chase", short: "Content", statuses: ["content_expected"], message: true },
  { key: "posted", title: "Posts to check", short: "Posts", statuses: ["content_received", "content_posted"], message: false },
  { key: "review", title: "To review", short: "Review", statuses: ["discovered", "scored"], message: false },
];

export const DUE_STATUSES: CreatorStatus[] = QUEUES.flatMap((queue) => queue.statuses);

/** Campaigns still being worked, within what the person sees. */
export function openCampaignIn(view: BrandScope): Prisma.CampaignWhereInput {
  return { status: { not: "archived" }, ...view.campaigns };
}

/**
 * "Start fresh" (9 Dec 2026): per brand, the time its reminders start from (BrandSettings.remindersFrom, read by
 * src/lib/reminders-from.ts). A brand that is not listed has no cutoff.
 */
export type RemindersFrom = Record<string, Date>;

/**
 * What counts as new after a brand's cutoff: a next step that fell due after it, or a reply the creator sent after it.
 * The old due time is what is compared, and the daily run keeps it (src/lib/automation.ts keepDueTime), so the old
 * items do not come back by themselves. A new step (a new status, a new reply, a gift) brings the creator back.
 */
function newSince(from: Date): Prisma.CampaignCreatorWhereInput[] {
  return [{ nextActionDueAt: { gte: from } }, { messages: { some: { direction: "inbound", sentAt: { gte: from } } } }];
}

/** The cutoff rule for the brands in the view, each brand with its own time; null when none of them has one. */
export function freshWhere(view: BrandScope, fresh: RemindersFrom): Prisma.CampaignCreatorWhereInput | null {
  const cutoffs = Object.entries(fresh).filter(([brandId]) => view.includes(brandId));
  if (cutoffs.length === 0) return null;
  // One brand on screen: only its own rule.
  if (view.brandId !== null) return { OR: newSince(cutoffs[0][1]) };
  // Every brand: brands without a cutoff as before, each other brand by its own time.
  return {
    OR: [
      { campaign: { brandId: { notIn: cutoffs.map(([brandId]) => brandId) } } },
      ...cutoffs.map(([brandId, from]) => ({ campaign: { brandId }, OR: newSince(from) })),
    ],
  };
}

/**
 * "Due" means a person owes the next step now: it is waiting on the team, or the wait for the creator has run out.
 * The cutoff rule sits under OR, so pages can still add their own AND (Creator Connections) without replacing it.
 */
export function dueWhere(view: BrandScope, statuses: CreatorStatus[], now: Date, fresh: RemindersFrom): Prisma.CampaignCreatorWhereInput {
  return {
    status: { in: statuses },
    campaign: openCampaignIn(view),
    influencer: { archived: false },
    nextActionDueAt: { lte: now },
    ...freshWhere(view, fresh),
  };
}
