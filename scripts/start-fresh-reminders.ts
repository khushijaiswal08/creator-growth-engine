/**
 * 9 Dec 2026: "start fresh" for Home and the bell. Khushi asked for the old reminders (e.g. "490 replies") to go,
 * so the team starts fresh, without changing anyone's status and without deleting any data.
 *
 * This sets BrandSettings.remindersFrom to now for Ridhi and Cotton Print Club only (not MWC). From then on Home,
 * the bell and the sidebar leave out reminders that fell due before that time; anything that falls due later, or a
 * reply that comes in later, shows as normal (src/lib/due.ts). It changes nothing else: no status, no creator, no
 * message, no next step.
 *
 *   pnpm exec tsx --env-file=.env scripts/start-fresh-reminders.ts            (shows what would disappear, per brand and list)
 *   pnpm exec tsx --env-file=.env scripts/start-fresh-reminders.ts --apply    (saves the time)
 *
 * Safe to run more than once: a brand that already has a time keeps it. Add --again to move it to now.
 * To undo for a brand, set remindersFrom back to empty (null) in BrandSettings.
 */
import type { PrismaClient as Client } from "@prisma/client";

// Checked before Prisma is loaded: Prisma reads the project's .env by itself, which must not stand in for --env-file.
if (!process.env.DATABASE_URL?.trim()) {
  console.error("DATABASE_URL is not set, so nothing was read or changed. Run it with --env-file.");
  process.exit(1);
}
const apply = process.argv.includes("--apply");
const again = process.argv.includes("--again");

/** Only these two brands start fresh; MWC keeps every reminder. */
export const START_FRESH_BRANDS = ["ridhi", "cotton-print-club"];

async function main() {
  const db: Client = new (await import("@prisma/client")).PrismaClient();
  const { withinBrand, allowed } = await import("../src/lib/brand-scope");
  const { QUEUES, dueWhere } = await import("../src/lib/due");
  const everyBrand = allowed({ id: "script", brandId: null, viewBrand: null });
  const now = new Date();
  try {
    for (const brandId of START_FRESH_BRANDS) {
      const scope = withinBrand(everyBrand, brandId);
      if (!scope) continue;
      const current = await db.brandSettings.findUnique({ where: { brandId }, select: { remindersFrom: true } });
      const existing = current?.remindersFrom ?? null;
      if (existing && !again) {
        console.log(`\n== ${brandId}: already starts fresh from ${existing.toISOString()}. Left as it is (add --again to move it to now).`);
        continue;
      }
      const before = existing ? { [brandId]: existing } : {};
      console.log(`\n== ${brandId}: reminders that would disappear from Home and the bell`);
      let total = 0;
      for (const queue of QUEUES) {
        const [shown, after] = await Promise.all([
          db.campaignCreator.count({ where: dueWhere(scope, queue.statuses, now, before) }),
          db.campaignCreator.count({ where: dueWhere(scope, queue.statuses, now, { [brandId]: now }) }),
        ]);
        total += shown - after;
        console.log(`   ${queue.short.padEnd(16)} ${String(shown - after).padStart(5)} of ${shown}`);
      }
      console.log(`   ${"All".padEnd(16)} ${String(total).padStart(5)}`);
      if (apply) {
        await db.brandSettings.upsert({ where: { brandId }, update: { remindersFrom: now }, create: { brandId, remindersFrom: now } });
        console.log(`   Saved: starts fresh from ${now.toISOString()}.`);
      }
    }
    console.log(`\n${apply ? "Done." : "Dry run: nothing was changed. Add --apply to save."} Statuses and creator data are never changed by this.`);
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.includes("start-fresh-reminders")) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
