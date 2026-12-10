-- Saved messages (10 Dec 2026): a person's own wording of a message, saved from the Message window. Additive only.

-- CreateTable
CREATE TABLE "SavedMessage" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "purpose" "TemplatePurpose" NOT NULL,
    "channel" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "basedOnId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SavedMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SavedMessage_userId_name_key" ON "SavedMessage"("userId", "name");

-- CreateIndex
CREATE INDEX "SavedMessage_basedOnId_idx" ON "SavedMessage"("basedOnId");

-- AddForeignKey
ALTER TABLE "SavedMessage" ADD CONSTRAINT "SavedMessage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedMessage" ADD CONSTRAINT "SavedMessage_basedOnId_fkey" FOREIGN KEY ("basedOnId") REFERENCES "Template"("id") ON DELETE SET NULL ON UPDATE CASCADE;
