-- Content links (23 Nov 2026): "Content received" status, link-opened time, the creator's Dropbox
-- file request, optional usage rights, and suggested posts. Additive only: no data is changed or removed.
ALTER TYPE "CreatorStatus" ADD VALUE 'content_received' BEFORE 'content_posted';

ALTER TABLE "CampaignCreator" ADD COLUMN "uploadOpenedAt" TIMESTAMP(3),
ADD COLUMN "dropboxRequestId" TEXT,
ADD COLUMN "dropboxRequestUrl" TEXT,
ADD COLUMN "dropboxFolder" TEXT,
ADD COLUMN "dropboxCheckedAt" TIMESTAMP(3),
ADD COLUMN "postsCheckedAt" TIMESTAMP(3);

ALTER TABLE "ContentAsset" ALTER COLUMN "usageRights" DROP NOT NULL;

CREATE TABLE "PostCandidate" (
    "id" TEXT NOT NULL,
    "campaignCreatorId" TEXT NOT NULL,
    "socialProfileId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "caption" TEXT,
    "kind" TEXT,
    "postedAt" TIMESTAMP(3) NOT NULL,
    "likes" INTEGER,
    "comments" INTEGER,
    "views" INTEGER,
    "matchedOn" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'suggested',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PostCandidate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PostCandidate_campaignCreatorId_externalId_key" ON "PostCandidate"("campaignCreatorId", "externalId");
CREATE INDEX "PostCandidate_status_idx" ON "PostCandidate"("status");

ALTER TABLE "PostCandidate" ADD CONSTRAINT "PostCandidate_campaignCreatorId_fkey" FOREIGN KEY ("campaignCreatorId") REFERENCES "CampaignCreator"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PostCandidate" ADD CONSTRAINT "PostCandidate_socialProfileId_fkey" FOREIGN KEY ("socialProfileId") REFERENCES "SocialProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PostCandidate" ADD CONSTRAINT "PostCandidate_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
