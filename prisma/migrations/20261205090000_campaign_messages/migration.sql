-- Campaign messages (5 Dec 2026): a campaign may have its own versions of the message templates and its own extras,
-- a list of featured products, and each brand an Amazon store link. Additive only; existing templates stay general.

-- AlterTable
ALTER TABLE "Template" ADD COLUMN     "campaignId" TEXT,
ADD COLUMN     "replacesId" TEXT;

-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "featuredProductIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "BrandSettings" ADD COLUMN     "amazonStoreUrl" TEXT;

-- A campaign may reuse a general name, so the global unique name goes. General names stay unique through the
-- partial index below (Prisma cannot describe it, so it lives only here); campaign names are unique per campaign.
-- DropIndex
DROP INDEX "Template_name_key";

-- CreateIndex
CREATE UNIQUE INDEX "Template_general_name_key" ON "Template"("name") WHERE "campaignId" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "Template_campaignId_name_key" ON "Template"("campaignId", "name");

-- CreateIndex
CREATE INDEX "Template_replacesId_idx" ON "Template"("replacesId");

-- AddForeignKey
ALTER TABLE "Template" ADD CONSTRAINT "Template_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Template" ADD CONSTRAINT "Template_replacesId_fkey" FOREIGN KEY ("replacesId") REFERENCES "Template"("id") ON DELETE SET NULL ON UPDATE CASCADE;
