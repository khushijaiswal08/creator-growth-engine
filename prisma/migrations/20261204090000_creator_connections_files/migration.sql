-- Creator Connections files (4 Dec 2026): day rows from the performance download, content links from the content download,
-- a person's decision per Amazon creator name, which uploads have each content link, where a month came from (typed or file)
-- and the typed figures a file month stands in for. Additive only.
-- AlterTable
ALTER TABLE "CreatorConnectionsMonth" ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'typed',
ADD COLUMN     "typedBefore" JSONB;

-- CreateTable
CREATE TABLE "CreatorConnectionsDay" (
    "id" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "campaignName" TEXT NOT NULL,
    "amazonCreatorName" TEXT NOT NULL,
    "creatorKey" TEXT NOT NULL,
    "asin" TEXT NOT NULL,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "orders" INTEGER NOT NULL DEFAULT 0,
    "salesUsd" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "commissionUsd" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "commissionRate" DECIMAL(6,2),
    "importId" TEXT NOT NULL,

    CONSTRAINT "CreatorConnectionsDay_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreatorConnectionsContent" (
    "id" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "campaignName" TEXT NOT NULL,
    "amazonCreatorName" TEXT NOT NULL,
    "creatorKey" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "importId" TEXT NOT NULL,

    CONSTRAINT "CreatorConnectionsContent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreatorConnectionsContentImport" (
    "contentId" TEXT NOT NULL,
    "importId" TEXT NOT NULL,

    CONSTRAINT "CreatorConnectionsContentImport_pkey" PRIMARY KEY ("contentId","importId")
);

-- CreateTable
CREATE TABLE "CreatorConnectionsName" (
    "id" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "creatorKey" TEXT NOT NULL,
    "amazonCreatorName" TEXT NOT NULL,
    "influencerId" TEXT,
    "notCreator" BOOLEAN NOT NULL DEFAULT false,
    "decidedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CreatorConnectionsName_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CreatorConnectionsDay_brandId_creatorKey_idx" ON "CreatorConnectionsDay"("brandId", "creatorKey");

-- CreateIndex
CREATE INDEX "CreatorConnectionsDay_importId_idx" ON "CreatorConnectionsDay"("importId");

-- CreateIndex
CREATE UNIQUE INDEX "CreatorConnectionsDay_brandId_day_campaignName_creatorKey_a_key" ON "CreatorConnectionsDay"("brandId", "day", "campaignName", "creatorKey", "asin");

-- CreateIndex
CREATE INDEX "CreatorConnectionsContent_brandId_creatorKey_idx" ON "CreatorConnectionsContent"("brandId", "creatorKey");

-- CreateIndex
CREATE INDEX "CreatorConnectionsContent_importId_idx" ON "CreatorConnectionsContent"("importId");

-- CreateIndex
CREATE UNIQUE INDEX "CreatorConnectionsContent_brandId_campaignName_creatorKey_u_key" ON "CreatorConnectionsContent"("brandId", "campaignName", "creatorKey", "url");

-- CreateIndex
CREATE INDEX "CreatorConnectionsContentImport_importId_idx" ON "CreatorConnectionsContentImport"("importId");

-- CreateIndex
CREATE INDEX "CreatorConnectionsName_influencerId_idx" ON "CreatorConnectionsName"("influencerId");

-- CreateIndex
CREATE UNIQUE INDEX "CreatorConnectionsName_brandId_creatorKey_key" ON "CreatorConnectionsName"("brandId", "creatorKey");

-- AddForeignKey
ALTER TABLE "CreatorConnectionsDay" ADD CONSTRAINT "CreatorConnectionsDay_importId_fkey" FOREIGN KEY ("importId") REFERENCES "ReportImport"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorConnectionsContent" ADD CONSTRAINT "CreatorConnectionsContent_importId_fkey" FOREIGN KEY ("importId") REFERENCES "ReportImport"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorConnectionsContentImport" ADD CONSTRAINT "CreatorConnectionsContentImport_contentId_fkey" FOREIGN KEY ("contentId") REFERENCES "CreatorConnectionsContent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorConnectionsContentImport" ADD CONSTRAINT "CreatorConnectionsContentImport_importId_fkey" FOREIGN KEY ("importId") REFERENCES "ReportImport"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorConnectionsName" ADD CONSTRAINT "CreatorConnectionsName_influencerId_fkey" FOREIGN KEY ("influencerId") REFERENCES "Influencer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorConnectionsName" ADD CONSTRAINT "CreatorConnectionsName_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

