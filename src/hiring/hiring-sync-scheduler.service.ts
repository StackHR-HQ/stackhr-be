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
import type { IncruitinEventEnvelope } from './incruitin/incruitin.types';
import { IncruitinWebhookService } from './webhooks/incruitin-webhook.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const MAX_FEED_PAGES_PER_TICK = 20;

// Distinct PostgreSQL advisory lock keys so PM2 cluster workers don't duplicate runs
const ORG_SYNC_LOCK_KEY = 918273641;
const EVENT_POLL_LOCK_KEY = 918273642;

@Injectable()
export class HiringSyncSchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(HiringSyncSchedulerService.name);
  private orgSyncTimer: NodeJS.Timeout | null = null;
  private eventPollTimer: NodeJS.Timeout | null = null;
  private isSyncingOrg = false;
  private isPollingEvents = false;
  /** Dedicated feed cursor that only advances from feed responses (never from other orgs' webhooks). */
  private lastFeedCursor: string | undefined;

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

  private async withAdvisoryLock<T>(
    lockKey: number,
    fallback: T,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (typeof this.prisma.$queryRaw !== 'function') {
      return fn();
    }
    const rows = await this.prisma.$queryRaw<
      Array<{ locked: boolean }>
    >`SELECT pg_try_advisory_lock(${lockKey}) AS locked`;
    if (!rows?.[0]?.locked) {
      return fallback;
    }
    try {
      return await fn();
    } finally {
      await this.prisma.$queryRaw`SELECT pg_advisory_unlock(${lockKey})`.catch(
        (err: unknown) =>
          this.logger.warn(
            `Failed releasing advisory lock ${lockKey}: ${err instanceof Error ? err.message : String(err)}`,
          ),
      );
    }
  }

  /** Daily org-structure push (`PUT /partner/v1/accounts/{id}/org`) for all active clients. */
  async syncAllActiveAccounts(): Promise<number> {
    if (this.isSyncingOrg) return 0;
    this.isSyncingOrg = true;

    try {
      return await this.withAdvisoryLock(ORG_SYNC_LOCK_KEY, 0, async () => {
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
      });
    } finally {
      this.isSyncingOrg = false;
    }
  }

  /**
   * Catch-up poller (`GET /partner/v1/events`) + FAILED event retry:
   * 1. Retries any previously FAILED events stored in Postgres.
   * 2. Follows `next_cursor` across multiple pages (bounded) using a dedicated
   *    feed cursor so webhooks from other accounts cannot skip missed events.
   */
  async pollMissedEvents(): Promise<number> {
    if (this.isPollingEvents || this.incruitinClient.isMockMode()) {
      return 0;
    }
    this.isPollingEvents = true;

    try {
      return await this.withAdvisoryLock(EVENT_POLL_LOCK_KEY, 0, async () => {
        let processed = 0;

        // 1. Retry previously FAILED events so transient outages self-heal
        const failedRows = await runBypassingTenantContext(() =>
          this.prisma.incruitinWebhookEvent.findMany({
            where: { status: 'FAILED' },
            orderBy: { receivedAt: 'asc' },
            take: 25,
            select: { eventId: true, payload: true },
          }),
        );
        for (const row of failedRows) {
          if (row.payload && typeof row.payload === 'object') {
            try {
              const res = await this.webhookService.processEvent(
                row.payload as unknown as IncruitinEventEnvelope,
              );
              if (res.status === 'PROCESSED') {
                processed += 1;
              }
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              this.logger.warn(
                `Retry of FAILED Incruitin event ${row.eventId} failed: ${msg}`,
              );
            }
          }
        }

        // 2. Paginate Incruitin's partner event feed following next_cursor
        let cursor = this.lastFeedCursor;
        for (let page = 0; page < MAX_FEED_PAGES_PER_TICK; page += 1) {
          const feed = await this.incruitinClient.listEvents({
            after: cursor,
            limit: 50,
          });
          const events = feed.events ?? [];
          for (const event of events) {
            try {
              const result = await this.webhookService.processEvent(event);
              if (result.status === 'PROCESSED') {
                processed += 1;
              }
              if (event.id) {
                cursor = event.id;
              }
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              this.logger.warn(
                `Catch-up poll failed for Incruitin event ${event.id}: ${msg}`,
              );
            }
          }

          if (feed.next_cursor) {
            cursor = feed.next_cursor;
          } else {
            break;
          }
        }

        this.lastFeedCursor = cursor;
        return processed;
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Incruitin event catch-up poll failed: ${msg}`);
      return 0;
    } finally {
      this.isPollingEvents = false;
    }
  }
}
