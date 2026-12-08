import { Reflector } from '@nestjs/core';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { UserThrottlerGuard } from './user-throttler.guard';
import type { AuthService } from '../../auth/auth.service';

class TestableUserThrottlerGuard extends UserThrottlerGuard {
  public resolveTracker(req: Record<string, unknown>): Promise<string> {
    return this.getTracker(req);
  }
}

describe('UserThrottlerGuard', () => {
  const mockStorage = {} as ThrottlerStorage;
  const mockReflector = new Reflector();

  it('tracks by user:<id> when req.user is already populated', async () => {
    const guard = new TestableUserThrottlerGuard(
      [],
      mockStorage,
      mockReflector,
    );

    const tracker = await guard.resolveTracker({
      user: { id: 'user-123' },
      ip: '198.51.100.1',
    });

    expect(tracker).toBe('user:user-123');
  });

  it('tracks by user:<id> when AuthService validates a session token', async () => {
    const authService = {
      getTokenFromRequest: jest.fn().mockReturnValue('valid-token'),
      validateSession: jest.fn().mockResolvedValue({ id: 'user-456' }),
    } as unknown as AuthService;

    const guard = new TestableUserThrottlerGuard(
      [],
      mockStorage,
      mockReflector,
      authService,
    );

    const tracker = await guard.resolveTracker({
      ip: '198.51.100.1',
      headers: { cookie: 'stackhr_session=valid-token' },
    });

    expect(tracker).toBe('user:user-456');
  });

  it('falls back to ip:<ip> when session token is invalid (prevents spoofed token bypass)', async () => {
    const authService = {
      getTokenFromRequest: jest.fn().mockReturnValue('spoofed-random-token'),
      validateSession: jest.fn().mockResolvedValue(null),
    } as unknown as AuthService;

    const guard = new TestableUserThrottlerGuard(
      [],
      mockStorage,
      mockReflector,
      authService,
    );

    const tracker = await guard.resolveTracker({
      ip: '203.0.113.42',
    });

    expect(tracker).toBe('ip:203.0.113.42');
  });

  it('falls back to socket.remoteAddress when req.ip is absent', async () => {
    const guard = new TestableUserThrottlerGuard(
      [],
      mockStorage,
      mockReflector,
    );

    const tracker = await guard.resolveTracker({
      socket: { remoteAddress: '203.0.113.99' },
    });

    expect(tracker).toBe('ip:203.0.113.99');
  });
});

