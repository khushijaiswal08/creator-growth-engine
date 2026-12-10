-- 10 Dec 2026 (Yahika). Additive only.
-- How many products a creator may pick on their selection link, and the creator's own product list for that link.
ALTER TABLE "CampaignCreator" ADD COLUMN "selectionLimit" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "CampaignCreator" ADD COLUMN "selectionProductIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
-- Facebook post links on the creator's upload page.
ALTER TYPE "Platform" ADD VALUE IF NOT EXISTS 'facebook';
