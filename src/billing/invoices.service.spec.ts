import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../database/prisma.service';
import { BachsClient } from './bachs/bachs.client';
import { InvoicesService, normalizeInvoiceLines } from './invoices.service';

describe('InvoicesService', () => {
  let service: InvoicesService;
  let prismaMock: {
    billingInvoice: {
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    organization: {
      findUnique: jest.Mock;
    };
    subscription: {
      update: jest.Mock;
    };
  };
  let bachsMock: {
    isMockMode: jest.Mock;
    createCustomer: jest.Mock;
    createCheckoutSession: jest.Mock;
  };

  beforeEach(async () => {
    prismaMock = {
      billingInvoice: {
        findFirst: jest.fn(),
        create: jest.fn(({ data }) =>
          Promise.resolve({ id: 'inv-1', ...data }),
        ),
        update: jest.fn(({ data }) =>
          Promise.resolve({ id: 'inv-1', ...data }),
        ),
      },
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'org-1',
          name: 'Acme Corp',
          owner: { email: 'owner@acme.com', name: 'Owner' },
        }),
      },
      subscription: {
        update: jest.fn().mockResolvedValue({}),
      },
    };
    bachsMock = {
      isMockMode: jest.fn().mockReturnValue(true),
      createCustomer: jest
        .fn()
        .mockResolvedValue({ customerId: 'cust_real_123' }),
      createCheckoutSession: jest.fn().mockResolvedValue({
        checkoutId: 'chk_1',
        checkoutUrl: 'https://checkout.bachs.io/chk_1',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: BachsClient, useValue: bachsMock },
      ],
    }).compile();

    service = module.get<InvoicesService>(InvoicesService);
  });

  describe('normalizeInvoiceLines', () => {
    it('converts string kobo fields to numbers, leaves missing keys untouched, and passes non-arrays through', () => {
      expect(
        normalizeInvoiceLines([
          { code: 'BASE', unitAmountKobo: '2000000', amountKobo: '2000000' },
          { code: 'NOTE', description: 'No kobo fields' },
        ]),
      ).toEqual([
        { code: 'BASE', unitAmountKobo: 2000000, amountKobo: 2000000 },
        { code: 'NOTE', description: 'No kobo fields' },
      ]);
      expect(normalizeInvoiceLines(null)).toBeNull();
      expect(normalizeInvoiceLines('raw')).toBe('raw');
    });
  });

  describe('stale mock customer self-heal', () => {
    const baseParams = (bachsCustomerId: string) => ({
      subscription: {
        id: 'sub-1',
        organizationId: 'org-1',
        bachsCustomerId,
      },
      kind: 'INITIAL' as const,
      periodStart: new Date('2026-11-01T00:00:00Z'),
      periodEnd: new Date('2026-12-01T00:00:00Z'),
      dueAt: new Date('2026-11-01T00:00:00Z'),
      lines: [
        {
          code: 'BASE_FEE' as const,
          description: 'Growth Plan',
          quantity: 1,
          unitAmountKobo: 2_000_000n,
          amountKobo: 2_000_000n,
        },
      ],
      totalKobo: 2_000_000n,
    });

    it('replaces a cust_mock_* id with a real Bachs customer when isMockMode() is false', async () => {
      bachsMock.isMockMode.mockReturnValue(false);

      await service.issueWithCheckout(baseParams('cust_mock_deadbeef'));

      expect(bachsMock.createCustomer).toHaveBeenCalledTimes(1);
      expect(prismaMock.subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: { bachsCustomerId: 'cust_real_123' },
      });
      expect(bachsMock.createCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({ customerId: 'cust_real_123' }),
      );
    });

    it('keeps the mock customer id when isMockMode() is true', async () => {
      bachsMock.isMockMode.mockReturnValue(true);

      await service.issueWithCheckout(baseParams('cust_mock_deadbeef'));

      expect(bachsMock.createCustomer).not.toHaveBeenCalled();
      expect(bachsMock.createCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({ customerId: 'cust_mock_deadbeef' }),
      );
    });
  });

  describe('generatePdf', () => {
    it('generates a valid PDF buffer for an organization invoice', async () => {
      prismaMock.billingInvoice.findFirst.mockResolvedValue({
        id: 'inv-1',
        organizationId: 'org-1',
        number: 'INV-20261118-ABC123',
        kind: 'INITIAL',
        status: 'PAID',
        periodStart: new Date('2026-11-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-01T00:00:00.000Z'),
        dueAt: new Date('2026-11-01T00:00:00.000Z'),
        paidAt: new Date('2026-11-01T00:05:00.000Z'),
        subtotalKobo: 2000000n,
        totalKobo: 2000000n,
        lines: [
          {
            code: 'BASE',
            description: 'Growth Plan (Monthly)',
            quantity: 1,
            unitAmountKobo: '2000000',
            amountKobo: '2000000',
          },
        ],
        organization: { name: 'Acme Corp', taxId: 'TIN-12345' },
        subscription: { planCode: 'GROWTH', billingCycle: 'MONTHLY' },
      });

      const result = await service.generatePdf('org-1', 'inv-1');

      expect(result.filename).toBe('INV-20261118-ABC123.pdf');
      expect(Buffer.isBuffer(result.buffer)).toBe(true);
      expect(result.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    });

    it('throws NotFoundException when invoice does not exist for org', async () => {
      prismaMock.billingInvoice.findFirst.mockResolvedValue(null);

      await expect(service.generatePdf('org-1', 'missing')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
