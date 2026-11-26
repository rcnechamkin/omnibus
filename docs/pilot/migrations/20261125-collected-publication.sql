-- REVIEW ONLY. Additive SQLite DDL for the collected publication journal (Avrana).
-- Apply once to the verified Avrana SQLite schema after explicit approval, after a backup.
-- The image's startup `prisma db push` creates the same table from prisma/schema.prisma when the
-- new image starts. Never roll back by starting an older image with automatic schema push: it drops
-- this journal (and CollectedAcquisition). Roll back by turning OMNIBUS_COLLECTED_PUBLICATION off.
-- CreateTable
CREATE TABLE "CollectedPublication" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "acquisitionId" TEXT,
    "adoptedFrom" TEXT,
    "editionKey" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PLANNED',
    "waitReason" TEXT,
    "resumeState" TEXT,
    "holdReason" TEXT,
    "adoption" TEXT,
    "planHash" TEXT,
    "sourcePath" TEXT,
    "sourceSha256" TEXT,
    "sizeBytes" REAL,
    "destinationPath" TEXT,
    "destinationSha256" TEXT,
    "seriesRelativePath" TEXT,
    "komgaSeriesPath" TEXT,
    "komgaBookPath" TEXT,
    "quietReceiptId" TEXT,
    "komgaSeriesId" TEXT,
    "komgaBookId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "copyAttempts" INTEGER NOT NULL DEFAULT 0,
    "indexAttempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "plannedAt" DATETIME,
    "ledgeredAt" DATETIME,
    "copiedAt" DATETIME,
    "indexRequestedAt" DATETIME,
    "indexedAt" DATETIME,
    "metadataAppliedAt" DATETIME,
    "publishedAt" DATETIME,
    "approvedBy" TEXT,
    "approvedAt" DATETIME,
    "approvalNote" TEXT,
    "approvedSha256" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "CollectedPublication_acquisitionId_key" ON "CollectedPublication"("acquisitionId");

-- CreateIndex
CREATE INDEX "CollectedPublication_state_idx" ON "CollectedPublication"("state");

-- CreateIndex
CREATE INDEX "CollectedPublication_itemId_revision_idx" ON "CollectedPublication"("itemId", "revision");
