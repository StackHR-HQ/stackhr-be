import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import type { PrismaService } from '../database/prisma.service';
import type { InterswitchClient } from './interswitch/interswitch.client';
import { TaxRemittanceService } from './tax-remittance.service';

describe('TaxRemittanceService', () => {
  const hrUser: AuthenticatedUser = {
    id: 'usr-hr-1',
    name: 'Bisi Adewale',
    email: 'bisi@acmefoods.com',
    userType: 'BUSINESS',
    role: 'HR_ADMIN',
    organizationId: 'org-1',
  };

  const secondHrUser: AuthenticatedUser = {
    id: 'usr-hr-2',
    name: 'Tunde Bello',
    email: 'tunde@acmefoods.com',
    userType: 'BUSINESS',
    role: 'HR_ADMIN',
    organizationId: 'org-1',
  };

  const ownerUser: AuthenticatedUser = {
    id: 'usr-hr-1',
    name: 'Bisi Owner',
    email: 'owner@acmefoods.com',
    userType: 'BUSINESS',
    role: 'BUSINESS_OWNER',
    organizationId: 'org-1',
  };

  const stackhrAdmin: AuthenticatedUser = {
    id: 'usr-admin-1',
    name: 'Platform Ops',
    email: 'ops@stackhr.app',
    userType: 'STACKHR_ADMIN',
    role: 'STACKHR_ADMIN',
    organizationId: null,
  };

  function setup() {
    const prisma: Record<string, any> = {
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'org-1',
          name: 'Acme Foods Ltd',
          taxId: '5676888999',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      organizationTaxConfig: {
        findUnique: jest.fn().mockResolvedValue({
          organizationId: 'org-1',
          defaultBillerId: '34018',
          defaultBillerCode: '34018BERS',
          defaultBillerName: 'Benue State Internal Revenue Service (BIRS)',
          defaultPaymentItemCode: '0534018802',
          defaultPaymentItemName: 'PAYE (Pay As You Earn)',
          stateCode: 'BE',
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      payrollRun: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'run-1',
          organizationId: 'org-1',
          status: 'APPROVED',
          totalTax: 236506,
          periodMonth: 12,
          periodYear: 2026,
        }),
      },
      taxRemittance: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findFirstOrThrow: jest.fn().mockResolvedValue({
          id: 'rem-1',
          organizationId: 'org-1',
          reference: 'tax_paye_202612_abc12345',
          status: 'CALLBACK_RECEIVED',
          receiptNumber: 'BIRS-REC-2026-001',
          providerTransactionRef: 'ISW-TXN-999',
          confirmedByUserId: 'usr-hr-2',
        }),
        create: jest
          .fn()
          .mockImplementation(({ data }: { data: Record<string, unknown> }) =>
            Promise.resolve({ id: 'rem-1', ...data }),
          ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditEvent: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn(prisma),
      ),
    };

    const interswitchClient = {
      isMockMode: jest.fn().mockReturnValue(true),
      uniqueClientId: 'MOCK_STACKHR_IC360_CLIENT_001',
      getBillerCategories: jest.fn().mockResolvedValue([
        { id: 15, name: 'Airtime', subCategories: [] },
        { id: 1, name: 'Tax', subCategories: [{ id: 129, name: 'State Tax' }] },
      ]),
      getTaxBillers: jest.fn().mockResolvedValue([
        {
          billerId: '34018',
          billerCode: '34018BERS',
          name: 'Benue State Internal Revenue Service (BIRS)',
          shortName: 'BIRS',
          categoryId: 1,
          subCategoryId: 129,
        },
        {
          billerId: '35001',
          billerCode: '35001FIRS',
          name: 'Federal Inland Revenue Service (FIRS / NRS)',
          shortName: 'FIRS',
          categoryId: 1,
          subCategoryId: 128,
        },
      ]),
      getPaymentItems: jest.fn().mockImplementation((billerId: string) => {
        if (billerId === '34018') {
          return Promise.resolve([
            {
              id: 1018,
              name: 'PAYE (Pay As You Earn)',
              paymentItemCode: '0534018802',
              isEnabled: true,
              minimumAmountAllowed: 100,
              maximumAmountAllowed: 500_000_000,
              billerId: 34018,
            },
          ]);
        }
        if (billerId === '35001') {
          return Promise.resolve([
            {
              id: 2001,
              name: 'Company Income Tax (CIT)',
              paymentItemCode: '0535001001',
              isEnabled: true,
              minimumAmountAllowed: 100,
              maximumAmountAllowed: 500_000_000,
              billerId: 35001,
            },
          ]);
        }
        return Promise.resolve([]);
      }),
      buildTaxCheckoutUrl: jest
        .fn()
        .mockReturnValue(
          'http://localhost:5173/compliance/tax-remittance/mock-checkout?billerCode=34018BERS&paymentItemCode=0534018802&amount=236506&customerId=5676888999&uniqueClientId=MOCK_STACKHR_IC360_CLIENT_001',
        ),
      generateClientId: jest.fn().mockResolvedValue('CLIENT_NEW_001'),
      upsertRedirectUrl: jest.fn().mockResolvedValue({
        uniqueClientId: 'MOCK_STACKHR_IC360_CLIENT_001',
        redirectUrl:
          'https://app.stackhr.app/compliance/tax-remittance/callback',
      }),
      upsertAlternateEmail: jest.fn().mockResolvedValue({}),
      getClientRecord: jest.fn().mockResolvedValue({}),
    };

    const service = new TaxRemittanceService(
      prisma as unknown as PrismaService,
      interswitchClient as unknown as InterswitchClient,
    );

    return { service, prisma, interswitchClient };
  }

  it('filters biller categories to Tax only (id=1)', async () => {
    const { service } = setup();
    const res = await service.getTaxCategories();
    expect(res.items).toHaveLength(1);
    expect(res.items[0].name).toBe('Tax');
  });

  it('resolves billerCode, billerName, paymentItemName, and derived taxCategory server-side from catalog', async () => {
    const { service, prisma, interswitchClient } = setup();
    const result = await service.createFromPayroll(hrUser, 'run-1', {
      billerId: '35001',
      paymentItemCode: '0535001001',
    });

    expect(interswitchClient.buildTaxCheckoutUrl).toHaveBeenCalledWith({
      billerCode: '35001FIRS',
      paymentItemCode: '0535001001',
      amountNaira: 236506,
      customerId: '5676888999',
    });
    expect(result.remittance.taxCategory).toBe('FEDERAL_GOVT');
    expect(result.remittance.billerName).toBe(
      'Federal Inland Revenue Service (FIRS / NRS)',
    );
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'tax_remittance.initiated',
          description: expect.stringContaining('******8999'),
        }),
      }),
    );
  });

  it('rejects unknown billerId or mismatched paymentItemCode against catalog', async () => {
    const { service } = setup();
    await expect(
      service.createFromPayroll(hrUser, 'run-1', {
        billerId: '99999',
        paymentItemCode: '0534018802',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createFromPayroll(hrUser, 'run-1', {
        billerId: '34018',
        paymentItemCode: '0535001001', // belongs to FIRS, not BIRS
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('maps P2002 from partial unique index to 409 Conflict on concurrent duplicate payroll remittances', async () => {
    const { service, prisma } = setup();
    prisma.taxRemittance.create.mockRejectedValueOnce({ code: 'P2002' });

    await expect(
      service.createFromPayroll(hrUser, 'run-1', {}),
    ).rejects.toThrow(ConflictException);
  });

  it('TSEC-01: recordCallback atomically transitions PENDING_PAYMENT -> CALLBACK_RECEIVED (never PAID)', async () => {
    const { service, prisma } = setup();
    prisma.taxRemittance.findFirst.mockResolvedValue({
      id: 'rem-1',
      organizationId: 'org-1',
      reference: 'tax_paye_202612_abc12345',
      status: 'PENDING_PAYMENT',
    });

    const updated = await service.recordCallback(hrUser, 'rem-1', {
      status: 'SUCCESS',
      responseCode: '00',
      providerTransactionRef: 'ISW-TXN-999',
      rawParams: { txnRef: 'ISW-TXN-999' },
    });

    expect(updated.status).toBe('CALLBACK_RECEIVED');
    expect(prisma.taxRemittance.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'rem-1',
          organizationId: 'org-1',
          status: 'PENDING_PAYMENT',
        },
        data: expect.objectContaining({
          status: 'CALLBACK_RECEIVED',
          callbackPayloadJson: {
            txnRef: 'ISW-TXN-999',
            callbackStatus: 'SUCCESS',
          },
        }),
      }),
    );
  });

  it('enforces maker-checker and paidAt bounds on confirmRemittance', async () => {
    const { service, prisma } = setup();
    const createdAt = new Date('2026-12-01T10:00:00Z');
    prisma.taxRemittance.findFirst.mockResolvedValue({
      id: 'rem-1',
      organizationId: 'org-1',
      reference: 'tax_paye_202612_abc12345',
      status: 'CALLBACK_RECEIVED',
      initiatedByUserId: 'usr-hr-1',
      createdAt,
    });

    // Same HR_ADMIN cannot self-confirm
    await expect(
      service.confirmRemittance(hrUser, 'rem-1', {
        receiptNumber: 'BIRS-REC-2026-001',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Future paidAt rejected
    await expect(
      service.confirmRemittance(secondHrUser, 'rem-1', {
        receiptNumber: 'BIRS-REC-2026-001',
        paidAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    ).rejects.toThrow(BadRequestException);

    // paidAt earlier than createdAt rejected
    await expect(
      service.confirmRemittance(secondHrUser, 'rem-1', {
        receiptNumber: 'BIRS-REC-2026-001',
        paidAt: '2026-11-01T00:00:00Z',
      }),
    ).rejects.toThrow(BadRequestException);

    // Second HR_ADMIN succeeds
    prisma.taxRemittance.findFirstOrThrow.mockResolvedValueOnce({
      id: 'rem-1',
      reference: 'tax_paye_202612_abc12345',
      status: 'PAID',
      receiptNumber: 'BIRS-REC-2026-001',
      confirmedByUserId: 'usr-hr-2',
    });
    const confirmed = await service.confirmRemittance(secondHrUser, 'rem-1', {
      receiptNumber: 'BIRS-REC-2026-001',
      paidAt: '2026-12-02T10:00:00Z',
    });
    expect(confirmed.status).toBe('PAID');

    // BUSINESS_OWNER may confirm even if they initiated
    prisma.taxRemittance.findFirstOrThrow.mockResolvedValueOnce({
      id: 'rem-1',
      reference: 'tax_paye_202612_abc12345',
      status: 'PAID',
      receiptNumber: 'BIRS-REC-2026-002',
      confirmedByUserId: 'usr-hr-1',
    });
    await expect(
      service.confirmRemittance(ownerUser, 'rem-1', {
        receiptNumber: 'BIRS-REC-2026-002',
      }),
    ).resolves.toMatchObject({ status: 'PAID' });
  });

  it('rejects concurrent state race when atomic updateMany returns count === 0', async () => {
    const { service, prisma } = setup();
    prisma.taxRemittance.findFirst.mockResolvedValue({
      id: 'rem-1',
      organizationId: 'org-1',
      status: 'CALLBACK_RECEIVED',
      initiatedByUserId: 'usr-hr-1',
      createdAt: new Date('2026-12-01T10:00:00Z'),
    });
    prisma.taxRemittance.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(
      service.confirmRemittance(secondHrUser, 'rem-1', {
        receiptNumber: 'BIRS-REC-2026-001',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('blocks cancel from CALLBACK_RECEIVED and supports explicit markFailed -> FAILED', async () => {
    const { service, prisma } = setup();
    prisma.taxRemittance.findFirst.mockResolvedValue({
      id: 'rem-1',
      organizationId: 'org-1',
      status: 'CALLBACK_RECEIVED',
    });
    prisma.taxRemittance.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(service.cancelRemittance(hrUser, 'rem-1')).rejects.toThrow(
      ConflictException,
    );

    prisma.taxRemittance.updateMany.mockResolvedValueOnce({ count: 1 });
    prisma.taxRemittance.findFirstOrThrow.mockResolvedValueOnce({
      id: 'rem-1',
      reference: 'tax_paye_202612_abc12345',
      status: 'FAILED',
    });

    const failed = await service.markFailed(hrUser, 'rem-1', {
      reason: 'Bank debit declined on IC360',
      providerResponseCode: '51',
    });
    expect(failed.status).toBe('FAILED');
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'tax_remittance.failed' }),
      }),
    );
  });

  it('TSEC-02: adminUpsertRedirectUrl rejects untrusted external origins', async () => {
    const { service } = setup();
    await expect(
      service.adminUpsertRedirectUrl(stackhrAdmin, {
        redirectUrl: 'https://evil-phishing.example.com/steal',
      }),
    ).rejects.toThrow(BadRequestException);

    const ok = await service.adminUpsertRedirectUrl(stackhrAdmin, {
      redirectUrl: 'https://app.stackhr.app/compliance/tax-remittance/callback',
    });
    expect(ok.client.redirectUrl).toBe(
      'https://app.stackhr.app/compliance/tax-remittance/callback',
    );
  });

  it('returns 404 when cancelling an unknown remittance', async () => {
    const { service } = setup();
    await expect(service.cancelRemittance(hrUser, 'missing')).rejects.toThrow(
      NotFoundException,
    );
  });
});
