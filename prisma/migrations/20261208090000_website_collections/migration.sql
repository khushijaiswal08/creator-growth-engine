-- CreateTable
CREATE TABLE "WebsiteCollection" (
    "handle" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "skus" TEXT[],
    "products" INTEGER NOT NULL DEFAULT 0,
    "fetchedAt" TIMESTAMP(3) NOT NULL,
    "error" TEXT,

    CONSTRAINT "WebsiteCollection_pkey" PRIMARY KEY ("handle")
);

-- CreateIndex
CREATE INDEX "WebsiteCollection_brandId_idx" ON "WebsiteCollection"("brandId");
