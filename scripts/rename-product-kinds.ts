/**
 * Deploy day (Dec 2026): stores the product kinds under the Cotton Print Club website menu's names, so the
 * database says what the portal already shows (src/lib/product-kind.ts):
 *   "Picture Frame" -> "Photo Frame", "Quilt" -> "Reversible Quilt", "Lamp Shade" (and misspelt
 *   lampshade titles such as "Lampshad Small") -> "Lampshade".
 * Campaigns that offer only some kinds get the new names in their list too. Gift orders are not touched:
 * they point at the product, and the product keeps its id, SKU and everything else.
 *
 *   pnpm exec tsx --env-file=.env scripts/rename-product-kinds.ts            (shows what would change)
 *   pnpm exec tsx --env-file=.env scripts/rename-product-kinds.ts --apply    (changes it)
 *
 * Safe to run more than once: a second run finds nothing to change.
 */
import { PrismaClient } from "@prisma/client";
import { kindLabels, renamedKind } from "../src/lib/product-kind";

const apply = process.argv.includes("--apply");
const db = new PrismaClient();

async function main() {
  const titles = await db.product.groupBy({ by: ["brandId", "title"], _count: { _all: true }, orderBy: [{ brandId: "asc" }, { title: "asc" }] });
  const renames = titles.flatMap((row) => {
    const to = renamedKind(row.title);
    return to ? [{ brandId: row.brandId, from: row.title, to, count: row._count._all }] : [];
  });

  const campaigns = await db.campaign.findMany({ where: { NOT: { giftArticles: { isEmpty: true } } }, select: { id: true, name: true, giftArticles: true } });
  const campaignChanges = campaigns.flatMap((campaign) => {
    const next = kindLabels(campaign.giftArticles);
    const same = next.length === campaign.giftArticles.length && next.every((kind, index) => kind === campaign.giftArticles[index]);
    return same ? [] : [{ ...campaign, next }];
  });

  if (renames.length === 0 && campaignChanges.length === 0) {
    console.log("Nothing to rename: every product kind already has its new name.");
    return;
  }
  for (const rename of renames) console.log(`${apply ? "RENAMED" : "WOULD RENAME"}  ${rename.brandId}: "${rename.from}" -> "${rename.to}" (${rename.count} products)`);
  for (const change of campaignChanges) console.log(`${apply ? "UPDATED" : "WOULD UPDATE"}  campaign "${change.name}": ${change.giftArticles.join(", ")} -> ${change.next.join(", ")}`);

  if (!apply) {
    console.log("\nNothing was changed. Run again with --apply to rename them.");
    return;
  }
  await db.$transaction([
    ...renames.map((rename) => db.product.updateMany({ where: { brandId: rename.brandId, title: rename.from }, data: { title: rename.to } })),
    ...campaignChanges.map((change) => db.campaign.update({ where: { id: change.id }, data: { giftArticles: change.next } })),
  ]);
  console.log("\nDone.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
