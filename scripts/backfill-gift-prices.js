/**
 * Saves a price on the gift item rows made before prices were saved at approval (30 Nov 2026).
 *
 * From 30 Nov 2026 each approved gift item keeps the Amazon price it had that day
 * (GiftOrderLine.unitPriceUsd), so a later price change never changes a gift already given. Older rows
 * have no saved price and are valued at the product's current price, marked "today's price" on screen.
 * This fills those older rows with the product's current price, once, so they stop moving.
 *
 *   node --env-file=.env scripts/backfill-gift-prices.js           (dry run: only prints counts)
 *   node --env-file=.env scripts/backfill-gift-prices.js --apply   (writes the prices)
 *
 * Run it once after the deploy that adds the column. It only fills empty prices; it never changes a
 * price already saved, never touches gifts still waiting for approval (their prices are saved when a
 * person approves them), cancelled gifts or items a person did not approve. Old single-product gifts with
 * no item rows at all are only counted: they have nothing to fill and keep using the current price.
 */
async function main() {
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient();
  const apply = process.argv.includes("--apply");
  try {
    const lines = await db.giftOrderLine.findMany({
      where: { unitPriceUsd: null, OR: [{ approved: true }, { approved: null }], giftOrder: { status: { notIn: ["needs_approval", "cancelled"] } } },
      select: { id: true, productId: true, product: { select: { price: true } }, giftOrder: { select: { campaignCreator: { select: { campaign: { select: { brandId: true } } } } } } },
    });
    const priced = lines.filter((line) => line.product.price !== null);
    const unpriced = lines.length - priced.length;
    const noRows = await db.giftOrder.count({ where: { status: { notIn: ["needs_approval", "cancelled"] }, lines: { none: {} } } });
    const alreadySaved = await db.giftOrderLine.count({ where: { unitPriceUsd: { not: null } } });

    // Counts per brand, so each brand can be checked on its own.
    const perBrand = new Map();
    for (const line of priced) {
      const brand = line.giftOrder.campaignCreator.campaign.brandId;
      perBrand.set(brand, (perBrand.get(brand) ?? 0) + 1);
    }

    console.log(apply ? "Backfill gift prices: APPLY" : "Backfill gift prices: dry run (nothing is written; add --apply to write)");
    console.log(`Item rows with a price already saved: ${alreadySaved}`);
    console.log(`Item rows with no saved price that would get the product's current price: ${priced.length}`);
    for (const [brand, count] of perBrand) console.log(`  brand ${brand}: ${count}`);
    console.log(`Item rows left empty because the product has no price on file: ${unpriced}`);
    console.log(`Old single-product gifts with no item rows (nothing to fill; valued at the current price): ${noRows}`);

    if (!apply || priced.length === 0) return;
    // One update per product: every row of that product gets the same current price, and only rows still empty.
    const byProduct = new Map();
    for (const line of priced) {
      const entry = byProduct.get(line.productId) ?? { price: line.product.price, ids: [] };
      entry.ids.push(line.id);
      byProduct.set(line.productId, entry);
    }
    let written = 0;
    for (const { price, ids } of byProduct.values()) {
      const result = await db.giftOrderLine.updateMany({ where: { id: { in: ids }, unitPriceUsd: null }, data: { unitPriceUsd: price } });
      written += result.count;
    }
    console.log(`Prices saved on ${written} item rows.`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
