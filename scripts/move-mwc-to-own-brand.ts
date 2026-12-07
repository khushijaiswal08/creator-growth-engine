/**
 * Deploy day (Dec 2026): My Whimsical Corner becomes a brand of its own (src/lib/brands.ts). Until now its
 * products and Creator Connections figures were stored under Cotton Print Club, because its Amazon listings
 * sit on CPC's seller account. This moves them to "my-whimsical-corner". What moves, and how, is written in
 * src/lib/mwc-move.ts (kept there so the tests run the same code on a test database). In short:
 *
 *   (a) products whose Amazon name says "Whimsical Corner": CPC -> MWC (Ridhi is never touched);
 *   (b) Creator Connections rows of MWC's campaigns, decided exactly as an upload decides it; months follow
 *       their days; decided names are copied; Business Report rows of MWC products move;
 *   (c) 7 Dec 2026: a creator stays linked under MWC only when they are in one of MWC's campaigns;
 *   (d) 7 Dec 2026: each CPC upload holding moved rows gets an MWC copy, and the moved rows point at it.
 *
 * Nothing is deleted. With --apply every change is made in one transaction (all or nothing).
 *
 *   pnpm exec tsx --env-file=.env scripts/move-mwc-to-own-brand.ts            (shows what would change)
 *   pnpm exec tsx --env-file=.env scripts/move-mwc-to-own-brand.ts --apply    (changes it)
 *
 * Safe to run more than once: a second run finds nothing to move.
 */
import type { PrismaClient as Client } from "@prisma/client";

const CPC = "cotton-print-club";
const MWC = "my-whimsical-corner";

// Checked before Prisma is loaded: Prisma reads the project's .env by itself, which must not stand in for --env-file.
if (!process.env.DATABASE_URL?.trim()) {
  console.error("DATABASE_URL is not set, so nothing was read or changed. Run it with --env-file.");
  process.exit(1);
}
const apply = process.argv.includes("--apply");
let db: Client;

async function counts(label: string) {
  const brands = ["ridhi", CPC, MWC];
  const rows = await Promise.all(
    brands.map(async (brandId) => {
      const [products, live, offered, days, content, months, names, sales, uploads] = await Promise.all([
        db.product.count({ where: { brandId } }),
        db.product.count({ where: { brandId, archived: false } }),
        db.product.count({ where: { brandId, archived: false, giftable: true } }),
        db.creatorConnectionsDay.count({ where: { brandId } }),
        db.creatorConnectionsContent.count({ where: { brandId } }),
        db.creatorConnectionsMonth.count({ where: { brandId } }),
        db.creatorConnectionsName.count({ where: { brandId } }),
        db.productMonthlySales.count({ where: { brandId } }),
        db.reportImport.count({ where: { brandId, kind: { in: ["connections", "connections_content"] } } }),
      ]);
      return { brandId, products, live, offered, ccDays: days, ccContent: content, ccMonths: months, ccNames: names, ccUploads: uploads, businessRows: sales };
    }),
  );
  console.log(`\n${label}`);
  console.table(rows);
}

async function main() {
  db = new (await import("@prisma/client")).PrismaClient();
  const { moveMwcToOwnBrand } = await import("../src/lib/mwc-move");
  await counts("Before:");
  await moveMwcToOwnBrand(db, { apply, log: (line) => console.log(line) });
  if (!apply) {
    console.log("\nNothing was changed. Run again with --apply to move them.");
    return;
  }
  await counts("After:");
  console.log("\nDone.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db?.$disconnect());
