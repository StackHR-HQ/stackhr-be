import {
  BadRequestException,
  ConflictException,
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

  const stackhrAdmin: AuthenticatedUser = {
    id: 'usr-admin-1',
    name: 'Platform Ops',
    email: 'ops@stackhr.app',
    userType: 'STACKHR_ADMIN',
    role: 'STACKHR_ADMIN',
    organizationId: null,
  };

  function setup() {
    const prisma = {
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
          defaultBillerName: 'Benue State IRS',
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
        create: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ id: 'rem-1', ...data }),
          ),
        update: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: 'rem-1',
            reference: 'tax_paye_202612_abc12345',
            ...data,
          }),
        ),
      },
      auditEvent: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
    };

    const interswitchClient = {
      isMockMode: jest.fn().mockReturnValue(true),
      uniqueClientId: 'FB4ABA6A90614E7498E4DF167D50704C',
      getBillerCategories: jest.fn().mockResolvedValue([
        { id: 15, name: 'Airtime', subCategories: [] },
        { id: 1, name: 'Tax', subCategories: [{ id: 129, name: 'State Tax' }] },
      ]),
      getTaxBillers: jest.fn().mockResolvedValue([]),
      getPaymentItems: jest.fn().mockResolvedValue([]),
      buildTaxCheckoutUrl: jest
        .fn()
        .mockReturnValue(
          'https://corporate360.interswitchgroup.com/tax/pay?billerCode=34018BERS&paymentItemCode=0534018802&amount=236506&customerId=5676888999&uniqueClientId=FB4ABA6A90614E7498E4DF167D50704C',
        ),
      generateClientId: jest.fn().mockResolvedValue('CLIENT_NEW_001'),
      upsertRedirectUrl: jest.fn().mockResolvedValue({
        uniqueClientId: 'FB4ABA6A90614E7498E4DF167D50704C',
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

  it('TSEC-03: creates PAYE remittance using server-side PayrollRun.totalTax and masks BTIN in audit log (TSEC-06)', async () => {
    const { service, prisma, interswitchClient } = setup();
    const result = await service.createFromPayroll(hrUser, 'run-1', {});

    expect(interswitchClient.buildTaxCheckoutUrl).toHaveBeenCalledWith({
      billerCode: '34018BERS',
      paymentItemCode: '0534018802',
      amountNaira: 236506,
      customerId: '5676888999',
    });
    expect(result.remittance.status).toBe('PENDING_PAYMENT');
    expect(result.remittance.amountNaira).toBe(236506);
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'tax_remittance.initiated',
          description: expect.stringContaining('******8999'),
        }),
      }),
    );
    expect(
      prisma.auditEvent.create.mock.calls[0][0].data.description,
    ).not.toContain('5676888999');
  });

  it('TSEC-03: rejects DRAFT payroll runs and duplicate active PAYE remittances', async () => {
    const { service, prisma } = setup();
    prisma.payrollRun.findFirst.mockResolvedValueOnce({
      id: 'run-draft',
      status: 'DRAFT',
      totalTax: 100000,
    });
    await expect(
      service.createFromPayroll(hrUser, 'run-draft', {}),
    ).rejects.toThrow(BadRequestException);

    prisma.taxRemittance.findMany.mockResolvedValueOnce([
      { id: 'rem-existing', status: 'PENDING_PAYMENT' },
    ]);
    await expect(
      service.createFromPayroll(hrUser, 'run-1', {}),
    ).rejects.toThrow(ConflictException);
  });

  it('TSEC-01: recordCallback NEVER marks a remittance as PAID — transitions to CALLBACK_RECEIVED only', async () => {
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
    });

    expect(updated.status).toBe('CALLBACK_RECEIVED');
    expect(prisma.taxRemittance.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'CALLBACK_RECEIVED' }),
      }),
    );
  });

  it('TSEC-01 & TSEC-08: confirmRemittance marks PAID with receiptNumber, confirmedByUserId, and AuditEvent', async () => {
    const { service, prisma } = setup();
    prisma.taxRemittance.findFirst.mockResolvedValue({
      id: 'rem-1',
      organizationId: 'org-1',
      reference: 'tax_paye_202612_abc12345',
      status: 'CALLBACK_RECEIVED',
    });

    const confirmed = await service.confirmRemittance(hrUser, 'rem-1', {
      receiptNumber: 'BIRS-REC-2026-001',
      providerTransactionRef: 'ISW-TXN-999',
    });

    expect(confirmed.status).toBe('PAID');
    expect(confirmed.confirmedByUserId).toBe('usr-hr-1');
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'tax_remittance.confirmed',
        }),
      }),
    );
  });

  it('TSEC-02: adminUpsertRedirectUrl rejects untrusted external origins (Open Redirect defense)', async () => {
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

  it('prevents cancelling a PAID remittance and returns 404 for unknown remittance', async () => {
    const { service, prisma } = setup();
    await expect(service.cancelRemittance(hrUser, 'missing')).rejects.toThrow(
      NotFoundException,
    );

    prisma.taxRemittance.findFirst.mockResolvedValue({
      id: 'rem-paid',
      status: 'PAID',
    });
    await expect(service.cancelRemittance(hrUser, 'rem-paid')).rejects.toThrow(
      ConflictException,
    );
  });
});
