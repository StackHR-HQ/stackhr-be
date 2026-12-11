import type { PrismaService } from '../database/prisma.service';
import type { HiringService } from './hiring.service';
import { HiringSyncSchedulerService } from './hiring-sync-scheduler.service';
import type { IncruitinClient } from './incruitin/incruitin.client';
import type { IncruitinWebhookService } from './webhooks/incruitin-webhook.service';

describe('HiringSyncSchedulerService', () => {
  function setup() {
    const prisma: Record<string, any> = {
      $queryRaw: jest
        .fn()
        .mockResolvedValue([{ name: 'incruitin_event_poll' }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      incruitinAccount: {
        findMany: jest.fn().mockResolvedValue([{ organizationId: 'org-1' }]),
      },
      incruitinWebhookEvent: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
      },
      incruitinFeedCursor: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ id: 'default', cursor: 'evt_2' }),
      },
    };

    const hiringService = {
      syncOrgStructure: jest.fn().mockResolvedValue({
        unitsCount: 1,
        peopleCount: 1,
        syncedAt: new Date(),
      }),
      reconcileRevokedSeats: jest.fn().mockResolvedValue(0),
    };

    const incruitinClient = {
      isMockMode: jest.fn().mockReturnValue(false),
      listEvents: jest.fn().mockResolvedValue({ events: [] }),
    };

    const webhookService = {
      processEvent: jest.fn().mockResolvedValue({
        received: true,
        status: 'PROCESSED',
        eventId: 'evt_1',
      }),
    };

    const service = new HiringSyncSchedulerService(
      prisma as unknown as PrismaService,
      hiringService as unknown as HiringService,
      incruitinClient as unknown as IncruitinClient,
      webhookService as unknown as IncruitinWebhookService,
    );

    return { service, prisma, hiringService, incruitinClient, webhookService };
  }

  it('skips tick and releases nothing when another worker holds the DB lease', async () => {
    const { service, prisma, incruitinClient } = setup();
    prisma.$queryRaw.mockResolvedValueOnce([]);

    const count = await service.pollMissedEvents();

    expect(count).toBe(0);
    expect(incruitinClient.listEvents).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('acquires DB lease, persists feed cursor after each page, and releases lease', async () => {
    const { service, prisma, incruitinClient, webhookService } = setup();
    prisma.incruitinFeedCursor.findUnique.mockResolvedValueOnce({
      cursor: 'evt_prev',
    });
    incruitinClient.listEvents
      .mockResolvedValueOnce({
        events: [{ id: 'evt_1', type: 'ping' }],
        next_cursor: 'cur_page_2',
      })
      .mockResolvedValueOnce({
        events: [{ id: 'evt_2', type: 'ping' }],
        next_cursor: undefined,
      });

    const processed = await service.pollMissedEvents();

    expect(processed).toBe(2);
    expect(incruitinClient.listEvents).toHaveBeenNthCalledWith(1, {
      after: 'evt_prev',
      limit: 50,
    });
    expect(incruitinClient.listEvents).toHaveBeenNthCalledWith(2, {
      after: 'cur_page_2',
      limit: 50,
    });
    expect(prisma.incruitinFeedCursor.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.incruitinFeedCursor.upsert).toHaveBeenLastCalledWith({
      where: { id: 'default' },
      create: { id: 'default', cursor: 'evt_2' },
      update: { cursor: 'evt_2' },
    });
    expect(webhookService.processEvent).toHaveBeenCalledTimes(2);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('marks erased-payload FAILED rows as IGNORED so they never wedge the retry queue', async () => {
    const { service, prisma, webhookService } = setup();
    prisma.incruitinWebhookEvent.findMany.mockResolvedValueOnce([
      {
        id: 'row-erased',
        eventId: 'evt_erased_old',
        payload: { erased: true, erasedAt: '2027-01-01T00:00:00.000Z' },
      },
      {
        id: 'row-valid',
        eventId: 'evt_valid',
        payload: { id: 'evt_valid', type: 'ping', data: {} },
      },
    ]);

    const processed = await service.pollMissedEvents();

    expect(processed).toBe(1);
    expect(prisma.incruitinWebhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'row-erased' },
        data: expect.objectContaining({
          status: 'IGNORED',
          nextAttemptAt: null,
        }),
      }),
    );
    expect(webhookService.processEvent).toHaveBeenCalledTimes(1);
  });

  it('syncAllActiveAccounts runs org sync and daily seat reconciliation under DB lease', async () => {
    const { service, prisma, hiringService } = setup();

    const synced = await service.syncAllActiveAccounts();

    expect(synced).toBe(1);
    expect(hiringService.syncOrgStructure).toHaveBeenCalledWith('org-1');
    expect(hiringService.reconcileRevokedSeats).toHaveBeenCalledWith('org-1');
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
