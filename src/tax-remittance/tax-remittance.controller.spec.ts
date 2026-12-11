import { ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { AuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { EntitlementGuard } from '../billing/entitlement.guard';
import { REQUIRED_ENTITLEMENT_KEY } from '../billing/require-entitlement.decorator';
import { UserThrottlerGuard } from '../common/guards/user-throttler.guard';
import { IDEMPOTENCY_OPTIONS_KEY } from '../common/idempotency/idempotency.decorator';
import { TaxRemittanceController } from './tax-remittance.controller';
import { TaxRemittanceService } from './tax-remittance.service';

describe('TaxRemittanceController (throttling & metadata wiring)', () => {
  let app: INestApplication;
  const serviceMock = {
    createFromPayroll: jest.fn().mockResolvedValue({
      mockMode: true,
      remittance: { id: 'rem-1', status: 'PENDING_PAYMENT' },
      checkoutUrl:
        'http://localhost:5173/compliance/tax-remittance/mock-checkout',
    }),
    createStandalone: jest.fn().mockResolvedValue({
      mockMode: true,
      remittance: { id: 'rem-2', status: 'PENDING_PAYMENT' },
      checkoutUrl:
        'http://localhost:5173/compliance/tax-remittance/mock-checkout',
    }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }])],
      controllers: [TaxRemittanceController],
      providers: [
        { provide: TaxRemittanceService, useValue: serviceMock },
        { provide: APP_GUARD, useClass: UserThrottlerGuard },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<Record<string, any>>();
          const userId = (req.headers?.['x-test-user'] as string) || 'usr-1';
          req.user = {
            id: userId,
            role: 'HR_ADMIN',
            organizationId: 'org-1',
            userType: 'BUSINESS',
          };
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(EntitlementGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('tracks throttling per authenticated userId so 6 different users on one IP all get 201 while a 6th call from the same user gets 429', async () => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];

    // 6 distinct authenticated users behind the same office IP on a limit: 5 route all succeed
    for (let i = 1; i <= 6; i += 1) {
      const res = await request(server)
        .post('/tax-remittance/remittances/from-payroll/run-1')
        .set('Authorization', `Bearer office-session-token-${i}`)
        .set('x-test-user', `office-user-${i}`)
        .send({});
      expect(res.status).toBe(201);
      expect(res.headers['x-ratelimit-limit']).toBe('5');
    }

    // Same user hitting the limit: 5 route 6 times is throttled on the 6th call
    for (let i = 1; i <= 5; i += 1) {
      await request(server)
        .post('/tax-remittance/remittances/from-payroll/run-1')
        .set('Authorization', 'Bearer repeat-user-session-token')
        .set('x-test-user', 'repeat-user')
        .send({})
        .expect(201);
    }
    const throttled = await request(server)
      .post('/tax-remittance/remittances/from-payroll/run-1')
      .set('Authorization', 'Bearer repeat-user-session-token')
      .set('x-test-user', 'repeat-user')
      .send({});
    expect(throttled.status).toBe(429);
    expect(throttled.headers['retry-after']).toBeDefined();
  });

  it('wires payeRemittance entitlement and required idempotency metadata on creation endpoints', () => {
    const reflector = new Reflector();
    const fromPayrollHandler = Object.getOwnPropertyDescriptor(
      TaxRemittanceController.prototype,
      'createFromPayroll',
    )?.value as (...args: unknown[]) => unknown;
    const standaloneHandler = Object.getOwnPropertyDescriptor(
      TaxRemittanceController.prototype,
      'createStandalone',
    )?.value as (...args: unknown[]) => unknown;

    expect(reflector.get(REQUIRED_ENTITLEMENT_KEY, fromPayrollHandler)).toBe(
      'payeRemittance',
    );
    expect(reflector.get(REQUIRED_ENTITLEMENT_KEY, standaloneHandler)).toBe(
      'payeRemittance',
    );
    expect(reflector.get(IDEMPOTENCY_OPTIONS_KEY, fromPayrollHandler)).toEqual({
      required: true,
    });
    expect(reflector.get(IDEMPOTENCY_OPTIONS_KEY, standaloneHandler)).toEqual({
      required: true,
    });
  });
});
