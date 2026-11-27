-- More photos per product (27 Nov 2026): Amazon's other listing images, for the creator's full-screen view.
ALTER TABLE "Product" ADD COLUMN "imageUrls" TEXT[] DEFAULT ARRAY[]::TEXT[];
