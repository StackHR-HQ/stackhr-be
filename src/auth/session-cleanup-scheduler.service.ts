import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { runBypassingTenantContext } from '../database/tenant-context';
import { AuthService } from './auth.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const REVOKED_RETENTION_MS = 7 * DAY_MS;

@Injectable()
export class SessionCleanupSchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(SessionCleanupSchedulerService.name);
  private timer: NodeJS.Timeout | null = null;
  private isProcessing = false;

  private readonly pollIntervalMs = Number(
    process.env.SESSION_CLEANUP_INTERVAL_MS || DAY_MS,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') {
      return;
    }

    this.logger.log('Starting Session Cleanup Background Scheduler');
    void this.cleanupExpiredSessions();
    this.timer = setInterval(() => {
      void this.cleanupExpiredSessions();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async cleanupExpiredSessions(now: Date = new Date()): Promise<number> {
    if (this.isProcessing) {
      return 0;
    }
    this.isProcessing = true;

    try {
      const revokedCutoff = new Date(now.getTime() - REVOKED_RETENTION_MS);

      const deletedCount = await runBypassingTenantContext(async () => {
        const result = await this.prisma.session.deleteMany({
          where: {
            OR: [
              { expiresAt: { lt: now } },
              { revokedAt: { lt: revokedCutoff } },
            ],
          },
        });
        return result.count;
      });

      this.authService.pruneExpiredCachedSessions(now.getTime());

      if (deletedCount > 0) {
        this.logger.log(
          `Cleaned up ${deletedCount} expired/revoked session(s)`,
        );
      }

      return deletedCount;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to clean up expired sessions: ${msg}`);
      return 0;
    } finally {
      this.isProcessing = false;
    }
  }
}
