-- AlterTable: incruitin_webhook_event retry & crash-recovery columns
ALTER TABLE "incruitin_webhook_event"
  ADD COLUMN IF NOT EXISTS "claimedAt" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "nextAttemptAt" TIMESTAMPTZ(3);

CREATE INDEX IF NOT EXISTS "incruitin_webhook_event_status_nextAttemptAt_idx"
  ON "incruitin_webhook_event"("status", "nextAttemptAt");

CREATE INDEX IF NOT EXISTS "incruitin_webhook_event_status_claimedAt_idx"
  ON "incruitin_webhook_event"("status", "claimedAt");

-- AlterIndex: upgrade employee (organizationId, employeeNumber) index to unique
DROP INDEX IF EXISTS "employee_organizationId_employeeNumber_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "employee_organizationId_employeeNumber_key"
  ON "employee"("organizationId", "employeeNumber");

-- CreateTable: scheduler_lease (pooler-safe distributed lease for background schedulers)
CREATE TABLE IF NOT EXISTS "scheduler_lease" (
  "name" TEXT NOT NULL,
  "holder" TEXT NOT NULL,
  "lockedUntil" TIMESTAMPTZ(3) NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "scheduler_lease_pkey" PRIMARY KEY ("name")
);

-- CreateTable: incruitin_feed_cursor (persisted partner event feed cursor)
CREATE TABLE IF NOT EXISTS "incruitin_feed_cursor" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "cursor" TEXT,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "incruitin_feed_cursor_pkey" PRIMARY KEY ("id")
);

