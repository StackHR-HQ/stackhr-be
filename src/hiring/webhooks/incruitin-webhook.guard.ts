import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';

const MAX_TIMESTAMP_DRIFT_SECONDS = 300;

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

/**
 * Verifies Incruitin webhook requests per Integration Guide §6:
 * - Header: `Incruitin-Signature: t=<unix>,v1=<hex>[,v1=<hex2>]`
 * - Rejects timestamps more than 300 seconds away from server clock.
 * - Recomputes hex HMAC-SHA256 of `<t>.<rawBody>` and compares in constant time.
 * - Accepts primary or previous signing secret during 24h secret rotation.
 */
@Injectable()
export class IncruitinWebhookGuard implements CanActivate {
  private readonly logger = new Logger(IncruitinWebhookGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RawBodyRequest>();
    const secrets = this.getActiveSecrets();

    if (secrets.length === 0) {
      this.logger.error('INCRUITIN_WEBHOOK_SECRET is not configured');
      throw new UnauthorizedException(
        'Webhook signature verification unavailable',
      );
    }

    const sigHeader = req.header('incruitin-signature');
    if (!sigHeader) {
      this.logger.warn(
        'Incoming Incruitin webhook missing Incruitin-Signature',
      );
      throw new UnauthorizedException('Missing Incruitin-Signature header');
    }

    const parsed = this.parseSignatureHeader(sigHeader);
    if (!parsed) {
      this.logger.warn(
        'Incoming Incruitin webhook has malformed signature header',
      );
      throw new UnauthorizedException('Malformed Incruitin-Signature header');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - parsed.timestamp) > MAX_TIMESTAMP_DRIFT_SECONDS) {
      this.logger.warn(
        `Incoming Incruitin webhook rejected: timestamp drift ${nowSeconds - parsed.timestamp}s exceeds ${MAX_TIMESTAMP_DRIFT_SECONDS}s`,
      );
      throw new UnauthorizedException(
        'Webhook timestamp outside tolerance window',
      );
    }

    const rawBody =
      req.rawBody ??
      Buffer.from(
        typeof req.body === 'string'
          ? req.body
          : JSON.stringify(req.body ?? {}),
        'utf8',
      );

    const signedPayload = Buffer.concat([
      Buffer.from(`${parsed.timestamp}.`, 'utf8'),
      rawBody,
    ]);

    for (const secret of secrets) {
      const expectedHex = createHmac('sha256', secret)
        .update(signedPayload)
        .digest('hex');
      const expectedBuf = Buffer.from(expectedHex, 'utf8');

      for (const candidateHex of parsed.v1Signatures) {
        const candidateBuf = Buffer.from(candidateHex.toLowerCase(), 'utf8');
        if (
          candidateBuf.length === expectedBuf.length &&
          timingSafeEqual(candidateBuf, expectedBuf)
        ) {
          return true;
        }
      }
    }

    this.logger.warn('Incoming Incruitin webhook rejected: invalid signature');
    throw new UnauthorizedException('Invalid Incruitin webhook signature');
  }

  private getActiveSecrets(): string[] {
    const secrets: string[] = [];
    const primary = process.env.INCRUITIN_WEBHOOK_SECRET?.trim();
    const previous = process.env.INCRUITIN_WEBHOOK_PREVIOUS_SECRET?.trim();
    if (primary) secrets.push(primary);
    if (previous) secrets.push(previous);
    return secrets;
  }

  private parseSignatureHeader(
    header: string,
  ): { timestamp: number; v1Signatures: string[] } | null {
    let timestamp: number | null = null;
    const v1Signatures: string[] = [];

    for (const rawPart of header.split(',')) {
      const part = rawPart.trim();
      const eqIdx = part.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = part.slice(0, eqIdx).trim();
      const value = part.slice(eqIdx + 1).trim();

      if (key === 't') {
        const num = Number(value);
        if (Number.isInteger(num) && num > 0) {
          timestamp = num;
        }
      } else if (key === 'v1' && /^[0-9a-fA-F]{64}$/.test(value)) {
        v1Signatures.push(value);
      }
    }

    if (timestamp === null || v1Signatures.length === 0) {
      return null;
    }

    return { timestamp, v1Signatures };
  }
}
