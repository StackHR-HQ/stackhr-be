import { createHmac } from 'node:crypto';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { IncruitinWebhookGuard } from './incruitin-webhook.guard';

describe('IncruitinWebhookGuard', () => {
  let guard: IncruitinWebhookGuard;
  const originalPrimary = process.env.INCRUITIN_WEBHOOK_SECRET;
  const originalPrev = process.env.INCRUITIN_WEBHOOK_PREVIOUS_SECRET;

  beforeEach(() => {
    guard = new IncruitinWebhookGuard();
    process.env.INCRUITIN_WEBHOOK_SECRET = 'whsec_primary_test_secret_12345';
    delete process.env.INCRUITIN_WEBHOOK_PREVIOUS_SECRET;
  });

  afterAll(() => {
    if (originalPrimary === undefined)
      delete process.env.INCRUITIN_WEBHOOK_SECRET;
    else process.env.INCRUITIN_WEBHOOK_SECRET = originalPrimary;
    if (originalPrev === undefined)
      delete process.env.INCRUITIN_WEBHOOK_PREVIOUS_SECRET;
    else process.env.INCRUITIN_WEBHOOK_PREVIOUS_SECRET = originalPrev;
  });

  function sign(rawBody: string, timestamp: number, secret: string): string {
    return createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
  }

  function makeContext(rawBody: string, sigHeader?: string): ExecutionContext {
    const req = {
      rawBody: Buffer.from(rawBody, 'utf8'),
      body: JSON.parse(rawBody),
      header: (name: string) =>
        name.toLowerCase() === 'incruitin-signature' ? sigHeader : undefined,
    };
    return {
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
  }

  it('allows a validly signed webhook within the 300s window', () => {
    const body = JSON.stringify({ id: 'evt_1', type: 'ping' });
    const ts = Math.floor(Date.now() / 1000);
    const sig = sign(body, ts, 'whsec_primary_test_secret_12345');

    expect(guard.canActivate(makeContext(body, `t=${ts},v1=${sig}`))).toBe(
      true,
    );
  });

  it('accepts signatures signed with INCRUITIN_WEBHOOK_PREVIOUS_SECRET during 24h rotation', () => {
    process.env.INCRUITIN_WEBHOOK_PREVIOUS_SECRET = 'whsec_old_secret_67890';
    const body = JSON.stringify({ id: 'evt_2', type: 'candidate.hired' });
    const ts = Math.floor(Date.now() / 1000);
    const oldSig = sign(body, ts, 'whsec_old_secret_67890');

    expect(guard.canActivate(makeContext(body, `t=${ts},v1=${oldSig}`))).toBe(
      true,
    );
  });

  it('rejects webhooks with timestamp older than 300 seconds (replay protection)', () => {
    const body = JSON.stringify({ id: 'evt_old', type: 'ping' });
    const oldTs = Math.floor(Date.now() / 1000) - 400;
    const sig = sign(body, oldTs, 'whsec_primary_test_secret_12345');

    expect(() =>
      guard.canActivate(makeContext(body, `t=${oldTs},v1=${sig}`)),
    ).toThrow(UnauthorizedException);
  });

  it('rejects tampered payloads', () => {
    const originalBody = JSON.stringify({ id: 'evt_3', type: 'ping' });
    const tamperedBody = JSON.stringify({
      id: 'evt_3',
      type: 'candidate.hired',
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = sign(originalBody, ts, 'whsec_primary_test_secret_12345');

    expect(() =>
      guard.canActivate(makeContext(tamperedBody, `t=${ts},v1=${sig}`)),
    ).toThrow(UnauthorizedException);
  });

  it('fails closed when INCRUITIN_WEBHOOK_SECRET is unset', () => {
    delete process.env.INCRUITIN_WEBHOOK_SECRET;
    const body = JSON.stringify({ id: 'evt_4', type: 'ping' });

    expect(() => guard.canActivate(makeContext(body, 't=1,v1=abc'))).toThrow(
      UnauthorizedException,
    );
  });
});
