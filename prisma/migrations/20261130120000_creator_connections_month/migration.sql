-- Creator Connections (30 Nov 2026): one creator's month typed in by hand from Seller Central, and the day an Amazon tier and monthly sales were checked. Additive only.
-- AlterTable
ALTER TABLE "Influencer" ADD COLUMN     "amazonGmvAsOf" DATE;

-- CreateTable
CREATE TABLE "CreatorConnectionsMonth" (
    "id" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "campaignCreatorId" TEXT,
    "influencerId" TEXT,
    "amazonCreatorName" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "clicks" INTEGER,
    "orders" INTEGER,
    "salesUsd" DECIMAL(12,2),
    "commissionUsd" DECIMAL(12,2),
    "enteredById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CreatorConnectionsMonth_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CreatorConnectionsMonth_brandId_month_idx" ON "CreatorConnectionsMonth"("brandId", "month");

-- CreateIndex
CREATE INDEX "CreatorConnectionsMonth_influencerId_idx" ON "CreatorConnectionsMonth"("influencerId");

-- CreateIndex
CREATE INDEX "CreatorConnectionsMonth_campaignCreatorId_idx" ON "CreatorConnectionsMonth"("campaignCreatorId");

-- CreateIndex
CREATE UNIQUE INDEX "CreatorConnectionsMonth_brandId_month_amazonCreatorName_key" ON "CreatorConnectionsMonth"("brandId", "month", "amazonCreatorName");

-- AddForeignKey
ALTER TABLE "CreatorConnectionsMonth" ADD CONSTRAINT "CreatorConnectionsMonth_campaignCreatorId_fkey" FOREIGN KEY ("campaignCreatorId") REFERENCES "CampaignCreator"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorConnectionsMonth" ADD CONSTRAINT "CreatorConnectionsMonth_influencerId_fkey" FOREIGN KEY ("influencerId") REFERENCES "Influencer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorConnectionsMonth" ADD CONSTRAINT "CreatorConnectionsMonth_enteredById_fkey" FOREIGN KEY ("enteredById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

