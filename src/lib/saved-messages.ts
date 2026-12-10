import type { TemplatePurpose } from "@prisma/client";
import type { Channel } from "@/lib/channels";
import { TEMPLATE_VARS } from "@/lib/template";

/**
 * Saved messages (10 Dec 2026, Kavya's request): someone rewrites a message in their own words in the Message window
 * and saves it; the next time they write that kind of message (first message, follow-up ...) their version is picked
 * for them, and the standard template is still in the list. Each person's saved messages are their own.
 */

/** The id a saved message has in the Message window's template list, so it never clashes with a template id. */
export const SAVED_PREFIX = "saved:";

export const SAVED_NAME_MAX = 80;
export const SAVED_BODY_MAX = 5000;
/** Per person: enough for one or two versions of every kind of message. */
export const SAVED_PER_PERSON = 40;

export type SavedMessageView = { id: string; name: string; purpose: TemplatePurpose; channel: Channel; body: string; basedOnId: string | null };

type Fill = Partial<Record<(typeof TEMPLATE_VARS)[number], string>>;

// {platform} is left out on purpose: "your Instagram" in someone's own words should stay as they wrote it.
const REVERSIBLE = ["selection_link", "upload_link", "amazon_link", "store_link", "campaign_products", "product", "brand", "sender", "handle", "name"] as const;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Turns a message written for one creator back into a template: the creator's links, name, handle, the brand, the
 * sender and the gifted product become {placeholders} again, so the saved message fills in correctly for the next
 * creator. Longest values first, so a link that contains the brand is replaced whole. Words are matched whole
 * (a creator called "Ann" leaves "Annual" alone), and values under three characters are left as typed.
 */
export function toPlaceholders(text: string, fill: Fill): string {
  const pairs = REVERSIBLE.flatMap((key) => {
    const value = (fill[key] ?? "").trim();
    return value.length >= 3 ? [{ key, value }] : [];
  }).sort((a, b) => b.value.length - a.value.length);
  let out = text;
  for (const { key, value } of pairs) {
    // Whole words only when the value starts and ends with a word character; links and phrases match as they are.
    const start = /^\w/.test(value) ? "(?<![\\w])" : "";
    const end = /\w$/.test(value) ? "(?![\\w])" : "";
    out = out.replace(new RegExp(`${start}${escape(value)}${end}`, "g"), `{${key}}`);
  }
  return out;
}

/** Checks a saved message before it is stored. */
export function checkSaved(input: { name: string; body: string }): { ok: true; name: string; body: string } | { ok: false; error: string } {
  const name = input.name.trim().replace(/\s+/g, " ");
  const body = input.body.replace(/\r\n/g, "\n").trim();
  if (!name) return { ok: false, error: "Give the message a name." };
  if (name.length > SAVED_NAME_MAX) return { ok: false, error: `Keep the name under ${SAVED_NAME_MAX} characters.` };
  if (!body) return { ok: false, error: "The message is empty." };
  if (body.length > SAVED_BODY_MAX) return { ok: false, error: `Keep the message under ${SAVED_BODY_MAX} characters.` };
  return { ok: true, name, body };
}

/** The saved message to pick by itself for this kind of message on this channel: the newest one saved there. */
export function savedFor<T extends { purpose: string; channel: string }>(saved: T[], purpose: string, channel: Channel): T | undefined {
  return saved.find((message) => message.purpose === purpose && message.channel === channel);
}
