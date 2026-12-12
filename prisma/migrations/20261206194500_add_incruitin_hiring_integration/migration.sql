-- AlterTable: Employee hire tracking columns for Incruitin handoff
ALTER TABLE "employee"
  ADD COLUMN IF NOT EXISTS "hireSource" TEXT,
  ADD COLUMN IF NOT EXISTS "incruitinHireId" TEXT,
  ADD COLUMN IF NOT EXISTS "incruitinCandidateId" TEXT,
  ADD COLUMN IF NOT EXISTS "incruitinJobTitle" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "employee_incruitinHireId_key"
  ON "employee"("incruitinHireId");

-- CreateTable: incruitin_account
CREATE TABLE IF NOT EXISTS "incruitin_account" (
  "id" TEXT NOT NULL DEFAULT (public.uuidv7())::text,
  "organizationId" TEXT NOT NULL,
  "incruitinAccountId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "companyVerified" BOOLEAN NOT NULL DEFAULT false,
  "careersPageUrl" TEXT,
  "workEmailDomain" TEXT,
  "lastOrgSyncedAt" TIMESTAMPTZ(3),
  "lastEventId" TEXT,
  "enabledByUserId" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "incruitin_account_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "incruitin_account_organizationId_key"
  ON "incruitin_account"("organizationId");
CREATE UNIQUE INDEX IF NOT EXISTS "incruitin_account_incruitinAccountId_key"
  ON "incruitin_account"("incruitinAccountId");
CREATE INDEX IF NOT EXISTS "incruitin_account_status_idx"
  ON "incruitin_account"("status");

ALTER TABLE "incruitin_account"
  ADD CONSTRAINT "incruitin_account_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: incruitin_user_link
CREATE TABLE IF NOT EXISTS "incruitin_user_link" (
  "id" TEXT NOT NULL DEFAULT (public.uuidv7())::text,
  "organizationId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "incruitinUserId" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'admin',
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "incruitin_user_link_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "incruitin_user_link_organizationId_userId_key"
  ON "incruitin_user_link"("organizationId", "userId");
CREATE INDEX IF NOT EXISTS "incruitin_user_link_organizationId_status_idx"
  ON "incruitin_user_link"("organizationId", "status");

ALTER TABLE "incruitin_user_link"
  ADD CONSTRAINT "incruitin_user_link_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "incruitin_user_link"
  ADD CONSTRAINT "incruitin_user_link_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "user"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: incruitin_webhook_event
CREATE TABLE IF NOT EXISTS "incruitin_webhook_event" (
  "id" TEXT NOT NULL DEFAULT (public.uuidv7())::text,
  "eventId" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "incruitinAccountId" TEXT NOT NULL,
  "organizationId" TEXT,
  "subjectType" TEXT,
  "subjectId" TEXT,
  "sequence" INTEGER,
  "occurredAt" TIMESTAMPTZ(3) NOT NULL,
  "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMPTZ(3),
  "status" TEXT NOT NULL DEFAULT 'RECEIVED',
  "errorMessage" TEXT,
  "payload" JSONB NOT NULL,
  CONSTRAINT "incruitin_webhook_event_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "incruitin_webhook_event_eventId_key"
  ON "incruitin_webhook_event"("eventId");
CREATE INDEX IF NOT EXISTS "incruitin_webhook_event_organizationId_occurredAt_idx"
  ON "incruitin_webhook_event"("organizationId", "occurredAt");
CREATE INDEX IF NOT EXISTS "incruitin_webhook_event_organizationId_subjectType_subjectId_sequence_idx"
  ON "incruitin_webhook_event"("organizationId", "subjectType", "subjectId", "sequence");

