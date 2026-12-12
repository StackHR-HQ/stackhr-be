import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { IncruitinWebhookController } from './incruitin-webhook.controller';
import { IncruitinWebhookGuard } from './incruitin-webhook.guard';
import { IncruitinWebhookService } from './incruitin-webhook.service';

describe('IncruitinWebhookController (with global ValidationPipe)', () => {
  let app: INestApplication;
  const processEvent = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [IncruitinWebhookController],
      providers: [
        {
          provide: IncruitinWebhookService,
          useValue: { processEvent },
        },
      ],
    })
      .overrideGuard(IncruitinWebhookGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    processEvent.mockReset().mockResolvedValue({
      received: true,
      status: 'PROCESSED',
      eventId: 'evt_1',
    });
  });

  it('accepts standard v1 webhook envelope with global forbidNonWhitelisted pipe active', async () => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];
    await request(server)
      .post('/hiring/webhooks/incruitin')
      .send({
        id: 'evt_1',
        type: 'ping',
        api_version: 'v1',
        account_id: 'inc-acct-1',
        data: {},
      })
      .expect(200);

    expect(processEvent).toHaveBeenCalledTimes(1);
  });

  it('ignores forward-compatible unknown top-level and nested subject fields (returns 200)', async () => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];
    await request(server)
      .post('/hiring/webhooks/incruitin')
      .send({
        id: 'evt_additive_1',
        type: 'candidate.hired',
        api_version: 'v1',
        account_id: 'inc-acct-1',
        trace_id: 'trc_future_field_123',
        subject: {
          type: 'candidate',
          id: 'cand_1',
          sequence: 3,
          account_id: 'inc-acct-1',
        },
        data: { hire_id: 'hire_1', future_nested_flag: true },
      })
      .expect(200);

    expect(processEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'evt_additive_1',
        type: 'candidate.hired',
      }),
    );
  });

  it('rejects malformed envelopes missing required fields with 400', async () => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];
    await request(server)
      .post('/hiring/webhooks/incruitin')
      .send({
        id: 'evt_bad_1',
        account_id: 'inc-acct-1',
      })
      .expect(400);

    expect(processEvent).not.toHaveBeenCalled();
  });
});
