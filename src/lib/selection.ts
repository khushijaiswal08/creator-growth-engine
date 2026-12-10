import { randomBytes } from "node:crypto";
import { appBaseUrl } from "@/lib/app-url";
import { db } from "@/lib/db";
import { DAY_MS } from "@/lib/format";

/** A selection link works for this many days after it is made. */
export const SELECTION_LINK_DAYS = 14;

/** 192 random bits, URL-safe. Cannot be guessed; nothing about the creator is in it. */
export function newSelectionToken(): string {
  return randomBytes(24).toString("base64url");
}

/** Most pieces the team can let one creator choose on their link. */
export const MAX_SELECTION_LIMIT = 5;

/**
 * The products a creator's link offers: the creator's own list when the team edited the link (10 Dec 2026),
 * otherwise the campaign's chosen products (empty means every giftable product of the campaign).
 */
export function offeredProductIds(creator: { selectionProductIds: string[]; campaign: { featuredProductIds: string[] } }): string[] {
  return creator.selectionProductIds.length > 0 ? creator.selectionProductIds : creator.campaign.featuredProductIds;
}

/** A limit as typed or sent: a whole number from 1 to MAX_SELECTION_LIMIT, or null. */
export function cleanSelectionLimit(raw: unknown): number | null {
  const value = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  return Number.isInteger(value) && value >= 1 && value <= MAX_SELECTION_LIMIT ? value : null;
}

/** True when a link is past its expiry or has already been used. */
export function selectionLinkExpired(creator: { selectionExpiresAt: Date | null; selectionUsedAt: Date | null }, now = new Date()): boolean {
  if (creator.selectionUsedAt) return true;
  // A link made before expiry existed is treated as expired, so every live link has a date.
  if (!creator.selectionExpiresAt) return true;
  return creator.selectionExpiresAt.getTime() <= now.getTime();
}

/**
 * The creator's private product-selection link. The token is long and random,
 * so the link cannot be guessed. It is reused while it is still valid; an
 * expired or used link is replaced by a fresh one with a new expiry.
 * A caller that has just loaded the creator row passes its link fields as
 * `known`, which saves re-reading them.
 */
export async function ensureSelectionUrl(
  campaignCreatorId: string,
  now = new Date(),
  known?: { selectionToken: string | null; selectionExpiresAt: Date | null; selectionUsedAt: Date | null },
): Promise<string> {
  const existing =
    known ??
    (await db.campaignCreator.findUnique({
      where: { id: campaignCreatorId },
      select: { selectionToken: true, selectionExpiresAt: true, selectionUsedAt: true },
    }));
  let token = existing?.selectionToken ?? null;
  if (!token || !existing || selectionLinkExpired(existing, now)) {
    token = newSelectionToken();
    await db.campaignCreator.update({
      where: { id: campaignCreatorId },
      data: { selectionToken: token, selectionExpiresAt: new Date(now.getTime() + SELECTION_LINK_DAYS * DAY_MS), selectionUsedAt: null },
    });
  }
  return `${await appBaseUrl()}/select/${token}`;
}
