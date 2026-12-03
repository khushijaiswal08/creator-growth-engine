-- Amazon Attribution: campaign-level, ad group and product downloads; links saved by name only;
-- names marked "not a creator". Additive only: two columns relaxed to allow NULL, new columns and tables.

-- A link saved by its Attribution name only has no tag link (url) and no tag (maas).
-- maas stays unique when set (Postgres lets several rows hold NULL under a unique index).
ALTER TABLE "AttributionLink" ALTER COLUMN "url" DROP NOT NULL;
ALTER TABLE "AttributionLink" ALTER COLUMN "maas" DROP NOT NULL;

-- Which level an Attribution file was, and how many rows had no data.
ALTER TABLE "ReportImport" ADD COLUMN "level" TEXT;
ALTER TABLE "ReportImport" ADD COLUMN "noDataRows" INTEGER;

-- CreateTable
CREATE TABLE "AttributionNameStat" (
    "id" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "detailPageViews" INTEGER NOT NULL DEFAULT 0,
    "addToCarts" INTEGER NOT NULL DEFAULT 0,
    "purchases" INTEGER NOT NULL DEFAULT 0,
    "unitsSold" INTEGER NOT NULL DEFAULT 0,
    "productSales" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "brandReferralBonus" DECIMAL(12,2),
    "importId" TEXT NOT NULL,

    CONSTRAINT "AttributionNameStat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttributionNotCreator" (
    "id" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "markedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "AttributionNotCreator_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttributionProductStat" (
    "id" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "asin" TEXT NOT NULL,
    "title" TEXT,
    "detailPageViews" INTEGER NOT NULL DEFAULT 0,
    "addToCarts" INTEGER NOT NULL DEFAULT 0,
    "purchases" INTEGER NOT NULL DEFAULT 0,
    "productSales" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "importId" TEXT NOT NULL,

    CONSTRAINT "AttributionProductStat_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AttributionNameStat_brandId_nameKey_idx" ON "AttributionNameStat"("brandId", "nameKey");

-- CreateIndex
CREATE INDEX "AttributionNameStat_importId_idx" ON "AttributionNameStat"("importId");

-- CreateIndex
CREATE UNIQUE INDEX "AttributionNotCreator_brandId_nameKey_key" ON "AttributionNotCreator"("brandId", "nameKey");

-- CreateIndex
CREATE UNIQUE INDEX "AttributionProductStat_brandId_nameKey_periodStart_periodEn_key" ON "AttributionProductStat"("brandId", "nameKey", "periodStart", "periodEnd", "asin");

-- CreateIndex
CREATE INDEX "AttributionProductStat_brandId_periodStart_idx" ON "AttributionProductStat"("brandId", "periodStart");

-- AddForeignKey
ALTER TABLE "AttributionNameStat" ADD CONSTRAINT "AttributionNameStat_importId_fkey" FOREIGN KEY ("importId") REFERENCES "ReportImport"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttributionNotCreator" ADD CONSTRAINT "AttributionNotCreator_markedById_fkey" FOREIGN KEY ("markedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttributionProductStat" ADD CONSTRAINT "AttributionProductStat_importId_fkey" FOREIGN KEY ("importId") REFERENCES "ReportImport"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
