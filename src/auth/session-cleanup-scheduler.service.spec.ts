import { AuthService } from './auth.service';
import { SessionCleanupSchedulerService } from './session-cleanup-scheduler.service';
import type { PrismaService } from '../database/prisma.service';
import type { EmailService } from '../notifications/email.service';
import type { AuthenticatedUser } from './auth.types';

describe('SessionCleanupSchedulerService', () => {
  it('deletes expired sessions and sessions revoked more than 7 days ago, and prunes memory cache', async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 12 });
    const prisma = {
      session: { deleteMany },
    } as unknown as PrismaService;
    const pruneExpiredCachedSessions = jest.fn().mockReturnValue(3);
    const authService = {
      pruneExpiredCachedSessions,
    } as unknown as AuthService;

    const scheduler = new SessionCleanupSchedulerService(prisma, authService);
    const now = new Date('2026-12-06T12:00:00.000Z');

    const deleted = await scheduler.cleanupExpiredSessions(now);

    expect(deleted).toBe(12);
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { expiresAt: { lt: now } },
          {
            revokedAt: {
              lt: new Date('2026-11-29T12:00:00.000Z'),
            },
          },
        ],
      },
    });
    expect(pruneExpiredCachedSessions).toHaveBeenCalledWith(now.getTime());
  });

  it('returns 0 and logs without throwing if prisma fails', async () => {
    const prisma = {
      session: {
        deleteMany: jest.fn().mockRejectedValue(new Error('db unreachable')),
      },
    } as unknown as PrismaService;
    const authService = {
      pruneExpiredCachedSessions: jest.fn(),
    } as unknown as AuthService;

    const scheduler = new SessionCleanupSchedulerService(prisma, authService);
    const deleted = await scheduler.cleanupExpiredSessions();

    expect(deleted).toBe(0);
  });
});

describe('AuthService bounded sessionCache', () => {
  it('caps sessionCache at MAX_SESSION_CACHE_ENTRIES by evicting oldest entries', () => {
    const service = new AuthService(
      {} as unknown as PrismaService,
      {} as unknown as EmailService,
    );

    const internal = service as unknown as {
      sessionCache: Map<string, { user: AuthenticatedUser; expiresAt: number }>;
      setCachedSession: (
        tokenHash: string,
        user: AuthenticatedUser,
        expiresAt: Date,
      ) => void;
    };

    const future = new Date(Date.now() + 60_000);
    const user = { id: 'u-1' } as AuthenticatedUser;

    for (let i = 0; i < AuthService.MAX_SESSION_CACHE_ENTRIES + 5; i++) {
      internal.setCachedSession(`hash-${i}`, user, future);
    }

    expect(internal.sessionCache.size).toBe(
      AuthService.MAX_SESSION_CACHE_ENTRIES,
    );
    expect(internal.sessionCache.has('hash-0')).toBe(false);
    expect(internal.sessionCache.has('hash-4')).toBe(false);
    expect(internal.sessionCache.has('hash-5')).toBe(true);
    expect(
      internal.sessionCache.has(
        `hash-${AuthService.MAX_SESSION_CACHE_ENTRIES + 4}`,
      ),
    ).toBe(true);
  });

  it('prunes expired entries from sessionCache', () => {
    const service = new AuthService(
      {} as unknown as PrismaService,
      {} as unknown as EmailService,
    );

    const internal = service as unknown as {
      sessionCache: Map<string, { user: AuthenticatedUser; expiresAt: number }>;
      setCachedSession: (
        tokenHash: string,
        user: AuthenticatedUser,
        expiresAt: Date,
      ) => void;
    };

    const now = Date.now();
    const user = { id: 'u-1' } as AuthenticatedUser;

    internal.setCachedSession('expired-1', user, new Date(now - 1000));
    internal.setCachedSession('active-1', user, new Date(now + 60_000));

    const pruned = service.pruneExpiredCachedSessions(now);

    expect(pruned).toBe(1);
    expect(internal.sessionCache.has('expired-1')).toBe(false);
    expect(internal.sessionCache.has('active-1')).toBe(true);
  });
});

