-- REVIEW ONLY. Apply once to the verified Avrana SQLite schema after explicit approval.
-- Never use the old image automatic schema push as rollback: it drops this receipt table.
-- CreateTable
CREATE TABLE "CollectedAcquisition" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "targetJson" TEXT NOT NULL,
    "candidatesJson" TEXT NOT NULL DEFAULT '[]',
    "selectionJson" TEXT,
    "encryptedUrl" TEXT,
    "releaseKey" TEXT,
    "state" TEXT NOT NULL DEFAULT 'REVIEW',
    "submitName" TEXT NOT NULL,
    "clientId" TEXT,
    "category" TEXT,
    "jobId" TEXT,
    "stagedPath" TEXT,
    "receiptJson" TEXT,
    "approvedBy" TEXT,
    "approvedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "CollectedAcquisition_releaseKey_key" ON "CollectedAcquisition"("releaseKey");

-- CreateIndex
CREATE UNIQUE INDEX "CollectedAcquisition_submitName_key" ON "CollectedAcquisition"("submitName");

-- CreateIndex
CREATE INDEX "CollectedAcquisition_userId_state_idx" ON "CollectedAcquisition"("userId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "CollectedAcquisition_userId_idempotencyKey_key" ON "CollectedAcquisition"("userId", "idempotencyKey");

