import { Injectable, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { Request } from 'express';
import { AuthService } from '../../auth/auth.service';
import type { AuthenticatedRequest } from '../../auth/auth.types';

/**
 * Rate-limit guard that tracks verified authenticated users by `user:<id>`
 * so coworkers behind a shared office NAT IP do not exhaust each other's
 * quota, while unauthenticated or invalid-token requests always fall back
 * to `ip:<realIp>` (using Express's `trust proxy` resolution).
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions()
    options: ThrottlerModuleOptions,
    @InjectThrottlerStorage()
    storageService: ThrottlerStorage,
    reflector: Reflector,
    @Optional() private readonly authService?: AuthService,
  ) {
    super(options, storageService, reflector);
  }

  protected override async getTracker(
    req: Record<string, unknown>,
  ): Promise<string> {
    const authReq = req as unknown as AuthenticatedRequest;

    if (authReq.user?.id) {
      return `user:${authReq.user.id}`;
    }

    // APP_GUARD runs before controller-level AuthGuard, so resolve a valid
    // session via AuthService (backed by its in-memory sessionCache).
    // Invalid or spoofed tokens fail validateSession and fall back to IP.
    if (this.authService) {
      const token = this.authService.getTokenFromRequest(authReq);
      if (token) {
        try {
          const user = await this.authService.validateSession(token);
          if (user?.id) {
            return `user:${user.id}`;
          }
        } catch {
          // Fall back to IP-based tracking if session lookup fails transiently.
        }
      }
    }

    const ip =
      (typeof req.ip === 'string' && req.ip) ||
      (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress ||
      'unknown';
    return `ip:${ip}`;
  }
}
