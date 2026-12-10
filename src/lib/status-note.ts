import { logActivity } from "@/lib/activity";
import type { BrandScope } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import { CREATOR_STATUS_LABELS } from "@/lib/status";

/**
 * The Status column on the Creators list (9 Dec 2026, Yahika: like the status column in her old sheet).
 *
 * Each row shows the creator's journey status in their campaign by itself (Replied, Product shipped...). The team
 * may type their own short note instead, like "Interested, paid". A note stays as written while the journey moves
 * on, until someone clears it; then the automatic status shows again. A note never changes the real status.
 *
 * The note is kept on the campaign link (CampaignCreator), not on the person, so another brand that works with
 * the same creator never sees or changes it.
 */

export const STATUS_NOTE_MAX = 80;

/** A typed note made tidy: one line, no extra spaces, at most STATUS_NOTE_MAX characters. Anything that is not text is empty. */
export function cleanStatusNote(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, STATUS_NOTE_MAX).trim();
}

type Who = { userId: string; userName: string; scope: BrandScope };

export type StatusNoteResult = { ok: true; note: string | null } | { ok: false; error: string };

/** Saves (or, when empty, clears) the team's note on one campaign link inside the person's brand, and logs it. */
export async function saveStatusNote(campaignCreatorId: string, raw: unknown, who: Who): Promise<StatusNoteResult> {
  const link = await db.campaignCreator.findFirst({
    where: { AND: [{ id: campaignCreatorId }, who.scope.creators] },
    select: { id: true, influencerId: true, status: true, statusNote: true },
  });
  if (!link) return { ok: false, error: "That creator is not one you can change." };
  const note = cleanStatusNote(raw) || null;
  if (note === link.statusNote) return { ok: true, note };

  await db.$transaction(async (tx) => {
    // Only the note's own columns: the real status and its timers stay as they are.
    await tx.campaignCreator.update({
      where: { id: link.id },
      data: { statusNote: note, statusNoteAt: note ? new Date() : null, statusNoteBy: note ? who.userName : null },
      select: { id: true },
    });
    await logActivity(tx, {
      userId: who.userId,
      kind: "note",
      campaignCreatorId: link.id,
      influencerId: link.influencerId,
      body: note ? `Status note set to "${note}".` : `Status note cleared; the automatic status (${CREATOR_STATUS_LABELS[link.status]}) shows again.`,
    });
  });
  return { ok: true, note };
}
