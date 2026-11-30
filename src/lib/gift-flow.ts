import type { Prisma } from "@prisma/client";
import { logActivity } from "@/lib/activity";
import { refreshNextAction } from "@/lib/automation";
import { db } from "@/lib/db";
import { DAY_MS, isoDay } from "@/lib/format";
import { statusChangeText } from "@/lib/status";

/** The items that go out: approved ones, and the lines of gifts approved before items were decided one by one (null). */
export const SENT_LINES: Prisma.GiftOrderLineWhereInput = { OR: [{ approved: true }, { approved: null }] };

/**
 * A person approves a gift item by item (28 Nov 2026: no automatic rules). Every item gets Approve or
 * Don't approve; at least one must be approved (otherwise the gift is cancelled instead). The gift moves
 * to "approved" with the first approved item as its main product, and only approved items ever go to
 * the ERP or Amazon. A gift from before 19 Nov 2026 has no item rows: its one product counts as one item.
 */
export async function decideGiftItems(
  giftId: string,
  decisions: Record<string, boolean>,
  userId: string,
  now = new Date(),
): Promise<{ ok: true; approved: number; rejected: number } | { ok: false; error: string }> {
  const gift = await db.giftOrder.findUnique({
    where: { id: giftId },
    select: {
      id: true,
      status: true,
      productId: true,
      quantity: true,
      product: { select: { title: true, sku: true, price: true } },
      campaignCreator: { select: { id: true, influencerId: true } },
      lines: { orderBy: { position: "asc" }, select: { id: true, productId: true, quantity: true, product: { select: { title: true, sku: true, price: true } } } },
    },
  });
  if (!gift || gift.status !== "needs_approval") return { ok: false, error: "This gift is no longer waiting for approval. Refresh the page." };
  const legacy = gift.lines.length === 0;
  const items = legacy ? [{ id: gift.id, productId: gift.productId, quantity: gift.quantity, product: gift.product }] : gift.lines;
  if (items.some((item) => typeof decisions[item.id] !== "boolean")) return { ok: false, error: "Choose Approve or Don't approve for every item." };
  const yes = items.filter((item) => decisions[item.id]);
  const no = items.filter((item) => !decisions[item.id]);
  if (yes.length === 0) return { ok: false, error: "No item is approved. If none of it should go, cancel the gift instead." };
  const describe = (list: typeof items) => list.map((item) => `${item.product.title} (SKU ${item.product.sku})${item.quantity > 1 ? ` x${item.quantity}` : ""}`).join(", ");

  const done = await db.$transaction(async (tx) => {
    // Written only if nobody decided this gift meanwhile.
    const written = await tx.giftOrder.updateMany({
      where: { id: gift.id, status: "needs_approval" },
      data: { status: "approved", approvedById: userId, approvedAt: now, productId: yes[0].productId, quantity: yes[0].quantity },
    });
    if (written.count === 0) return false;
    if (legacy) {
      await tx.giftOrderLine.create({ data: { giftOrderId: gift.id, productId: gift.productId, quantity: gift.quantity, position: 0, approved: true, decidedById: userId, decidedAt: now, unitPriceUsd: gift.product.price } });
    } else {
      // Each approved item keeps its Amazon price of today, so a later price change never alters a gift already given (src/lib/gift-value.ts).
      for (const item of yes) await tx.giftOrderLine.update({ where: { id: item.id }, data: { approved: true, decidedById: userId, decidedAt: now, unitPriceUsd: item.product.price } });
      if (no.length > 0) await tx.giftOrderLine.updateMany({ where: { id: { in: no.map((item) => item.id) } }, data: { approved: false, decidedById: userId, decidedAt: now } });
    }
    await logActivity(tx, {
      userId,
      kind: "note",
      campaignCreatorId: gift.campaignCreator.id,
      influencerId: gift.campaignCreator.influencerId,
      body: `Gift order approved item by item. Approved: ${describe(yes)}.${no.length > 0 ? ` Not approved: ${describe(no)}.` : ""}`,
    });
    return true;
  });
  if (!done) return { ok: false, error: "This gift was decided by someone else just now. Refresh the page." };
  await refreshNextAction(gift.campaignCreator.id, now);
  return { ok: true, approved: yes.length, rejected: no.length };
}

export async function loadGift(id: string) {
  return db.giftOrder.findUnique({
    where: { id },
    include: {
      product: { select: { title: true, sku: true } },
      campaignCreator: {
        select: { id: true, status: true, influencerId: true, campaignId: true, campaign: { select: { contentDueDays: true } } },
      },
    },
  });
}

type TrackingUpdate = {
  orderNumber?: string | null;
  carrier?: string | null;
  trackingNumber?: string | null;
  /** When Amazon shipped it, if the file says; otherwise the day the tracking number arrives here. */
  shipped?: Date | null;
  delivered?: Date | null;
  problem?: string | null;
};

type TrackingResult = { error: string } | { error: null; campaignId: string; influencerId: string };

/**
 * Applies order and tracking details to one gift order and moves the creator on:
 *
 *   order number    -> Ordered
 *   tracking number -> Shipped, creator becomes "Product shipped"
 *   delivered date  -> Delivered, creator becomes "Content expected" and the
 *                      content clock starts from that date, not from dispatch
 */
export async function applyTracking(giftId: string, update: TrackingUpdate, userId: string): Promise<TrackingResult> {
  const gift = await loadGift(giftId);
  if (!gift) return { error: "Gift order not found." };
  if (gift.status === "cancelled") return { error: "That gift order was cancelled." };
  if (gift.status === "needs_approval") return { error: "Approve the gift order first." };

  const orderNumber = update.orderNumber ?? gift.orderNumber;
  const trackingNumber = update.trackingNumber ?? gift.trackingNumber;
  const carrier = update.carrier ?? gift.carrier;
  const deliveredAt = update.delivered ?? gift.deliveredAt;
  const now = new Date();

  const status = update.problem
    ? "exception"
    : deliveredAt
      ? "delivered"
      : trackingNumber
        ? "shipped"
        : orderNumber
          ? "ordered"
          : gift.status;
  const shippedAt = gift.shippedAt ?? update.shipped ?? (trackingNumber || deliveredAt ? now : null);

  const creator = gift.campaignCreator;
  const where = { campaignId: creator.campaignId, influencerId: creator.influencerId };
  // Only move the creator forward along the shipping path; never pull back someone already further on.
  const creatorStatus =
    status === "delivered" && ["address_collected", "product_shipped"].includes(creator.status)
      ? ("content_expected" as const)
      : status === "shipped" && creator.status === "address_collected"
        ? ("product_shipped" as const)
        : null;

  const notes = [
    update.orderNumber && update.orderNumber !== gift.orderNumber ? `Amazon order ${update.orderNumber}` : "",
    update.trackingNumber && update.trackingNumber !== gift.trackingNumber
      ? `tracking ${[carrier, update.trackingNumber].filter(Boolean).join(" ")}`
      : "",
    update.delivered && !gift.deliveredAt ? `delivered ${isoDay(update.delivered)}` : "",
    update.problem ? `problem: ${update.problem}` : "",
  ].filter(Boolean);
  if (notes.length === 0 && status === gift.status) return { error: null, ...where };

  await db.$transaction(async (tx) => {
    await tx.giftOrder.update({
      where: { id: giftId },
      data: {
        status,
        orderNumber,
        carrier,
        trackingNumber,
        shippedAt,
        deliveredAt,
        trackingStatus:
          update.problem ?? (status === "delivered" ? "Delivered" : status === "shipped" ? "In transit" : gift.trackingStatus),
      },
    });
    if (creatorStatus) {
      await tx.campaignCreator.update({
        where: { id: creator.id },
        data: {
          status: creatorStatus,
          contentDueAt:
            creatorStatus === "content_expected" && deliveredAt
              ? new Date(deliveredAt.getTime() + creator.campaign.contentDueDays * DAY_MS)
              : undefined,
        },
      });
      await logActivity(tx, {
        userId,
        kind: "status_change",
        campaignCreatorId: creator.id,
        influencerId: creator.influencerId,
        body: `${statusChangeText(creator.status, creatorStatus)}.`,
      });
    }
    await logActivity(tx, {
      userId,
      kind: "note",
      campaignCreatorId: creator.id,
      influencerId: creator.influencerId,
      body: `Gift order updated: ${notes.join(", ") || status}.`,
    });
  });
  await refreshNextAction(creator.id, now);
  return { error: null, ...where };
}
