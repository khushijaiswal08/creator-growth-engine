-- Report speed (30 Nov 2026): indexes for counting posts, gifts and messages by date. Additive only.
CREATE INDEX "Post_campaignCreatorId_postedAt_idx" ON "Post"("campaignCreatorId", "postedAt");
CREATE INDEX "Post_createdAt_idx" ON "Post"("createdAt");
CREATE INDEX "GiftOrder_deliveredAt_idx" ON "GiftOrder"("deliveredAt");
CREATE INDEX "GiftOrder_shippedAt_idx" ON "GiftOrder"("shippedAt");
CREATE INDEX "GiftOrder_createdAt_idx" ON "GiftOrder"("createdAt");
CREATE INDEX "Message_direction_sentAt_idx" ON "Message"("direction", "sentAt");
-- The price of one unit in US dollars when the gift was made; null for older lines.
ALTER TABLE "GiftOrderLine" ADD COLUMN "unitPriceUsd" DECIMAL(10,2);
