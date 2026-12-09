/**
 * Deploy day (Dec 2026): reads every Ridhi website menu collection at once, so the creator's selection link
 * shows the website's categories straight away instead of filling in over the day (the ten-minute job keeps
 * them fresh after that: src/lib/website-collections.ts). Reads only the public website and stores SKU prints.
 *
 *   pnpm exec tsx --env-file=.env scripts/read-website-collections.ts
 *
 * Safe to run more than once.
 */
import { db } from "../src/lib/db";
import { refreshWebsiteCollections } from "../src/lib/website-collections";
import { MENU_HANDLES } from "../src/lib/website-menu";

async function main() {
  // A gentle pace: one collection after another, with a short pause between them, so the store never sees a burst.
  const result = await refreshWebsiteCollections(new Date(), 10 * 60 * 1000, { all: true, collectionMs: 20_000, pauseMs: 800 });
  console.log(`Read ${result.read} of ${MENU_HANDLES.length} collections, ${result.failed} failed.`);
  const rows = await db.websiteCollection.findMany({ orderBy: { handle: "asc" }, select: { handle: true, products: true, skus: true, error: true } });
  for (const row of rows) console.log(`${row.handle}: ${row.products} products, ${row.skus.length} SKUs${row.error ? ` (last try: ${row.error})` : ""}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
