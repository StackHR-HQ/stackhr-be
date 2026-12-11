import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

function extractSessionToken(req: Record<string, any>): string | null {
  const authHeader = req?.headers?.authorization as string | undefined;
  if (
    typeof authHeader === 'string' &&
    authHeader.trimStart().toLowerCase().startsWith('bearer ')
  ) {
    const token = authHeader.trimStart().slice(7).trim();
    if (token) return token;
  }

  const cookieHeader = req?.headers?.cookie as string | undefined;
  if (typeof cookieHeader === 'string' && cookieHeader.trim()) {
    for (const part of cookieHeader.split(';')) {
      const [rawKey, ...rest] = part.split('=');
      const key = rawKey?.trim();
      if (
        key === 'better-auth.session_token' ||
        key === '__Secure-better-auth.session_token' ||
        key === 'stackhr_session'
      ) {
        const val = rest.join('=').trim();
        if (val) return val;
      }
    }
  }

  return null;
}

/**
 * Global rate-limiting guard that keys authenticated requests per user/session
 * (using `req.user.id` when available, or a SHA-256 digest of the Bearer/session
 * token since global APP_GUARD runs before controller-level AuthGuard), falling
 * back to IP only for unauthenticated endpoints. Emits standard HTTP headers
 * (X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After).
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, any>): Promise<string> {
    const userId: unknown = req?.user?.id;
    if (typeof userId === 'string' && userId.trim()) {
      return Promise.resolve(`user:${userId.trim()}`);
    }

    const token = extractSessionToken(req);
    if (token) {
      const digest = createHash('sha256')
        .update(token)
        .digest('hex')
        .slice(0, 24);
      return Promise.resolve(`session:${digest}`);
    }

    const ips = req?.ips as string[] | undefined;
    const ip = req?.ip as string | undefined;
    return Promise.resolve(ips?.length ? ips[0] : (ip ?? 'unknown'));
  }
}
