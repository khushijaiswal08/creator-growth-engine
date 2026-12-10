-- The team's own short status per creator per campaign (Creators list, Status column). Additive: three empty columns.
ALTER TABLE "CampaignCreator" ADD COLUMN "statusNote" TEXT;
ALTER TABLE "CampaignCreator" ADD COLUMN "statusNoteAt" TIMESTAMP(3);
ALTER TABLE "CampaignCreator" ADD COLUMN "statusNoteBy" TEXT;
