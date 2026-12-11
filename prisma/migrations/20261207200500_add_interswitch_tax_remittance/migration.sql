-- CreateTable
CREATE TABLE "organization_tax_config" (
    "id" TEXT NOT NULL DEFAULT (uuidv7())::text,
    "organizationId" TEXT NOT NULL,
    "defaultBillerId" TEXT,
    "defaultBillerCode" TEXT,
    "defaultBillerName" TEXT,
    "defaultPaymentItemCode" TEXT,
    "defaultPaymentItemName" TEXT,
    "stateCode" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "organization_tax_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tax_remittance" (
    "id" TEXT NOT NULL DEFAULT (uuidv7())::text,
    "organizationId" TEXT NOT NULL,
    "payrollRunId" TEXT,
    "taxCategory" TEXT NOT NULL DEFAULT 'STATE_TAX',
    "billerId" TEXT NOT NULL,
    "billerCode" TEXT NOT NULL,
    "billerName" TEXT NOT NULL,
    "paymentItemCode" TEXT NOT NULL,
    "paymentItemName" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "amountNaira" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "periodMonth" INTEGER,
    "periodYear" INTEGER,
    "reference" TEXT NOT NULL,
    "checkoutUrl" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
    "providerTransactionRef" TEXT,
    "providerResponseCode" TEXT,
    "callbackPayloadJson" JSONB,
    "receiptNumber" TEXT,
    "receiptUrl" TEXT,
    "initiatedByUserId" TEXT NOT NULL,
    "confirmedByUserId" TEXT,
    "paidAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tax_remittance_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organization_tax_config_organizationId_key" ON "organization_tax_config"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "tax_remittance_reference_key" ON "tax_remittance"("reference");

-- CreateIndex
CREATE INDEX "tax_remittance_organizationId_status_idx" ON "tax_remittance"("organizationId", "status");

-- CreateIndex
CREATE INDEX "tax_remittance_organizationId_payrollRunId_idx" ON "tax_remittance"("organizationId", "payrollRunId");

-- CreateIndex (Partial unique index preventing concurrent duplicate active/paid PAYE remittances per payroll run)
CREATE UNIQUE INDEX "tax_remittance_active_payroll_run_key" ON "tax_remittance"("payrollRunId") WHERE "payrollRunId" IS NOT NULL AND "status" IN ('PENDING_PAYMENT', 'CALLBACK_RECEIVED', 'PAID');

-- CreateIndex
CREATE INDEX "tax_remittance_organizationId_createdAt_idx" ON "tax_remittance"("organizationId", "createdAt");

-- AddForeignKey
ALTER TABLE "organization_tax_config" ADD CONSTRAINT "organization_tax_config_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tax_remittance" ADD CONSTRAINT "tax_remittance_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tax_remittance" ADD CONSTRAINT "tax_remittance_payrollRunId_fkey" FOREIGN KEY ("payrollRunId") REFERENCES "payroll_run"("id") ON DELETE SET NULL ON UPDATE CASCADE;

