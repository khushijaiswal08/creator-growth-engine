import type { CollaborationType, CreatorStatus } from "@prisma/client";
import { sealAddress } from "@/lib/address-crypto";
import { automationUserId, refreshNextAction } from "@/lib/automation";
import { isEmail } from "@/lib/csv";
import { db } from "@/lib/db";
import { giftableProductsWhere, normaliseCountry } from "@/lib/gifts";
import { loadSuppressions } from "@/lib/suppression";
import { TERMINAL_STATUSES } from "@/lib/next-action";
import { describeProduct } from "@/lib/product-list";
import { offeredProductIds, selectionLinkExpired } from "@/lib/selection";
import { statusChangeText } from "@/lib/status";
import { usStateCode } from "@/lib/us-states";

const LIMITS = { shipName: 100, address1: 150, address2: 150, city: 80, state: 60, postalCode: 20, country: 60, phone: 30, note: 500 };

export type SelectionValues = {
  shipName: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  phone: string;
  note: string;
};

type SelectionResult =
  | { ok: false; error: string }
  | { ok: true; approved: boolean; campaignId: string; influencerId: string };

// Worded like the page a spent link opens on: a creator who confirmed in another tab is told their choice is in.
const LINK_INACTIVE ="This link is no longer active. If you have already chosen your gift, your choice is in. Otherwise, reply to our message and we will send you a new one.";

/**
 * Records a creator's product choice, shipping address and email. The long random
 * token is what proves who is asking, so nothing else from the caller is
 * trusted: the link must be unexpired and unused, the product must be one the
 * campaign offers, and the email must be real and not on the do-not-contact list.
 * The gift then waits for a person to approve its items (no automatic rules since
 * 28 Nov 2026). The link is spent once this succeeds.
 */
export async function recordSelection(token: string, productIdsRaw: string | string[], raw: SelectionValues, emailRaw: string, now = new Date()): Promise<SelectionResult> {
  // One piece, or up to the creator's own limit (10 Dec 2026).
  const productIds = [...new Set((Array.isArray(productIdsRaw) ? productIdsRaw : [productIdsRaw]).map((id) => String(id ?? "").trim()).filter(Boolean))];
  const email = emailRaw.trim().toLowerCase();
  if (!email) return { ok: false, error: "Please give your email address, so we can tell you when your gift arrives." };
  if (email.length > 200 || !isEmail(email)) return { ok: false, error: "Please check your email address." };
  const creator = token
    ? await db.campaignCreator.findUnique({
        where: { selectionToken: token },
        include: {
          campaign: { select: { id: true, name: true, brandId: true, giftArticles: true, featuredProductIds: true, status: true } },
          influencer: { select: { id: true, archived: true, email: true, profiles: { select: { platform: true, handle: true } } } },
          giftOrders: { where: { status: { not: "cancelled" } }, select: { id: true } },
        },
      })
    : null;
  if (!creator || creator.influencer.archived || creator.campaign.status === "archived" || selectionLinkExpired(creator, now)) {
    return { ok: false, error: LINK_INACTIVE };
  }
  if (TERMINAL_STATUSES.has(creator.status)) {
    return { ok: false, error: "This link is no longer active. Please reply to our message and we will help." };
  }
  if (creator.giftOrders.length > 0) {
    return { ok: false, error: "You have already made your choice. Reply to our message if you need to change it." };
  }
  // An address on the do-not-contact list is never used; the creator is not told why (this page is public).
  // The address typed here, and the one already on record for the creator, are both checked.
  const target = { email, profiles: creator.influencer.profiles };
  const onRecord = creator.influencer.email ? { email: creator.influencer.email, profiles: [] } : null;
  const suppressed = await loadSuppressions(onRecord ? [target, onRecord] : [target]);
  if (suppressed.reasonFor(target) || (onRecord && suppressed.reasonFor(onRecord))) {
    return { ok: false, error: "We can't use this email address. Please give another one, or reply to our message." };
  }
  if (productIds.length === 0) return { ok: false, error: "Please choose a product." };
  const limit = Math.max(1, creator.selectionLimit);
  if (productIds.length > limit) return { ok: false, error: limit === 1 ? "Please choose one piece." : `Please choose up to ${limit} pieces.` };
  // The creator's own product list, when the team set one, replaces the campaign's (offeredProductIds).
  const choosing = { ...creator, campaign: { ...creator.campaign, featuredProductIds: offeredProductIds(creator) } };
  const saved = await saveGiftChoice(choosing, productIds.map((productId) => ({ productId, quantity: 1 })), raw, { actor: await automationUserId(), by: null }, now, email);
  // Kept on the creator too when they had none, never overwriting one the team already has.
  if (saved.ok) await db.influencer.updateMany({ where: { id: creator.influencer.id, email: null }, data: { email } });
  return saved;
}

/** One product of a gift and its units. */
export type GiftItem = { productId: string; quantity: number };
/** Most different products in one gift, and most units of one product. */
export const MAX_LINES = 20;
export const MAX_UNITS = 20;

/**
 * The shipping address rules every way in uses (the creator's link, the team's forms, Edit address):
 * name and full address present, nothing too long, a plausible phone, the country tidied, and a US
 * state kept as its two-letter code ("Florida" -> "FL") because the ERP and Amazon take nothing else.
 */
export function checkAddress(raw: SelectionValues, byPerson: boolean): { ok: true; values: SelectionValues } | { ok: false; error: string } {
  const values = { ...raw, country: normaliseCountry(raw.country) };
  for (const key of ["shipName", "address1", "city", "state", "postalCode", "country"] as const) {
    if (!values[key]) return { ok: false, error: byPerson ? "Fill in the name and the full shipping address." : "Please fill in your name and full shipping address." };
  }
  for (const [key, max] of Object.entries(LIMITS)) {
    if (values[key as keyof SelectionValues].length > max) return { ok: false, error: "One of the fields is too long." };
  }
  if (values.phone && !/^[0-9+()\-.\s]{7,30}$/.test(values.phone)) return { ok: false, error: "Please check the phone number." };
  if (values.country === "United States") {
    const code = usStateCode(values.state);
    if (!code) return { ok: false, error: byPerson ? "Choose the US state from the list." : "Please choose your US state from the list." };
    values.state = code;
  }
  return { ok: true, values };
}

/** Thrown inside the write when another gift for the same creator got in first; rolls the write back. */
class GiftAlreadyChosen extends Error {}

type ChoosingCreator = {
  id: string;
  influencerId: string;
  status: CreatorStatus;
  collaborationType: CollaborationType | null;
  approvedFee: number | null;
  selectionSentAt: Date | null;
  // featuredProductIds only on the creator's own link, so it offers and accepts exactly the campaign's products.
  campaign: { id: string; brandId: string; giftArticles: string[]; featuredProductIds?: string[] };
};

/**
 * What a gift choice goes through, whoever records it: the creator on their link, or a
 * person typing in what the creator sent by message. The same address checks, the same
 * product check and the same encryption apply either way, and either way the creator's
 * selection link is spent, so the link cannot make a second gift (the team can still enter more by hand). Every gift then waits for a
 * person, who approves it item by item on the Gifts page (28 Nov 2026: Palak asked for a
 * checklist of items instead of automatic rules). `by` is the person who typed it in
 * (null when the creator used their link).
 */
export async function saveGiftChoice(
  creator: ChoosingCreator,
  items: GiftItem[],
  raw: SelectionValues,
  who: { actor: string; by: { name: string } | null },
  now = new Date(),
  contactEmail: string | null = null,
): Promise<SelectionResult> {
  const checked = checkAddress(raw, who.by !== null);
  if (!checked.ok) return checked;
  const { values } = checked;

  // The items: each the same product at most once (units added up), 1 to MAX_UNITS units each.
  const wanted = new Map<string, number>();
  for (const item of items) {
    if (!item.productId) continue;
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_UNITS) {
      return { ok: false, error: `Units must be a whole number from 1 to ${MAX_UNITS}.` };
    }
    wanted.set(item.productId, (wanted.get(item.productId) ?? 0) + item.quantity);
  }
  if (wanted.size === 0) return { ok: false, error: who.by ? "Add at least one product." : "Please choose a product." };
  if (wanted.size > MAX_LINES) return { ok: false, error: `A gift can hold at most ${MAX_LINES} different products.` };
  if ([...wanted.values()].some((units) => units > MAX_UNITS)) return { ok: false, error: `Units must be a whole number from 1 to ${MAX_UNITS}.` };

  // Every product must be one this campaign actually offers, whatever the form says.
  const found = await db.product.findMany({
    where: { id: { in: [...wanted.keys()] }, ...giftableProductsWhere(creator.campaign) },
    select: { id: true, title: true, color: true, size: true, sku: true, price: true },
  });
  if (found.length !== wanted.size) {
    return { ok: false, error: who.by ? "A product is not offered in this campaign. Remove it or choose another." : "That product is no longer available. Please choose another." };
  }
  const byId = new Map(found.map((product) => [product.id, product]));
  const lines = [...wanted].map(([productId, quantity]) => ({ product: byId.get(productId)!, quantity }));
  // Nothing is approved here: a person ticks each item on the Gifts page (approveGiftItems).
  const approved = false;
  const { actor } = who;
  const automated = who.by === null;
  const productsText = lines.map(({ product, quantity }) => `${describeProduct(product)} (SKU ${product.sku})${quantity > 1 ? ` x${quantity}` : ""}`).join(", ");
  const how = who.by
    ? `${who.by.name} entered the gift by hand from the creator's message: ${productsText} and a shipping address.`
    : `the creator chose ${productsText} and gave a shipping address.`;
  const waitingNote = `Gift order waiting for a person to approve its ${lines.length === 1 ? "item" : `${lines.length} items`} in Gifts.`;

  // Personal details are encrypted before they are written.
  const address = sealAddress({
    shipName: values.shipName,
    address1: values.address1,
    address2: values.address2 || null,
    city: values.city,
    state: values.state,
    postalCode: values.postalCode,
    phone: values.phone || null,
  });

  const created = await db.$transaction(async (tx) => {
    // The creator's row is written FIRST, which locks it until this transaction ends. A second
    // writer for the same creator (the creator on their link while a person enters the gift by
    // hand, or two people at once) waits here, and once the first one has committed it sees that
    // gift below and stops. Checking before the transaction alone would let both through.
    // The link is spent: the token is dropped so the same address never answers twice.
    await tx.campaignCreator.update({
      where: { id: creator.id },
      data: { status: "address_collected", selectionSentAt: creator.selectionSentAt ?? now, selectionToken: null, selectionUsedAt: now },
    });
    // On the creator's own link a second gift is refused (a double click or a second tab must not make two). A gift the
    // team enters by hand may be another one: a creator can get as many gifts as the team wants (11 Dec 2026, Khushi).
    if (who.by === null && (await tx.giftOrder.count({ where: { campaignCreatorId: creator.id, status: { not: "cancelled" } } })) > 0) {
      throw new GiftAlreadyChosen();
    }
    await tx.giftOrder.create({
      data: {
        campaignCreatorId: creator.id,
        // Line 1 is mirrored here, so every screen that shows "the product" keeps working.
        productId: lines[0].product.id,
        quantity: lines[0].quantity,
        lines: { create: lines.map(({ product, quantity }, position) => ({ productId: product.id, quantity, position })) },
        status: "needs_approval",
        ...address,
        country: values.country,
        contactEmail,
        creatorNote: values.note || null,
        approvalNote: null,
        approvedById: null,
        approvedAt: null,
      },
    });
    await tx.activity.createMany({
      data: [
        {
          userId: actor,
          automated,
          campaignCreatorId: creator.id,
          influencerId: creator.influencerId,
          kind: "status_change",
          body: `${statusChangeText(creator.status, "address_collected")}: ${how}`,
        },
        {
          userId: actor,
          automated,
          campaignCreatorId: creator.id,
          influencerId: creator.influencerId,
          kind: "note",
          body: waitingNote,
        },
      ],
    });
    return true;
  }).catch((error: unknown) => {
    if (error instanceof GiftAlreadyChosen) return false;
    throw error;
  });
  if (!created) {
    return { ok: false, error: who.by ? "This creator already has a gift. Open it in Gifts instead." : "You have already made your choice. Reply to our message if you need to change it." };
  }
  await refreshNextAction(creator.id, now);

  return { ok: true, approved, campaignId: creator.campaign.id, influencerId: creator.influencerId };
}
