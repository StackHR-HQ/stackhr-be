import { ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Request } from 'express';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { OutboxService } from '../outbox/outbox.service';
import { ResilientHttpClient } from '../resilience/resilient-client';
import { AuthService } from '../../auth/auth.service';

describe('MetricsController', () => {
  let controller: MetricsController;
  let metricsService: MetricsService;
  let outboxService: jest.Mocked<Partial<OutboxService>>;
  let resilientClient: jest.Mocked<Partial<ResilientHttpClient>>;

  beforeEach(async () => {
    outboxService = {
      getDlqCount: jest.fn().mockResolvedValue(5),
    };

    resilientClient = {
      getAllCircuitStats: jest.fn().mockReturnValue([
        {
          name: 'PenCentral',
          state: 'CLOSED',
          consecutiveFailures: 0,
          lastFailureTime: 0,
          isAvailable: true,
        },
      ]),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [MetricsController],
      providers: [
        MetricsService,
        { provide: OutboxService, useValue: outboxService },
        { provide: ResilientHttpClient, useValue: resilientClient },
      ],
    }).compile();

    controller = module.get<MetricsController>(MetricsController);
    metricsService = module.get<MetricsService>(MetricsService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
    expect(metricsService).toBeDefined();
  });

  it('should sync gauges and return formatted Prometheus metrics output', async () => {
    const output = await controller.getMetrics();
    expect(outboxService.getDlqCount).toHaveBeenCalled();
    expect(resilientClient.getAllCircuitStats).toHaveBeenCalled();
    expect(output).toContain('stackhr_outbox_dlq_depth 5');
    expect(output).toContain(
      'stackhr_circuit_breaker_state{breaker_name="PenCentral"} 0',
    );
  });

  describe('production access control', () => {
    const originalEnv = process.env.NODE_ENV;
    const originalToken = process.env.METRICS_SCRAPE_TOKEN;

    afterEach(() => {
      process.env.NODE_ENV = originalEnv;
      if (originalToken === undefined) {
        delete process.env.METRICS_SCRAPE_TOKEN;
      } else {
        process.env.METRICS_SCRAPE_TOKEN = originalToken;
      }
    });

    const makeReq = (
      ip: string,
      headers: Record<string, string> = {},
    ): Request =>
      ({
        headers,
        header: (name: string) => headers[name.toLowerCase()],
        ip,
        socket: { remoteAddress: ip },
      }) as unknown as Request;

    it('rejects private RFC1918 IPs in production without a valid scrape token or admin session', async () => {
      process.env.NODE_ENV = 'production';
      process.env.METRICS_SCRAPE_TOKEN = 'super-secret-scrape-token';

      const req = makeReq('10.0.1.25');

      await expect(controller.getMetrics(req)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows requests with a matching METRICS_SCRAPE_TOKEN in production', async () => {
      process.env.NODE_ENV = 'production';
      process.env.METRICS_SCRAPE_TOKEN = 'super-secret-scrape-token';

      const req = makeReq('203.0.113.10', {
        authorization: 'Bearer super-secret-scrape-token',
      });

      const output = await controller.getMetrics(req);
      expect(output).toContain('stackhr_outbox_dlq_depth 5');
    });

    it('rejects wrong or different-length scrape tokens in production', async () => {
      process.env.NODE_ENV = 'production';
      process.env.METRICS_SCRAPE_TOKEN = 'super-secret-scrape-token';

      const req = makeReq('127.0.0.1', {
        authorization: 'Bearer short',
      });

      await expect(controller.getMetrics(req)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows authenticated STACKHR_ADMIN sessions in production', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.METRICS_SCRAPE_TOKEN;

      const mockAuthService = {
        getTokenFromRequest: jest.fn().mockReturnValue('admin-session-token'),
        validateSession: jest.fn().mockResolvedValue({
          id: 'admin-1',
          userType: 'STACKHR_ADMIN',
        }),
      } as unknown as AuthService;

      const prodController = new MetricsController(
        metricsService,
        outboxService as unknown as OutboxService,
        resilientClient as unknown as ResilientHttpClient,
        mockAuthService,
      );

      const req = {
        headers: {},
        ip: '203.0.113.10',
        socket: { remoteAddress: '203.0.113.10' },
      } as unknown as Request;

      const output = await prodController.getMetrics(req);
      expect(output).toContain('stackhr_outbox_dlq_depth 5');
    });
  });
});
