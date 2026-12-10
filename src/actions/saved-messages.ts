"use server";

import type { TemplatePurpose } from "@prisma/client";
import type { Channel } from "@/lib/channels";
import { db, isUniqueViolation } from "@/lib/db";
import { checkSaved, SAVED_PER_PERSON, type SavedMessageView } from "@/lib/saved-messages";
import { savedMessagesOf } from "@/lib/saved-messages-db";
import { requireUser } from "@/lib/session";
import { PURPOSE_LABELS } from "@/lib/template";

/**
 * A person's own saved messages (10 Dec 2026). Every read and write is limited to the signed-in person: nobody can
 * see, change or delete someone else's. Nothing here sends anything.
 */

const CHANNELS: Channel[] = ["dm", "email", "amazon"];

export type SavedMessagesResult = { ok: true; saved: SavedMessageView[]; savedId: string | null } | { ok: false; error: string };

/** Saves a new message, or replaces the text of one of the person's own (when id is given). */
export async function saveMessage(input: { id: string | null; name: string; purpose: string; channel: string; body: string; basedOnId: string | null }): Promise<SavedMessagesResult> {
  const user = await requireUser();
  const checked = checkSaved(input);
  if (!checked.ok) return checked;
  if (!(input.purpose in PURPOSE_LABELS)) return { ok: false, error: "Unknown kind of message." };
  if (!CHANNELS.includes(input.channel as Channel)) return { ok: false, error: "Unknown channel." };
  const purpose = input.purpose as TemplatePurpose;
  // Only a template that exists is remembered; it decides how a sent message counts in the reports.
  const basedOn = input.basedOnId ? await db.template.findUnique({ where: { id: input.basedOnId }, select: { id: true } }) : null;

  let savedId: string;
  try {
    if (input.id) {
      const { count } = await db.savedMessage.updateMany({
        where: { id: input.id, userId: user.id },
        data: { name: checked.name, purpose, channel: input.channel, body: checked.body, basedOnId: basedOn?.id ?? null },
      });
      if (count === 0) return { ok: false, error: "That saved message is no longer there." };
      savedId = input.id;
    } else {
      if ((await db.savedMessage.count({ where: { userId: user.id } })) >= SAVED_PER_PERSON) {
        return { ok: false, error: `You have ${SAVED_PER_PERSON} saved messages. Delete one you no longer use first.` };
      }
      const created = await db.savedMessage.create({
        data: { userId: user.id, name: checked.name, purpose, channel: input.channel, body: checked.body, basedOnId: basedOn?.id ?? null },
        select: { id: true },
      });
      savedId = created.id;
    }
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, error: `You already have a saved message called "${checked.name}". Pick another name, or update that one.` };
    throw error;
  }
  return { ok: true, saved: await savedMessagesOf(user.id), savedId };
}

/** Deletes one of the person's own saved messages. Messages already sent with it keep their log. */
export async function deleteSavedMessage(id: string): Promise<SavedMessagesResult> {
  const user = await requireUser();
  await db.savedMessage.deleteMany({ where: { id, userId: user.id } });
  return { ok: true, saved: await savedMessagesOf(user.id), savedId: null };
}
