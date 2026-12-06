import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { runBypassingTenantContext } from '../database/tenant-context';
import { HiringService } from './hiring.service';
import { IncruitinClient } from './incruitin/incruitin.client';
import { IncruitinWebhookService } from './webhooks/incruitin-webhook.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;

@Injectable()
export class HiringSyncSchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(HiringSyncSchedulerService.name);
  private orgSyncTimer: NodeJS.Timeout | null = null;
  private eventPollTimer: NodeJS.Timeout | null = null;
  private isSyncingOrg = false;
  private isPollingEvents = false;

  private readonly orgSyncIntervalMs = Number(
    process.env.INCRUITIN_ORG_SYNC_INTERVAL_MS || DAY_MS,
  );
  private readonly eventPollIntervalMs = Number(
    process.env.INCRUITIN_EVENT_POLL_INTERVAL_MS || FIVE_MINUTES_MS,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly hiringService: HiringService,
    private readonly incruitinClient: IncruitinClient,
    private readonly webhookService: IncruitinWebhookService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') {
      return;
    }

    this.logger.log('Starting Incruitin Org Sync & Event Catch-Up Schedulers');

    this.orgSyncTimer = setInterval(() => {
      void this.syncAllActiveAccounts();
    }, this.orgSyncIntervalMs);
    this.orgSyncTimer.unref?.();

    this.eventPollTimer = setInterval(() => {
      void this.pollMissedEvents();
    }, this.eventPollIntervalMs);
    this.eventPollTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.orgSyncTimer) {
      clearInterval(this.orgSyncTimer);
      this.orgSyncTimer = null;
    }
    if (this.eventPollTimer) {
      clearInterval(this.eventPollTimer);
      this.eventPollTimer = null;
    }
  }

  /** Daily org-structure push (`PUT /partner/v1/accounts/{id}/org`) for all active clients. */
  async syncAllActiveAccounts(): Promise<number> {
    if (this.isSyncingOrg) return 0;
    this.isSyncingOrg = true;

    try {
      const accounts = await runBypassingTenantContext(() =>
        this.prisma.incruitinAccount.findMany({
          where: { status: 'ACTIVE' },
          select: { organizationId: true },
        }),
      );

      let synced = 0;
      for (const acct of accounts) {
        try {
          await this.hiringService.syncOrgStructure(acct.organizationId);
          synced += 1;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            `Daily Incruitin org sync failed for org ${acct.organizationId}: ${msg}`,
          );
        }
      }
      return synced;
    } finally {
      this.isSyncingOrg = false;
    }
  }

  /**
   * Catch-up poller (`GET /partner/v1/events?after=<lastEventId>`) so any missed
   * webhooks during downtime are replayed through the exact same deduplicating processor.
   */
  async pollMissedEvents(): Promise<number> {
    if (this.isPollingEvents || this.incruitinClient.isMockMode()) {
      return 0;
    }
    this.isPollingEvents = true;

    try {
      const latestEvent = await runBypassingTenantContext(() =>
        this.prisma.incruitinWebhookEvent.findFirst({
          where: { status: { in: ['PROCESSED', 'IGNORED'] } },
          orderBy: { receivedAt: 'desc' },
          select: { eventId: true },
        }),
      );

      const feed = await this.incruitinClient.listEvents({
        after: latestEvent?.eventId,
        limit: 50,
      });

      let processed = 0;
      for (const event of feed.events ?? []) {
        try {
          const result = await this.webhookService.processEvent(event);
          if (result.status === 'PROCESSED') {
            processed += 1;
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            `Catch-up poll failed for Incruitin event ${event.id}: ${msg}`,
          );
        }
      }
      return processed;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Incruitin event catch-up poll failed: ${msg}`);
      return 0;
    } finally {
      this.isPollingEvents = false;
    }
  }
}
