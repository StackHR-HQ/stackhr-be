import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * TSEC-09: Per-user rate-limiting guard for authenticated Tax Remittance endpoints.
 * Keys rate limits by authenticated `user.id` (falling back to IP if unauthenticated)
 * so multiple employees behind a shared corporate NAT are not unfairly throttled,
 * while individual abusive accounts are capped. Rate-limit metadata is emitted in
 * standard HTTP headers (X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset,
 * Retry-After) rather than JSON response payloads.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, any>): Promise<string> {
    const userId: unknown = req?.user?.id;
    if (typeof userId === 'string' && userId.trim()) {
      return Promise.resolve(`user:${userId.trim()}`);
    }
    const ips = req?.ips as string[] | undefined;
    const ip = req?.ip as string | undefined;
    return Promise.resolve(ips?.length ? ips[0] : (ip ?? 'unknown'));
  }
}
