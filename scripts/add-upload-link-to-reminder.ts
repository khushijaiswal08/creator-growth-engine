/**
 * 8 Dec 2026: the stored "Content reminder" templates never carried {upload_link}, so reminders went out without the
 * creator's private link to send their files. This adds the two lines
 *
 *   When your photos and videos are ready, you can send us the originals here:
 *   {upload_link}
 *
 * to every unarchived reminder template (purpose "reminder", the shared one and any campaign version) that does not
 * have {upload_link} yet. They go before the last paragraph, or at the end when there is only one. Nothing else in the
 * text changes, nothing is deleted, and a template that already has the link is left alone.
 *
 *   pnpm exec tsx --env-file=.env scripts/add-upload-link-to-reminder.ts            (shows the new texts)
 *   pnpm exec tsx --env-file=.env scripts/add-upload-link-to-reminder.ts --apply    (saves them)
 *
 * Safe to run more than once: a second run finds nothing to change.
 */
import type { PrismaClient as Client } from "@prisma/client";

// Checked before Prisma is loaded: Prisma reads the project's .env by itself, which must not stand in for --env-file.
if (!process.env.DATABASE_URL?.trim()) {
  console.error("DATABASE_URL is not set, so nothing was read or changed. Run it with --env-file.");
  process.exit(1);
}
const apply = process.argv.includes("--apply");

export const UPLOAD_LINES = "When your photos and videos are ready, you can send us the originals here:\n{upload_link}";

/** The reminder text with the upload lines added before its last paragraph (or at the end). Unchanged if it already has the link. */
export function withUploadLink(body: string): string {
  if (body.includes("{upload_link}")) return body;
  const text = body.replace(/\r\n/g, "\n").trimEnd();
  const cut = text.lastIndexOf("\n\n");
  if (cut === -1) return `${text}\n\n${UPLOAD_LINES}`;
  return `${text.slice(0, cut)}\n\n${UPLOAD_LINES}${text.slice(cut)}`;
}

async function main() {
  const db: Client = new (await import("@prisma/client")).PrismaClient();
  try {
    const reminders = await db.template.findMany({ where: { purpose: "reminder", archived: false }, select: { id: true, name: true, body: true, campaignId: true } });
    const changes = reminders.filter((t) => !t.body.includes("{upload_link}"));
    if (changes.length === 0) {
      console.log("Every reminder template already has {upload_link}. Nothing to change.");
      return;
    }
    for (const t of changes) {
      const body = withUploadLink(t.body);
      console.log(`\n== "${t.name}"${t.campaignId ? " (campaign version)" : ""}\n${body}`);
      if (apply) await db.template.update({ where: { id: t.id }, data: { body } });
    }
    console.log(`\n${apply ? "Saved" : "Would save (dry run; add --apply to save)"}: ${changes.length} template${changes.length === 1 ? "" : "s"}.`);
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.includes("add-upload-link-to-reminder")) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
