import type { Channel } from "@/lib/channels";
import { db } from "@/lib/db";
import type { SavedMessageView } from "@/lib/saved-messages";

const CHANNELS: Channel[] = ["dm", "email", "amazon"];

/**
 * A person's saved messages, newest first (the Message window picks the first one that fits). Server only, and never
 * a Server Action: callers pass the signed-in person's own id.
 */
export async function savedMessagesOf(userId: string): Promise<SavedMessageView[]> {
  const rows = await db.savedMessage.findMany({
    where: { userId },
    orderBy: { updatedAt: "desc" },
    select: { id: true, name: true, purpose: true, channel: true, body: true, basedOnId: true },
  });
  return rows.map((row) => ({ ...row, channel: CHANNELS.includes(row.channel as Channel) ? (row.channel as Channel) : "dm" }));
}
