import { randomUUID } from 'node:crypto';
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
import {
  IncruitinWebhookService,
  WEBHOOK_PROCESSING_LEASE_MS,
} from './webhooks/incruitin-webhook.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const FOUR_MINUTES_MS = 4 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const MAX_FEED_PAGES_PER_TICK = 20;
const FEED_CURSOR_ROW_ID = 'default';

const ORG_SYNC_LEASE_NAME = 'incruitin_org_sync';
const EVENT_POLL_LEASE_NAME = 'incruitin_event_poll';

@Injectable()
export class HiringSyncSchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(HiringSyncSchedulerService.name);
  private readonly holder = `${process.pid}-${randomUUID()}`;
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

  /**
   * Pooler-safe distributed lease using the `scheduler_lease` table.
   * Works across PM2 cluster workers and behind PgBouncer / Neon `-pooler` in
   * transaction mode (unlike session-scoped `pg_try_advisory_lock`).
   */
  private async withLease<T>(
    leaseName: string,
    ttlMs: number,
    fallback: T,
    fn: () => Promise<T>,
  ): Promise<T> {
    const acquired = await this.prisma.$queryRaw<Array<{ name: string }>>`
      INSERT INTO "scheduler_lease" ("name", "holder", "lockedUntil", "updatedAt")
      VALUES (${leaseName}, ${this.holder}, now() + (${ttlMs} * interval '1 millisecond'), now())
      ON CONFLICT ("name") DO UPDATE
        SET "holder" = EXCLUDED."holder",
            "lockedUntil" = EXCLUDED."lockedUntil",
            "updatedAt" = now()
        WHERE "scheduler_lease"."lockedUntil" < now()
      RETURNING "name"
    `;

    if (!acquired?.length) {
      this.logger.log(
        `Skipping ${leaseName} tick: lease is currently held by another worker`,
      );
      return fallback;
    }

    try {
      return await fn();
    } finally {
      await this.prisma.$executeRaw`
          UPDATE "scheduler_lease"
          SET "lockedUntil" = now(), "updatedAt" = now()
          WHERE "name" = ${leaseName} AND "holder" = ${this.holder}
        `.catch((err: unknown) =>
        this.logger.warn(
          `Failed releasing scheduler lease ${leaseName}: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  }

  /**
   * Daily org-structure push (`PUT /partner/v1/accounts/{id}/org`) and
   * defense-in-depth seat reconciliation for all active clients.
   */
  async syncAllActiveAccounts(): Promise<number> {
    if (this.isSyncingOrg) return 0;
    this.isSyncingOrg = true;

    try {
      return await this.withLease(
        ORG_SYNC_LEASE_NAME,
        TEN_MINUTES_MS,
        0,
        async () => {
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

            try {
              await this.hiringService.reconcileRevokedSeats(
                acct.organizationId,
              );
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              this.logger.warn(
                `Daily Incruitin seat reconciliation failed for org ${acct.organizationId}: ${msg}`,
              );
            }
          }
          return synced;
        },
      );
    } finally {
      this.isSyncingOrg = false;
    }
  }

  /**
   * Catch-up poller (`GET /partner/v1/events`) + bounded FAILED/stale-PROCESSING retry:
   * 1. Retries due FAILED events (respecting `nextAttemptAt` backoff) and stale
   *    PROCESSING rows left behind by crashes.
   * 2. Paginates Incruitin's partner event feed using a DB-persisted cursor that
   *    only advances after each page has been handled.
   */
  async pollMissedEvents(): Promise<number> {
    if (this.isPollingEvents || this.incruitinClient.isMockMode()) {
      return 0;
    }
    this.isPollingEvents = true;

    try {
      return await this.withLease(
        EVENT_POLL_LEASE_NAME,
        FOUR_MINUTES_MS,
        0,
        async () => {
          let processed = 0;
          const now = new Date();
          const staleCutoff = new Date(
            now.getTime() - WEBHOOK_PROCESSING_LEASE_MS,
          );

          // 1. Retry due FAILED events and stale PROCESSING rows
          const retryRows = await runBypassingTenantContext(() =>
            this.prisma.incruitinWebhookEvent.findMany({
              where: {
                OR: [
                  {
                    status: 'FAILED',
                    OR: [
                      { nextAttemptAt: null },
                      { nextAttemptAt: { lte: now } },
                    ],
                  },
                  {
                    status: 'PROCESSING',
                    OR: [
                      { claimedAt: null },
                      { claimedAt: { lt: staleCutoff } },
                    ],
                  },
                ],
              },
              orderBy: [{ nextAttemptAt: 'asc' }, { receivedAt: 'asc' }],
              take: 25,
              select: { id: true, eventId: true, payload: true },
            }),
          );

          for (const row of retryRows) {
            const payloadObj =
              row.payload && typeof row.payload === 'object'
                ? (row.payload as Record<string, unknown>)
                : null;

            if (!payloadObj || payloadObj.erased === true || !payloadObj.id) {
              await runBypassingTenantContext(() =>
                this.prisma.incruitinWebhookEvent.update({
                  where: { id: row.id },
                  data: {
                    status: 'IGNORED',
                    processedAt: new Date(),
                    nextAttemptAt: null,
                    errorMessage: 'Erased or invalid payload',
                  },
                }),
              );
              continue;
            }

            try {
              const res = await this.webhookService.processEvent(
                payloadObj as unknown as IncruitinEventEnvelope,
              );
              if (res.status === 'PROCESSED') {
                processed += 1;
              }
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              this.logger.warn(
                `Retry of Incruitin event ${row.eventId} failed: ${msg}`,
              );
            }
          }

          // 2. Paginate Incruitin's partner event feed using persisted DB cursor
          const cursorRow = await runBypassingTenantContext(() =>
            this.prisma.incruitinFeedCursor.findUnique({
              where: { id: FEED_CURSOR_ROW_ID },
              select: { cursor: true },
            }),
          );
          let cursor: string | undefined = cursorRow?.cursor ?? undefined;

          for (let page = 0; page < MAX_FEED_PAGES_PER_TICK; page += 1) {
            const feed = await this.incruitinClient.listEvents({
              after: cursor,
              limit: 50,
            });
            const events = feed.events ?? [];
            let pageCursor = cursor;

            for (const event of events) {
              try {
                const result = await this.webhookService.processEvent(event);
                if (result.status === 'PROCESSED') {
                  processed += 1;
                }
                if (event.id) {
                  pageCursor = event.id;
                }
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                this.logger.warn(
                  `Catch-up poll failed for Incruitin event ${event.id}: ${msg}`,
                );
                if (event.id) {
                  pageCursor = event.id;
                }
              }
            }

            if (feed.next_cursor) {
              pageCursor = feed.next_cursor;
            }

            if (pageCursor && pageCursor !== cursor) {
              await runBypassingTenantContext(() =>
                this.prisma.incruitinFeedCursor.upsert({
                  where: { id: FEED_CURSOR_ROW_ID },
                  create: { id: FEED_CURSOR_ROW_ID, cursor: pageCursor },
                  update: { cursor: pageCursor },
                }),
              );
              cursor = pageCursor;
            }

            if (!feed.next_cursor) {
              break;
            }
          }

          return processed;
        },
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Incruitin event catch-up poll failed: ${msg}`);
      return 0;
    } finally {
      this.isPollingEvents = false;
    }
  }
}
