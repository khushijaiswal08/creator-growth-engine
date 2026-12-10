"use server";

import type { CreatorStatus, TemplatePurpose } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { logActivity } from "@/lib/activity";
import { refreshNextAction } from "@/lib/automation";
import { allowed, type BrandScope } from "@/lib/brand-scope";
import { amazonShown, brandName } from "@/lib/brands";
import { campaignProductsText, inSavedOrder } from "@/lib/campaign-messages";
import { isAmazonCreator, type Channel } from "@/lib/channels";
import { ensureUploadUrl, uploadLinkExpiry } from "@/lib/content-upload";
import { db } from "@/lib/db";
import { kindLabel } from "@/lib/product-kind";
import { profileLabel } from "@/lib/profile-url";
import type { SavedMessageView } from "@/lib/saved-messages";
import { savedMessagesOf } from "@/lib/saved-messages-db";
import { cleanSelectionLimit, ensureSelectionUrl } from "@/lib/selection";
import { productPhrase } from "@/lib/template";
import { requireUser } from "@/lib/session";
import { CREATOR_STATUS_LABELS, PRE_CONTACT_STATUSES, SEND_BLOCKED_STATUSES, statusChangeText } from "@/lib/status";
import { loadSuppressions } from "@/lib/suppression";

type LogMessageInput = {
  campaignCreatorId: string;
  /** dm (a profile the browser opened), amazon (the Creator Connections thread) or email (the mail app). */
  channel: Channel;
  /** The profile, for a DM; null for Amazon and email. */
  socialProfileId: string | null;
  templateId: string | null;
  body: string;
  /** With the selection link in the message: how many pieces the creator may choose (10 Dec 2026). */
  selectionLimit?: number | null;
};

type LogMessageResult =
  | { ok: true; movedToContacted: boolean }
  | { ok: false; error: string };

/** From the address onwards: a gift is on its way or has arrived, so there will be content to send. */
const UPLOAD_STAGES: ReadonlySet<CreatorStatus> = new Set(["address_collected", "product_shipped", "content_expected", "content_received", "content_posted", "completed", "no_content"]);

/**
 * Loads the creator and applies every rule that can forbid contact, the suppression list included.
 * A creator of a brand outside the scope is not found at all.
 */
async function loadSendable(campaignCreatorId: string, scope: BrandScope) {
  const creator = await db.campaignCreator.findFirst({
    where: { id: campaignCreatorId, ...scope.creators },
    include: { influencer: { include: { profiles: true } }, campaign: { select: { id: true, name: true, brandId: true, featuredProductIds: true, creatorConnections: true } } },
  });
  if (!creator) return { ok: false as const, error: "This creator is no longer in the campaign." };

  if (creator.influencer.archived) return { ok: false as const, error: "This influencer is archived." };
  if (SEND_BLOCKED_STATUSES.has(creator.status)) {
    return {
      ok: false as const,
      error: `Creators marked ${CREATOR_STATUS_LABELS[creator.status]} cannot be messaged.`,
    };
  }

  // The brands share creators (9 Dec 2026): one who opted out or was blocked in any brand's campaign is not messaged
  // from any other campaign either. Where it was set is never named.
  const [suppressions, blockedElsewhere] = await Promise.all([
    loadSuppressions([creator.influencer]),
    db.campaignCreator.findFirst({ where: { influencerId: creator.influencerId, status: { in: [...SEND_BLOCKED_STATUSES] } }, select: { id: true } }),
  ]);
  const suppressed = suppressions.reasonFor(creator.influencer);
  if (suppressed) return { ok: false as const, error: `On the suppression list: ${suppressed}` };
  if (blockedElsewhere) return { ok: false as const, error: "Do not contact: this creator asked not to be contacted." };

  return { ok: true as const, creator };
}

/** What the message dialog needs once the creator may be contacted, or why they may not. */
export type MessageAllowed =
  | {
      ok: true;
      brand: string;
      selectionUrl: string;
      uploadUrl: string | null;
      amazonUrl: string | null;
      email: string | null;
      amazonCreator: boolean;
      /** Their Amazon storefront handle, when known (7 Dec 2026). */
      amazonHandle: string | null;
      /** The creator's campaign is an Amazon Creator Connections campaign: Amazon first, whatever the status. */
      creatorConnections: boolean;
      creatorConnectionsUrl: string | null;
      /** The product the creator chose (their latest gift), as the {product} words; null before they chose (30 Nov 2026). */
      giftProduct: string | null;
      /** The creator's campaign, and its own live messages: the dialog shows these instead of the general ones they replace. */
      campaign: { id: string; name: string };
      campaignTemplates: CampaignTemplate[];
      /** {campaign_products}: the campaign's featured products that can be sent, one per line; "" when none. */
      campaignProducts: string;
      /** {store_link}: the brand's Amazon store page, or "" when not set. */
      storeUrl: string;
      /** The signed-in person's own saved messages, newest first (10 Dec 2026). */
      savedMessages: SavedMessageView[];
      /** How many pieces the creator may choose on their selection link (10 Dec 2026). */
      selectionLimit: number;
      /** False for a brand with no Amazon tools (Ridhi, 10 Dec 2026): no Amazon Creator Connections channel. */
      amazonTools: boolean;
    }
  | { ok: false; error: string };

/**
 * Called when the message dialog opens. The copy-and-open button stays
 * disabled until this passes, so the suppression list is checked before the
 * user can send anything, not only when the message is logged. Also returns
 * what the templates and the channels need: the brand, the creator's
 * product-selection link, their content-upload link once a gift is on its way,
 * their Amazon tracking link when one is saved, their email and the brand's
 * Creator Connections page. The window has no Product dropdown (9 Dec 2026):
 * {product} is the product the creator chose, or a general phrase before that.
 */
/** A campaign's own message, as the dialog needs it. */
export type CampaignTemplate = { id: string; name: string; purpose: TemplatePurpose; body: string; campaignId: string; replacesId: string | null };

export async function checkMessageAllowed(campaignCreatorId: string): Promise<MessageAllowed> {
  const user = await requireUser();
  const sendable = await loadSendable(campaignCreatorId, allowed(user));
  if (!sendable.ok) return sendable;
  const brandId = sendable.creator.campaign.brandId;
  const now = new Date();
  // The links are made here, after loadSendable has passed the suppression list, and in parallel with the reads:
  // the creator row already holds their current tokens, and the two links write different columns.
  const { campaign } = sendable.creator;
  const [settings, amazonLink, selectionUrl, uploadUrl, gift, campaignTemplates, featured, savedMessages] = await Promise.all([
    db.brandSettings.findUnique({ where: { brandId }, select: { creatorConnectionsUrl: true, amazonStoreUrl: true } }),
    // The newest live link, when a creator has more than one (a link saved by name only has no address to send).
    db.attributionLink.findFirst({ where: { campaignCreatorId, archived: false, url: { not: null } }, orderBy: { createdAt: "desc" }, select: { url: true } }),
    ensureSelectionUrl(campaignCreatorId, now, sendable.creator),
    // Only once there is content to send: before that, an upload link would mean nothing to the creator.
    UPLOAD_STAGES.has(sendable.creator.status) ? ensureUploadUrl(campaignCreatorId, now, sendable.creator) : null,
    // Reminders and follow-ups after a gift name the product the creator chose, with no dropdown.
    db.giftOrder.findFirst({ where: { campaignCreatorId, status: { not: "cancelled" } }, orderBy: { createdAt: "desc" }, select: { product: { select: { title: true, color: true } } } }),
    // Only this creator's own campaign: another campaign's wording can never reach the dialog.
    db.template.findMany({
      where: { campaignId: campaign.id, archived: false },
      orderBy: { name: "asc" },
      select: { id: true, name: true, purpose: true, body: true, campaignId: true, replacesId: true },
    }),
    // The campaign brand's products only, whatever ids the list holds.
    campaign.featuredProductIds.length > 0
      ? db.product.findMany({
          where: { id: { in: campaign.featuredProductIds }, brandId },
          select: { id: true, asin: true, color: true, title: true, archived: true, giftable: true, stock: true },
        })
      : [],
    // Only the signed-in person's own.
    savedMessagesOf(user.id),
  ]);
  return {
    ok: true,
    brand: brandName(sendable.creator.campaign.brandId),
    selectionUrl,
    uploadUrl,
    amazonUrl: amazonLink?.url ?? null,
    email: sendable.creator.influencer.email,
    amazonCreator: isAmazonCreator(sendable.creator.influencer),
    amazonHandle: sendable.creator.influencer.amazonHandle,
    creatorConnections: campaign.creatorConnections,
    creatorConnectionsUrl: settings?.creatorConnectionsUrl ?? null,
    giftProduct: gift ? productPhrase({ ...gift.product, title: kindLabel(gift.product.title) }) || null : null,
    campaign: { id: campaign.id, name: campaign.name },
    campaignTemplates: campaignTemplates.map((template) => ({ ...template, campaignId: campaign.id })),
    campaignProducts: campaignProductsText(inSavedOrder(campaign.featuredProductIds, featured)),
    storeUrl: settings?.amazonStoreUrl ?? "",
    savedMessages,
    selectionLimit: sendable.creator.selectionLimit,
    amazonTools: amazonShown(brandId),
  };
}

/**
 * Records a message the user is about to send by hand. Nothing is sent from
 * here: the browser copies the text and opens the DM, the Creator Connections
 * page or the mail app; this writes the Message and Activity rows and moves
 * the creator on:
 *
 *   not yet contacted -> Contacted
 *   Follow-up due     -> Contacted, with one more follow-up counted
 *   message contains the creator's selection link -> link marked as sent
 */
export async function logOutboundMessage(input: LogMessageInput): Promise<LogMessageResult> {
  const user = await requireUser();

  const body = input.body.trim();
  if (!body) return { ok: false, error: "The message is empty." };
  if (body.length > 5000) return { ok: false, error: "The message is too long." };

  const sendable = await loadSendable(input.campaignCreatorId, allowed(user));
  if (!sendable.ok) return sendable;
  const { creator } = sendable;

  // Where it went, in words for the activity log; each channel checks it really exists for this creator.
  let target: string;
  if (input.channel === "dm") {
    const profile = creator.influencer.profiles.find((p) => p.id === input.socialProfileId);
    if (!profile) return { ok: false, error: "That profile does not belong to this creator." };
    target = profileLabel(profile.platform, profile.handle);
  } else if (input.channel === "email") {
    if (!creator.influencer.email) return { ok: false, error: "This creator has no email address on record." };
    target = `email ${creator.influencer.email}`;
  } else if (input.channel === "amazon") {
    target = "Amazon Creator Connections";
  } else {
    return { ok: false, error: "Unknown channel." };
  }

  const template = input.templateId
    ? // A general template, or one of this creator's own campaign; another campaign's template is not recorded.
      await db.template.findFirst({ where: { id: input.templateId, OR: [{ campaignId: null }, { campaignId: creator.campaignId }] }, select: { id: true, name: true } })
    : null;

  const firstContact = PRE_CONTACT_STATUSES.has(creator.status);
  const isFollowUp = creator.status === "follow_up_due";
  const movedToContacted = firstContact || isFollowUp;
  const sharesSelectionLink = Boolean(creator.selectionToken && body.includes(`/select/${creator.selectionToken}`));
  const sharesUploadLink = Boolean(creator.uploadToken && body.includes(`/upload/${creator.uploadToken}`));
  const now = new Date();
  // The pieces the creator may choose, set in the message box as the link goes out (10 Dec 2026). Only with the link.
  const newLimit = sharesSelectionLink ? cleanSelectionLimit(input.selectionLimit) : null;
  const limitChanged = newLimit !== null && newLimit !== creator.selectionLimit;

  await db.$transaction(async (tx) => {
    await tx.message.create({
      data: {
        campaignCreatorId: creator.id,
        userId: user.id,
        channel: input.channel,
        direction: "outbound",
        body,
        templateId: template?.id ?? null,
        sentAt: now,
      },
    });
    await tx.campaignCreator.update({
      where: { id: creator.id },
      data: {
        lastContactedAt: now,
        status: movedToContacted ? "contacted" : undefined,
        followUpsSent: isFollowUp ? { increment: 1 } : undefined,
        selectionSentAt: sharesSelectionLink && !creator.selectionSentAt ? now : undefined,
        uploadSentAt: sharesUploadLink ? now : undefined,
        // The link's 60 days count from when it was actually sent, not from when a message box was opened.
        uploadExpiresAt: sharesUploadLink ? uploadLinkExpiry(now) : undefined,
        selectionLimit: limitChanged ? newLimit : undefined,
      },
    });
    await logActivity(tx, {
      userId: user.id,
      kind: "message_logged",
      campaignCreatorId: creator.id,
      influencerId: creator.influencerId,
      body: `${input.channel === "email" ? `Message prepared for ${target}` : `Message copied and ${target} opened`}${template ? ` (template "${template.name}")` : ""}${isFollowUp ? `, follow-up ${creator.followUpsSent + 1}` : ""}${sharesSelectionLink ? `, with the product selection link${(newLimit ?? creator.selectionLimit) > 1 ? ` (up to ${newLimit ?? creator.selectionLimit} pieces)` : ""}` : ""}${sharesUploadLink ? ", with the content upload link" : ""}.`,
    });
    if (movedToContacted) {
      await logActivity(tx, {
        userId: user.id,
        kind: "status_change",
        campaignCreatorId: creator.id,
        influencerId: creator.influencerId,
        body: `${statusChangeText(creator.status, "contacted")}.`,
      });
    }
  });
  await refreshNextAction(creator.id, now);

  revalidatePath(`/campaigns/${creator.campaignId}`);
  revalidatePath(`/influencers/${creator.influencerId}`);
  revalidatePath("/today");
  return { ok: true, movedToContacted };
}
