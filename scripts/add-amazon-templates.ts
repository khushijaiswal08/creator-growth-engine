/**
 * Deploy day (7 Dec 2026): adds the default Amazon Creator Connections templates the live portal does not have yet
 * ("Amazon: product selection link", "Amazon: collab and affiliate", and "Amazon: first message" if it is missing).
 * Only missing templates are added, matched by name; a template that exists is never changed, even if archived or
 * edited. Nothing is deleted.
 *
 *   pnpm exec tsx --env-file=.env scripts/add-amazon-templates.ts            (shows what would be added)
 *   pnpm exec tsx --env-file=.env scripts/add-amazon-templates.ts --apply    (adds them)
 *
 * Safe to run more than once: a second run finds nothing to add.
 */
import type { PrismaClient as Client } from "@prisma/client";

// Checked before Prisma is loaded: Prisma reads the project's .env by itself, which must not stand in for --env-file.
if (!process.env.DATABASE_URL?.trim()) {
  console.error("DATABASE_URL is not set, so nothing was read or changed. Run it with --env-file.");
  process.exit(1);
}
const apply = process.argv.includes("--apply");

async function main() {
  const db: Client = new (await import("@prisma/client")).PrismaClient();
  try {
    const { addMissingAmazonTemplates } = await import("../src/lib/amazon-templates");
    const names = await addMissingAmazonTemplates(db, apply);
    if (names.length === 0) console.log("Every Amazon template is already there. Nothing to add.");
    else console.log(`${apply ? "Added" : "Would add (dry run; add --apply to save)"}: ${names.join(", ")}.`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
