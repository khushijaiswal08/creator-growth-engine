-- Automatic Amazon orders (7 Dec 2026): at most 3 tries a gift when Amazon cannot be reached, then a person decides. Additive only.

-- AlterTable
ALTER TABLE "GiftOrder" ADD COLUMN     "mcfAutoTries" INTEGER NOT NULL DEFAULT 0;
