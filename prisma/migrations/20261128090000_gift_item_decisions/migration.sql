-- Every gift is approved item by item by a person (28 Nov 2026). null = not decided (or approved before this change).
ALTER TABLE "GiftOrderLine" ADD COLUMN "approved" BOOLEAN;
ALTER TABLE "GiftOrderLine" ADD COLUMN "decidedById" TEXT;
ALTER TABLE "GiftOrderLine" ADD COLUMN "decidedAt" TIMESTAMP(3);
-- The email given with the gift (required on the creator's link from 28 Nov 2026), for delivery updates.
ALTER TABLE "GiftOrder" ADD COLUMN "contactEmail" TEXT;
