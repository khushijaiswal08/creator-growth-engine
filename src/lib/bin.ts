import type { BrandScope } from "@/lib/brand-scope";
import { logActivity } from "@/lib/activity";
import { db } from "@/lib/db";
import { OPEN_GIFT_STATUSES } from "@/lib/gifts";

/**
 * The bin at the end of each row on the Creators and Campaigns lists (9 Dec 2026, Khushi: "add a bin option").
 *
 * Nothing goes for good. "Move to Bin" is the archive the app already had: the creator (archived) or the
 * campaign (status archived) leaves the list and can be brought back from the Bin view with Restore. Gift
 * orders, Amazon and ERP orders, messages, content and activity history are never touched; every foreign key
 * on them is Restrict, so a hard delete would fail anyway.
 *
 * Before anything moves, the person is shown what is linked to it (previewCreatorBin, previewCampaignBin),
 * counted inside their brand. Who may do it follows the existing rules:
 *   creator   anyone who can see them; someone tied to one brand may not bin a creator another brand also
 *             works with, because binning hides the person from every brand.
 *   campaign  admins only (src/lib/campaign-removal.ts does the move and logs it).
 */

type Who = { userId: string; role: string; scope: BrandScope };

export type BinPreview =
  | { ok: true; name: string; binned: boolean; lines: string[]; openGifts: number }
  | { ok: false; error: string };

export type BinResult = { ok: true; message: string } | { ok: false; error: string };

const plural = (count: number, one: string, many: string) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
const OPEN = [...OPEN_GIFT_STATUSES];

const CREATOR_NOT_YOURS: BinPreview & BinResult = { ok: false, error: "That creator is not one you can change." };
const CAMPAIGN_NOT_YOURS: BinPreview & BinResult = { ok: false, error: "That campaign is not one you can change." };

async function sharedWithAnotherBrand(influencerId: string, scope: BrandScope): Promise<boolean> {
  return scope.brandId !== null && (await db.campaignCreator.count({ where: { influencerId, NOT: scope.creators } })) > 0;
}

/** What binning this creator affects, counted inside the person's brand. */
export async function previewCreatorBin(influencerId: string, who: Who): Promise<BinPreview> {
  const creator = await db.influencer.findFirst({ where: { id: influencerId, ...who.scope.influencers }, select: { id: true, name: true, archived: true } });
  if (!creator) return CREATOR_NOT_YOURS;
  if (await sharedWithAnotherBrand(creator.id, who.scope)) {
    return { ok: false, error: `${creator.name} also works with another brand, so only someone who sees every brand can move them to or from the Bin.` };
  }
  const inScope = { influencerId: creator.id, ...who.scope.creators };
  const [campaigns, gifts, openGifts, messages, posts, content] = await Promise.all([
    db.campaignCreator.count({ where: inScope }),
    db.giftOrder.count({ where: { campaignCreator: inScope } }),
    db.giftOrder.count({ where: { campaignCreator: inScope, status: { in: OPEN } } }),
    db.message.count({ where: { campaignCreator: inScope } }),
    db.post.count({ where: { campaignCreator: inScope } }),
    db.contentAsset.count({ where: { campaignCreator: inScope, archived: false } }),
  ]);
  return {
    ok: true,
    name: creator.name,
    binned: creator.archived,
    openGifts,
    lines: [
      `In ${plural(campaigns, "campaign", "campaigns")}`,
      `${plural(gifts, "gift order", "gift orders")}${openGifts > 0 ? ` (${openGifts.toLocaleString("en-US")} still open)` : ""}`,
      plural(messages, "message", "messages"),
      `${plural(posts, "post", "posts")}, ${plural(content, "uploaded file", "uploaded files")}`,
    ],
  };
}

/** Moves a creator to the Bin (binned: true) or brings them back (false). Logged on the creator. */
export async function setCreatorBinned(influencerId: string, binned: boolean, who: Who): Promise<BinResult> {
  const creator = await db.influencer.findFirst({ where: { id: influencerId, ...who.scope.influencers }, select: { id: true, name: true, archived: true } });
  if (!creator) return CREATOR_NOT_YOURS;
  if (creator.archived === binned) return { ok: true, message: binned ? `${creator.name} is already in the Bin.` : `${creator.name} is not in the Bin.` };
  if (await sharedWithAnotherBrand(creator.id, who.scope)) {
    return { ok: false, error: `${creator.name} also works with another brand, so only someone who sees every brand can move them to or from the Bin.` };
  }
  await db.$transaction(async (tx) => {
    await tx.influencer.update({ where: { id: creator.id }, data: { archived: binned }, select: { id: true } });
    await logActivity(tx, {
      userId: who.userId,
      kind: binned ? "influencer_archived" : "influencer_unarchived",
      influencerId: creator.id,
      body: binned ? "Moved to the Bin. Campaigns, gifts, messages and history are kept." : "Restored from the Bin.",
    });
  });
  return { ok: true, message: binned ? `${creator.name} moved to the Bin.` : `${creator.name} is back on the Creators list.` };
}

/** What binning this campaign affects. Admins only, inside their brand. */
export async function previewCampaignBin(campaignId: string, who: Who): Promise<BinPreview> {
  if (who.role !== "admin") return { ok: false, error: "Only an admin can move a campaign to the Bin." };
  const campaign = await db.campaign.findFirst({ where: { id: campaignId, ...who.scope.campaigns }, select: { id: true, name: true, status: true } });
  if (!campaign) return CAMPAIGN_NOT_YOURS;
  const inCampaign = { campaignId: campaign.id };
  const [creators, gifts, openGifts, messages] = await Promise.all([
    db.campaignCreator.count({ where: inCampaign }),
    db.giftOrder.count({ where: { campaignCreator: inCampaign } }),
    db.giftOrder.count({ where: { campaignCreator: inCampaign, status: { in: OPEN } } }),
    db.message.count({ where: { campaignCreator: inCampaign } }),
  ]);
  return {
    ok: true,
    name: campaign.name,
    binned: campaign.status === "archived",
    openGifts,
    lines: [
      plural(creators, "creator", "creators"),
      `${plural(gifts, "gift order", "gift orders")}${openGifts > 0 ? ` (${openGifts.toLocaleString("en-US")} still open)` : ""}`,
      plural(messages, "message", "messages"),
    ],
  };
}
