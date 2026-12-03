-- Which campaign one campaign's Ad groups file came from (the file does not say; the person picks it).
-- Additive only: two nullable columns.
ALTER TABLE "ReportImport" ADD COLUMN "parentName" TEXT;
ALTER TABLE "ReportImport" ADD COLUMN "parentKey" TEXT;
