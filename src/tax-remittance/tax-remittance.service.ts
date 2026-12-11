import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { USER_ROLES } from '../auth/auth.constants';
import type { AuthenticatedUser } from '../auth/auth.types';
import { getAllowedOrigins } from '../common/security/cors-origins';
import { PrismaService } from '../database/prisma.service';
import type {
  ConfirmTaxRemittanceDto,
  CreatePayrollTaxRemittanceDto,
  CreateStandaloneTaxRemittanceDto,
  FailTaxRemittanceDto,
  ListTaxRemittancesQueryDto,
  RecordTaxCallbackDto,
  UpdateTaxConfigDto,
  UpsertInterswitchAlternateEmailDto,
  UpsertInterswitchRedirectUrlDto,
} from './dto/tax-remittance.dto';
import { InterswitchClient } from './interswitch/interswitch.client';

const ELIGIBLE_PAYROLL_STATUSES = new Set([
  'APPROVED',
  'EXECUTED',
  'RECONCILED',
]);

function maskBtin(btin: string): string {
  const trimmed = btin.trim();
  if (trimmed.length <= 4) return '****';
  return `${'*'.repeat(trimmed.length - 4)}${trimmed.slice(-4)}`;
}

function subCategoryToTaxCategory(
  subCategoryId: number,
): 'FEDERAL_GOVT' | 'LOCAL_GOVT' | 'STATE_TAX' {
  if (subCategoryId === 128) return 'FEDERAL_GOVT';
  if (subCategoryId === 110) return 'LOCAL_GOVT';
  return 'STATE_TAX';
}

@Injectable()
export class TaxRemittanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly interswitchClient: InterswitchClient,
  ) {}

  private requireOrgId(user: AuthenticatedUser): string {
    if (!user.organizationId) {
      throw new ForbiddenException(
        'An active organization context is required',
      );
    }
    return user.organizationId;
  }

  /**
   * Resolves and cross-validates billerId + paymentItemCode exclusively against
   * the Interswitch catalog so client payloads cannot forge billerCode, billerName,
   * paymentItemName, or taxCategory.
   */
  private async resolveCatalogBillerAndItem(
    billerId: string,
    paymentItemCode: string,
  ) {
    const [billers, paymentItems] = await Promise.all([
      this.interswitchClient.getTaxBillers(),
      this.interswitchClient.getPaymentItems(billerId),
    ]);

    const biller = billers.find((b) => b.billerId === billerId);
    if (!biller) {
      throw new BadRequestException(
        `Unknown tax billerId (${billerId}); select a valid biller from GET /tax-remittance/billers`,
      );
    }

    const item = paymentItems.find(
      (p) => p.paymentItemCode === paymentItemCode && p.isEnabled !== false,
    );
    if (!item) {
      throw new BadRequestException(
        `Unknown or disabled paymentItemCode (${paymentItemCode}) for biller ${biller.name}`,
      );
    }

    return {
      billerId: biller.billerId,
      billerCode: biller.billerCode,
      billerName: biller.name,
      paymentItemCode: item.paymentItemCode,
      paymentItemName: item.name,
      taxCategory: subCategoryToTaxCategory(biller.subCategoryId),
      minimumAmountAllowed: item.minimumAmountAllowed,
      maximumAmountAllowed: item.maximumAmountAllowed,
    };
  }

  /** Returns only Tax categories (category id 1: Federal Govt, State Tax, Local Govt Taxes). */
  async getTaxCategories() {
    const all = await this.interswitchClient.getBillerCategories();
    const taxCategories = all.filter(
      (cat) => cat.id === 1 || cat.name.toLowerCase() === 'tax',
    );
    return {
      mockMode: this.interswitchClient.isMockMode(),
      items: taxCategories,
    };
  }

  async getBillers(subCategoryId?: number) {
    const items = await this.interswitchClient.getTaxBillers(subCategoryId);
    return {
      mockMode: this.interswitchClient.isMockMode(),
      items,
    };
  }

  async getPaymentItems(billerId: string) {
    const items = await this.interswitchClient.getPaymentItems(billerId);
    return {
      mockMode: this.interswitchClient.isMockMode(),
      billerId,
      items,
    };
  }

  async getConfig(user: AuthenticatedUser) {
    const organizationId = this.requireOrgId(user);
    const [org, taxConfig] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { id: true, name: true, taxId: true },
      }),
      this.prisma.organizationTaxConfig.findUnique({
        where: { organizationId },
      }),
    ]);

    if (!org) {
      throw new NotFoundException('Organization not found');
    }

    return {
      mockMode: this.interswitchClient.isMockMode(),
      taxId: org.taxId ?? null,
      defaultBillerId: taxConfig?.defaultBillerId ?? null,
      defaultBillerCode: taxConfig?.defaultBillerCode ?? null,
      defaultBillerName: taxConfig?.defaultBillerName ?? null,
      defaultPaymentItemCode: taxConfig?.defaultPaymentItemCode ?? null,
      defaultPaymentItemName: taxConfig?.defaultPaymentItemName ?? null,
      stateCode: taxConfig?.stateCode ?? null,
    };
  }

  async updateConfig(user: AuthenticatedUser, dto: UpdateTaxConfigDto) {
    const organizationId = this.requireOrgId(user);

    const configData = {
      ...(dto.defaultBillerId !== undefined
        ? { defaultBillerId: dto.defaultBillerId }
        : {}),
      ...(dto.defaultBillerCode !== undefined
        ? { defaultBillerCode: dto.defaultBillerCode }
        : {}),
      ...(dto.defaultBillerName !== undefined
        ? { defaultBillerName: dto.defaultBillerName.trim() }
        : {}),
      ...(dto.defaultPaymentItemCode !== undefined
        ? { defaultPaymentItemCode: dto.defaultPaymentItemCode }
        : {}),
      ...(dto.defaultPaymentItemName !== undefined
        ? { defaultPaymentItemName: dto.defaultPaymentItemName.trim() }
        : {}),
      ...(dto.stateCode !== undefined ? { stateCode: dto.stateCode } : {}),
    };

    await this.prisma.$transaction(async (tx) => {
      if (dto.taxId !== undefined) {
        await tx.organization.update({
          where: { id: organizationId },
          data: { taxId: dto.taxId.trim() },
        });
      }

      await tx.organizationTaxConfig.upsert({
        where: { organizationId },
        create: {
          organizationId,
          ...configData,
        },
        update: configData,
      });

      await tx.auditEvent.create({
        data: {
          organizationId,
          actorUserId: user.id,
          action: 'tax_remittance.config_updated',
          targetType: 'organization_tax_config',
          targetId: organizationId,
          description: `Updated tax remittance configuration${dto.taxId ? ` (BTIN ${maskBtin(dto.taxId)})` : ''}`,
          changes: {
            defaultBillerCode: dto.defaultBillerCode ?? null,
            defaultPaymentItemCode: dto.defaultPaymentItemCode ?? null,
            stateCode: dto.stateCode ?? null,
          },
        },
      });
    });

    return this.getConfig(user);
  }

  /**
   * Creates a PAYE tax remittance linked to an approved/executed/reconciled PayrollRun.
   * - Amount is derived exclusively from PayrollRun.totalTax.
   * - Payee BTIN is taken exclusively from Organization.taxId.
   * - Biller code/name, payment item name, and taxCategory are resolved server-side.
   * - Partial unique index on (payrollRunId) enforces single active/paid remittance
   *   under concurrency (P2002 -> 409 Conflict).
   */
  async createFromPayroll(
    user: AuthenticatedUser,
    payrollRunId: string,
    dto: CreatePayrollTaxRemittanceDto,
  ) {
    const organizationId = this.requireOrgId(user);

    const [payrollRun, org, taxConfig] = await Promise.all([
      this.prisma.payrollRun.findFirst({
        where: { id: payrollRunId, organizationId },
      }),
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { id: true, taxId: true },
      }),
      this.prisma.organizationTaxConfig.findUnique({
        where: { organizationId },
      }),
    ]);

    if (!payrollRun) {
      throw new NotFoundException('Payroll run not found');
    }
    if (!ELIGIBLE_PAYROLL_STATUSES.has(payrollRun.status)) {
      throw new BadRequestException(
        `Payroll run must be APPROVED, EXECUTED, or RECONCILED before remitting PAYE (current status: ${payrollRun.status})`,
      );
    }
    if (!Number.isInteger(payrollRun.totalTax) || payrollRun.totalTax <= 0) {
      throw new BadRequestException(
        'Payroll run has no PAYE tax liability to remit',
      );
    }

    const customerId = (org?.taxId || '').trim();
    if (!customerId) {
      throw new BadRequestException(
        'Organization Business TIN (taxId) must be configured via PATCH /tax-remittance/config before initiating payroll PAYE remittance',
      );
    }

    const billerId = dto.billerId || taxConfig?.defaultBillerId;
    const paymentItemCode =
      dto.paymentItemCode || taxConfig?.defaultPaymentItemCode;

    if (!billerId || !paymentItemCode) {
      throw new BadRequestException(
        'Tax billerId and paymentItemCode are required. Configure defaults via PATCH /tax-remittance/config or pass them in the request body.',
      );
    }

    const resolved = await this.resolveCatalogBillerAndItem(
      billerId,
      paymentItemCode,
    );

    const checkoutUrl = this.interswitchClient.buildTaxCheckoutUrl({
      billerCode: resolved.billerCode,
      paymentItemCode: resolved.paymentItemCode,
      amountNaira: payrollRun.totalTax,
      customerId,
    });

    const reference = `tax_paye_${payrollRun.periodYear}${String(payrollRun.periodMonth).padStart(2, '0')}_${randomUUID().slice(0, 8)}`;

    let remittance;
    try {
      remittance = await this.prisma.$transaction(async (tx) => {
        const created = await tx.taxRemittance.create({
          data: {
            organizationId,
            payrollRunId: payrollRun.id,
            taxCategory: resolved.taxCategory,
            billerId: resolved.billerId,
            billerCode: resolved.billerCode,
            billerName: resolved.billerName,
            paymentItemCode: resolved.paymentItemCode,
            paymentItemName: resolved.paymentItemName,
            customerId,
            amountNaira: payrollRun.totalTax,
            currency: 'NGN',
            periodMonth: payrollRun.periodMonth,
            periodYear: payrollRun.periodYear,
            reference,
            checkoutUrl,
            status: 'PENDING_PAYMENT',
            initiatedByUserId: user.id,
          },
        });

        await tx.auditEvent.create({
          data: {
            organizationId,
            actorUserId: user.id,
            action: 'tax_remittance.initiated',
            targetType: 'tax_remittance',
            targetId: created.id,
            description: `Initiated PAYE tax remittance of NGN ${created.amountNaira} to ${created.billerName} (BTIN ${maskBtin(customerId)})`,
            changes: {
              payrollRunId: payrollRun.id,
              taxCategory: resolved.taxCategory,
              billerCode: resolved.billerCode,
              paymentItemCode: resolved.paymentItemCode,
              amountNaira: created.amountNaira,
              reference,
            },
          },
        });

        return created;
      });
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'P2002') {
        throw new ConflictException(
          'An active or paid PAYE remittance already exists for this payroll run',
        );
      }
      throw err;
    }

    return {
      mockMode: this.interswitchClient.isMockMode(),
      remittance,
      checkoutUrl,
    };
  }

  /** Creates a standalone Federal, State, or Local Government tax remittance. */
  async createStandalone(
    user: AuthenticatedUser,
    dto: CreateStandaloneTaxRemittanceDto,
  ) {
    const organizationId = this.requireOrgId(user);
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, taxId: true },
    });

    const customerId = (dto.customerId || org?.taxId || '').trim();
    if (!customerId) {
      throw new BadRequestException(
        'Organization Business TIN (taxId / customerId) is required before initiating tax remittance',
      );
    }

    const resolved = await this.resolveCatalogBillerAndItem(
      dto.billerId,
      dto.paymentItemCode,
    );

    if (
      resolved.minimumAmountAllowed > 0 &&
      dto.amountNaira < resolved.minimumAmountAllowed
    ) {
      throw new BadRequestException(
        `amountNaira must be at least ${resolved.minimumAmountAllowed}`,
      );
    }
    if (
      resolved.maximumAmountAllowed > 0 &&
      dto.amountNaira > resolved.maximumAmountAllowed
    ) {
      throw new BadRequestException(
        `amountNaira must not exceed ${resolved.maximumAmountAllowed}`,
      );
    }

    const checkoutUrl = this.interswitchClient.buildTaxCheckoutUrl({
      billerCode: resolved.billerCode,
      paymentItemCode: resolved.paymentItemCode,
      amountNaira: dto.amountNaira,
      customerId,
    });

    const reference = `tax_${resolved.taxCategory.toLowerCase()}_${randomUUID().slice(0, 10)}`;

    const remittance = await this.prisma.$transaction(async (tx) => {
      const created = await tx.taxRemittance.create({
        data: {
          organizationId,
          taxCategory: resolved.taxCategory,
          billerId: resolved.billerId,
          billerCode: resolved.billerCode,
          billerName: resolved.billerName,
          paymentItemCode: resolved.paymentItemCode,
          paymentItemName: resolved.paymentItemName,
          customerId,
          amountNaira: dto.amountNaira,
          currency: 'NGN',
          periodMonth: dto.periodMonth ?? null,
          periodYear: dto.periodYear ?? null,
          reference,
          checkoutUrl,
          status: 'PENDING_PAYMENT',
          initiatedByUserId: user.id,
        },
      });

      await tx.auditEvent.create({
        data: {
          organizationId,
          actorUserId: user.id,
          action: 'tax_remittance.initiated',
          targetType: 'tax_remittance',
          targetId: created.id,
          description: `Initiated ${resolved.taxCategory} remittance of NGN ${dto.amountNaira} to ${resolved.billerName} (BTIN ${maskBtin(customerId)})`,
          changes: {
            taxCategory: resolved.taxCategory,
            billerCode: resolved.billerCode,
            paymentItemCode: resolved.paymentItemCode,
            amountNaira: dto.amountNaira,
            reference,
          },
        },
      });

      return created;
    });

    return {
      mockMode: this.interswitchClient.isMockMode(),
      remittance,
      checkoutUrl,
    };
  }

  async listRemittances(
    user: AuthenticatedUser,
    query: ListTaxRemittancesQueryDto,
  ) {
    const organizationId = this.requireOrgId(user);
    const items = await this.prisma.taxRemittance.findMany({
      where: {
        organizationId,
        ...(query.status ? { status: query.status } : {}),
        ...(query.payrollRunId ? { payrollRunId: query.payrollRunId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.limit ?? 50,
    });
    return { items };
  }

  async getRemittance(user: AuthenticatedUser, id: string) {
    const organizationId = this.requireOrgId(user);
    const remittance = await this.prisma.taxRemittance.findFirst({
      where: { id, organizationId },
    });
    if (!remittance) {
      throw new NotFoundException('Tax remittance not found');
    }
    return remittance;
  }

  /**
   * TSEC-01: Atomically records redirect return parameters from Interswitch Corporate360.
   * Never marks PAID — transitions PENDING_PAYMENT -> CALLBACK_RECEIVED only.
   */
  async recordCallback(
    user: AuthenticatedUser,
    id: string,
    dto: RecordTaxCallbackDto,
  ) {
    const organizationId = this.requireOrgId(user);
    const existing = await this.prisma.taxRemittance.findFirst({
      where: { id, organizationId },
    });
    if (!existing) {
      throw new NotFoundException('Tax remittance not found');
    }
    if (existing.status === 'PAID') {
      return existing;
    }

    const callbackPayload = {
      ...(dto.rawParams ?? {}),
      ...(dto.status ? { callbackStatus: dto.status } : {}),
    };

    return this.prisma.$transaction(async (tx) => {
      const result = await tx.taxRemittance.updateMany({
        where: { id, organizationId, status: 'PENDING_PAYMENT' },
        data: {
          status: 'CALLBACK_RECEIVED',
          ...(dto.providerTransactionRef
            ? { providerTransactionRef: dto.providerTransactionRef }
            : {}),
          ...(dto.responseCode
            ? { providerResponseCode: dto.responseCode }
            : {}),
          ...(Object.keys(callbackPayload).length > 0
            ? { callbackPayloadJson: callbackPayload as any }
            : {}),
        },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Tax remittance is no longer in PENDING_PAYMENT state',
        );
      }

      const updated = await tx.taxRemittance.findFirstOrThrow({
        where: { id, organizationId },
      });

      await tx.auditEvent.create({
        data: {
          organizationId,
          actorUserId: user.id,
          action: 'tax_remittance.callback_received',
          targetType: 'tax_remittance',
          targetId: updated.id,
          description: `Recorded Interswitch redirect callback for remittance ${updated.reference} (awaiting verification/confirmation)`,
          changes: {
            providerTransactionRef: dto.providerTransactionRef ?? null,
            responseCode: dto.responseCode ?? null,
            callbackStatus: dto.status ?? null,
          },
        },
      });

      return updated;
    });
  }

  /**
   * TSEC-01 & Maker-Checker: Requires a second admin (confirmedByUserId !== initiatedByUserId)
   * or BUSINESS_OWNER to confirm PAID, validates createdAt <= paidAt <= now, and
   * updates status + AuditEvent atomically inside a single transaction.
   */
  async confirmRemittance(
    user: AuthenticatedUser,
    id: string,
    dto: ConfirmTaxRemittanceDto,
  ) {
    const organizationId = this.requireOrgId(user);
    const remittance = await this.prisma.taxRemittance.findFirst({
      where: { id, organizationId },
    });
    if (!remittance) {
      throw new NotFoundException('Tax remittance not found');
    }
    if (remittance.status === 'PAID') {
      return remittance;
    }

    if (
      remittance.initiatedByUserId === user.id &&
      user.role !== USER_ROLES.BUSINESS_OWNER
    ) {
      throw new ForbiddenException(
        'A different admin or the Business Owner must confirm this tax remittance',
      );
    }

    const now = new Date();
    const paidAt = dto.paidAt ? new Date(dto.paidAt) : now;
    if (paidAt.getTime() > now.getTime()) {
      throw new BadRequestException('paidAt cannot be in the future');
    }
    if (
      remittance.createdAt &&
      paidAt.getTime() < remittance.createdAt.getTime()
    ) {
      throw new BadRequestException(
        'paidAt cannot be earlier than when the remittance was initiated',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const result = await tx.taxRemittance.updateMany({
        where: {
          id,
          organizationId,
          status: { in: ['PENDING_PAYMENT', 'CALLBACK_RECEIVED'] },
        },
        data: {
          status: 'PAID',
          receiptNumber: dto.receiptNumber.trim(),
          ...(dto.providerTransactionRef
            ? { providerTransactionRef: dto.providerTransactionRef.trim() }
            : {}),
          ...(dto.receiptUrl ? { receiptUrl: dto.receiptUrl } : {}),
          confirmedByUserId: user.id,
          paidAt,
        },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Tax remittance cannot be confirmed in its current state',
        );
      }

      const updated = await tx.taxRemittance.findFirstOrThrow({
        where: { id, organizationId },
      });

      await tx.auditEvent.create({
        data: {
          organizationId,
          actorUserId: user.id,
          action: 'tax_remittance.confirmed',
          targetType: 'tax_remittance',
          targetId: updated.id,
          description: `Confirmed tax remittance ${updated.reference} as PAID (receipt ${updated.receiptNumber})`,
          changes: {
            receiptNumber: updated.receiptNumber,
            providerTransactionRef: updated.providerTransactionRef,
            paidAt: paidAt.toISOString(),
          },
        },
      });

      return updated;
    });
  }

  /**
   * Explicitly transitions PENDING_PAYMENT or CALLBACK_RECEIVED -> FAILED
   * when payment on IC360 did not succeed, unlocking a clean retry for the payroll run.
   */
  async markFailed(
    user: AuthenticatedUser,
    id: string,
    dto: FailTaxRemittanceDto,
  ) {
    const organizationId = this.requireOrgId(user);
    const existing = await this.prisma.taxRemittance.findFirst({
      where: { id, organizationId },
    });
    if (!existing) {
      throw new NotFoundException('Tax remittance not found');
    }

    return this.prisma.$transaction(async (tx) => {
      const result = await tx.taxRemittance.updateMany({
        where: {
          id,
          organizationId,
          status: { in: ['PENDING_PAYMENT', 'CALLBACK_RECEIVED'] },
        },
        data: {
          status: 'FAILED',
          ...(dto.providerResponseCode
            ? { providerResponseCode: dto.providerResponseCode }
            : {}),
        },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Only PENDING_PAYMENT or CALLBACK_RECEIVED remittances can be marked FAILED',
        );
      }

      const updated = await tx.taxRemittance.findFirstOrThrow({
        where: { id, organizationId },
      });

      await tx.auditEvent.create({
        data: {
          organizationId,
          actorUserId: user.id,
          action: 'tax_remittance.failed',
          targetType: 'tax_remittance',
          targetId: updated.id,
          description: `Marked tax remittance ${updated.reference} as FAILED: ${dto.reason.trim()}`,
          changes: {
            reason: dto.reason.trim(),
            providerResponseCode: dto.providerResponseCode ?? null,
          },
        },
      });

      return updated;
    });
  }

  /**
   * Cancels a remittance ONLY while in PENDING_PAYMENT (never after CALLBACK_RECEIVED
   * or PAID, where a payment may already have succeeded on IC360).
   */
  async cancelRemittance(user: AuthenticatedUser, id: string) {
    const organizationId = this.requireOrgId(user);
    const existing = await this.prisma.taxRemittance.findFirst({
      where: { id, organizationId },
    });
    if (!existing) {
      throw new NotFoundException('Tax remittance not found');
    }
    if (existing.status === 'CANCELLED') {
      return existing;
    }

    return this.prisma.$transaction(async (tx) => {
      const result = await tx.taxRemittance.updateMany({
        where: {
          id,
          organizationId,
          status: 'PENDING_PAYMENT',
        },
        data: { status: 'CANCELLED' },
      });
      if (result.count !== 1) {
        throw new ConflictException(
          'Only PENDING_PAYMENT remittances can be cancelled; resolve CALLBACK_RECEIVED via confirm or fail',
        );
      }

      const updated = await tx.taxRemittance.findFirstOrThrow({
        where: { id, organizationId },
      });

      await tx.auditEvent.create({
        data: {
          organizationId,
          actorUserId: user.id,
          action: 'tax_remittance.cancelled',
          targetType: 'tax_remittance',
          targetId: updated.id,
          description: `Cancelled unpaid tax remittance ${updated.reference}`,
        },
      });

      return updated;
    });
  }

  // --- Platform Admin (STACKHR_ADMIN) Interswitch IC360 client setup ---

  async adminGenerateClientId(actor: AuthenticatedUser) {
    const uniqueClientId = await this.interswitchClient.generateClientId();
    return {
      mockMode: this.interswitchClient.isMockMode(),
      uniqueClientId,
      generatedBy: actor.id,
    };
  }

  /** TSEC-02: Enforces origin allowlist on redirectUrl to prevent open-redirect hijacking. */
  async adminUpsertRedirectUrl(
    actor: AuthenticatedUser,
    dto: UpsertInterswitchRedirectUrlDto,
  ) {
    let parsed: URL;
    try {
      parsed = new URL(dto.redirectUrl);
    } catch {
      throw new BadRequestException('Invalid redirectUrl');
    }

    const allowedOrigins = new Set(getAllowedOrigins());
    if (process.env.STACKHR_APP_URL) {
      try {
        allowedOrigins.add(new URL(process.env.STACKHR_APP_URL).origin);
      } catch {
        // Ignore invalid env URL
      }
    }

    if (!allowedOrigins.has(parsed.origin)) {
      throw new BadRequestException(
        `redirectUrl origin (${parsed.origin}) is not in StackHR's allowed origins`,
      );
    }

    const clientId = (
      dto.uniqueClientId || this.interswitchClient.uniqueClientId
    ).trim();
    if (!clientId) {
      throw new BadRequestException(
        'uniqueClientId is required (pass in body or set INTERSWITCH_UNIQUE_CLIENT_ID)',
      );
    }

    const record = await this.interswitchClient.upsertRedirectUrl(
      clientId,
      dto.redirectUrl,
    );
    return {
      mockMode: this.interswitchClient.isMockMode(),
      updatedBy: actor.id,
      client: record,
    };
  }

  async adminUpsertAlternateEmail(
    actor: AuthenticatedUser,
    dto: UpsertInterswitchAlternateEmailDto,
  ) {
    const record = await this.interswitchClient.upsertAlternateEmail(
      dto.alternateEmail,
      dto.uniqueClientId,
    );
    return {
      mockMode: this.interswitchClient.isMockMode(),
      updatedBy: actor.id,
      client: record,
    };
  }

  async adminGetClientRecord(uniqueClientId?: string) {
    const record = await this.interswitchClient.getClientRecord(uniqueClientId);
    return {
      mockMode: this.interswitchClient.isMockMode(),
      client: record,
    };
  }
}
