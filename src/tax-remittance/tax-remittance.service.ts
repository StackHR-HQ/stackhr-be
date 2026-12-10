import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { getAllowedOrigins } from '../common/security/cors-origins';
import { PrismaService } from '../database/prisma.service';
import type {
  ConfirmTaxRemittanceDto,
  CreatePayrollTaxRemittanceDto,
  CreateStandaloneTaxRemittanceDto,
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

const ACTIVE_OR_PAID_STATUSES = new Set([
  'PENDING_PAYMENT',
  'CALLBACK_RECEIVED',
  'PAID',
]);

function maskBtin(btin: string): string {
  const trimmed = btin.trim();
  if (trimmed.length <= 4) return '****';
  return `${'*'.repeat(trimmed.length - 4)}${trimmed.slice(-4)}`;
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

    if (dto.taxId !== undefined) {
      await this.prisma.organization.update({
        where: { id: organizationId },
        data: { taxId: dto.taxId.trim() },
      });
    }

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

    await this.prisma.organizationTaxConfig.upsert({
      where: { organizationId },
      create: {
        organizationId,
        ...configData,
      },
      update: configData,
    });

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'tax_remittance.config_updated',
      'organization_tax_config',
      organizationId,
      `Updated tax remittance configuration${dto.taxId ? ` (BTIN ${maskBtin(dto.taxId)})` : ''}`,
      {
        defaultBillerCode: dto.defaultBillerCode,
        defaultPaymentItemCode: dto.defaultPaymentItemCode,
        stateCode: dto.stateCode,
      },
    );

    return this.getConfig(user);
  }

  /**
   * Creates a PAYE tax remittance linked to an approved/executed/reconciled PayrollRun.
   * TSEC-03: amountNaira is derived exclusively from PayrollRun.totalTax on the server.
   */
  async createFromPayroll(
    user: AuthenticatedUser,
    payrollRunId: string,
    dto: CreatePayrollTaxRemittanceDto,
  ) {
    const organizationId = this.requireOrgId(user);

    const [payrollRun, org, taxConfig, existingRemittances] = await Promise.all(
      [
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
        this.prisma.taxRemittance.findMany({
          where: { organizationId, payrollRunId },
          select: { id: true, status: true },
        }),
      ],
    );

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

    const activeDuplicate = existingRemittances.find((r) =>
      ACTIVE_OR_PAID_STATUSES.has(r.status),
    );
    if (activeDuplicate) {
      throw new ConflictException(
        `An active or paid PAYE remittance (${activeDuplicate.id}) already exists for this payroll run`,
      );
    }

    const customerId = (dto.customerId || org?.taxId || '').trim();
    if (!customerId) {
      throw new BadRequestException(
        'Organization Business TIN (taxId / customerId) is required before initiating tax remittance',
      );
    }

    const billerId = dto.billerId || taxConfig?.defaultBillerId;
    const billerCode = dto.billerCode || taxConfig?.defaultBillerCode;
    const billerName =
      dto.billerName?.trim() || taxConfig?.defaultBillerName || billerCode;
    const paymentItemCode =
      dto.paymentItemCode || taxConfig?.defaultPaymentItemCode;
    const paymentItemName =
      dto.paymentItemName?.trim() ||
      taxConfig?.defaultPaymentItemName ||
      'PAYE (Pay As You Earn)';

    if (!billerId || !billerCode || !paymentItemCode) {
      throw new BadRequestException(
        'Tax biller (billerId, billerCode) and paymentItemCode are required. Configure defaults via PATCH /tax-remittance/config or pass them in the request body.',
      );
    }

    const checkoutUrl = this.interswitchClient.buildTaxCheckoutUrl({
      billerCode,
      paymentItemCode,
      amountNaira: payrollRun.totalTax,
      customerId,
    });

    const reference = `tax_paye_${payrollRun.periodYear}${String(payrollRun.periodMonth).padStart(2, '0')}_${randomUUID().slice(0, 8)}`;

    const remittance = await this.prisma.taxRemittance.create({
      data: {
        organizationId,
        payrollRunId: payrollRun.id,
        taxCategory: 'STATE_TAX',
        billerId,
        billerCode,
        billerName: billerName || billerCode,
        paymentItemCode,
        paymentItemName,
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

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'tax_remittance.initiated',
      'tax_remittance',
      remittance.id,
      `Initiated PAYE tax remittance of NGN ${remittance.amountNaira} to ${remittance.billerName} (BTIN ${maskBtin(customerId)})`,
      {
        payrollRunId: payrollRun.id,
        billerCode,
        paymentItemCode,
        amountNaira: remittance.amountNaira,
        reference,
      },
    );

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

    const checkoutUrl = this.interswitchClient.buildTaxCheckoutUrl({
      billerCode: dto.billerCode,
      paymentItemCode: dto.paymentItemCode,
      amountNaira: dto.amountNaira,
      customerId,
    });

    const reference = `tax_${dto.taxCategory.toLowerCase()}_${randomUUID().slice(0, 10)}`;

    const remittance = await this.prisma.taxRemittance.create({
      data: {
        organizationId,
        taxCategory: dto.taxCategory,
        billerId: dto.billerId,
        billerCode: dto.billerCode,
        billerName: dto.billerName.trim(),
        paymentItemCode: dto.paymentItemCode,
        paymentItemName: dto.paymentItemName.trim(),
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

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'tax_remittance.initiated',
      'tax_remittance',
      remittance.id,
      `Initiated ${dto.taxCategory} remittance of NGN ${dto.amountNaira} to ${dto.billerName} (BTIN ${maskBtin(customerId)})`,
      {
        taxCategory: dto.taxCategory,
        billerCode: dto.billerCode,
        paymentItemCode: dto.paymentItemCode,
        amountNaira: dto.amountNaira,
        reference,
      },
    );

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
   * TSEC-01: Records browser redirect return parameters from Interswitch Corporate360.
   * Deliberately NEVER marks a remittance as PAID from unverified client parameters —
   * transitions PENDING_PAYMENT -> CALLBACK_RECEIVED awaiting server-side TSQ or
   * explicit admin receipt confirmation.
   */
  async recordCallback(
    user: AuthenticatedUser,
    id: string,
    dto: RecordTaxCallbackDto,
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
    if (remittance.status === 'CANCELLED') {
      throw new ConflictException(
        'Cannot record callback on a cancelled tax remittance',
      );
    }

    const updated = await this.prisma.taxRemittance.update({
      where: { id: remittance.id },
      data: {
        status: 'CALLBACK_RECEIVED',
        ...(dto.providerTransactionRef
          ? { providerTransactionRef: dto.providerTransactionRef }
          : {}),
        ...(dto.responseCode ? { providerResponseCode: dto.responseCode } : {}),
        ...(dto.rawParams ? { callbackPayloadJson: dto.rawParams as any } : {}),
      },
    });

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'tax_remittance.callback_received',
      'tax_remittance',
      updated.id,
      `Recorded Interswitch redirect callback for remittance ${updated.reference} (awaiting verification/confirmation)`,
      {
        providerTransactionRef: dto.providerTransactionRef ?? null,
        responseCode: dto.responseCode ?? null,
      },
    );

    return updated;
  }

  /**
   * TSEC-01 & ADR-004: Explicit admin confirmation/attestation with mandatory receiptNumber
   * to mark a tax remittance as PAID until Interswitch server-side TSQ/webhook is enabled.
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
    if (remittance.status === 'CANCELLED') {
      throw new ConflictException('Cannot confirm a cancelled tax remittance');
    }
    if (remittance.status === 'PAID') {
      return remittance;
    }

    const paidAt = dto.paidAt ? new Date(dto.paidAt) : new Date();
    const updated = await this.prisma.taxRemittance.update({
      where: { id: remittance.id },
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

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'tax_remittance.confirmed',
      'tax_remittance',
      updated.id,
      `Confirmed tax remittance ${updated.reference} as PAID (receipt ${updated.receiptNumber})`,
      {
        receiptNumber: updated.receiptNumber,
        providerTransactionRef: updated.providerTransactionRef,
        paidAt: paidAt.toISOString(),
      },
    );

    return updated;
  }

  async cancelRemittance(user: AuthenticatedUser, id: string) {
    const organizationId = this.requireOrgId(user);
    const remittance = await this.prisma.taxRemittance.findFirst({
      where: { id, organizationId },
    });
    if (!remittance) {
      throw new NotFoundException('Tax remittance not found');
    }
    if (remittance.status === 'PAID') {
      throw new ConflictException('Cannot cancel a paid tax remittance');
    }
    if (remittance.status === 'CANCELLED') {
      return remittance;
    }

    const updated = await this.prisma.taxRemittance.update({
      where: { id: remittance.id },
      data: { status: 'CANCELLED' },
    });

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'tax_remittance.cancelled',
      'tax_remittance',
      updated.id,
      `Cancelled unpaid tax remittance ${updated.reference}`,
    );

    return updated;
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

  private async recordAuditEvent(
    organizationId: string,
    actorUserId: string,
    action: string,
    targetType: string,
    targetId: string,
    description: string,
    changes?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.prisma.auditEvent?.create) return;
    await this.prisma.auditEvent
      .create({
        data: {
          organizationId,
          actorUserId,
          action,
          targetType,
          targetId,
          description,
          ...(changes ? { changes: changes as any } : {}),
        },
      })
      .catch(() => undefined);
  }
}
