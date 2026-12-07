-- Amazon Creator Connections (7 Dec 2026): a creator can be added by their Amazon storefront handle alone, and a campaign
-- can be marked as a Creator Connections campaign so Send message goes to Amazon. Additive only.

-- AlterTable
ALTER TABLE "Influencer" ADD COLUMN     "amazonHandle" TEXT;

-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "creatorConnections" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "Influencer_amazonHandle_idx" ON "Influencer"("amazonHandle");

-- Campaigns already named for Creator Connections are marked as such.
UPDATE "Campaign" SET "creatorConnections" = true WHERE "name" ILIKE '%creator connections%';
