import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { IncruitinEventEnvelope } from '../incruitin/incruitin.types';
import { IncruitinWebhookEnvelopeDto } from './dto/incruitin-webhook.dto';
import { IncruitinWebhookGuard } from './incruitin-webhook.guard';
import { IncruitinWebhookService } from './incruitin-webhook.service';

@Controller('hiring/webhooks')
export class IncruitinWebhookController {
  constructor(private readonly webhookService: IncruitinWebhookService) {}

  /**
   * Public server-to-server webhook endpoint for Incruitin Partner API v1.
   * Authenticated via HMAC-SHA256 (`Incruitin-Signature` header).
   * Uses `forbidNonWhitelisted: false` to honor Incruitin's forward-compatible
   * v1 schema contract (unknown fields added in future v1 updates are ignored).
   * Returns 200 OK within <1s (Incruitin requires 2xx within 10s).
   */
  @Post('incruitin')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 300 } })
  @UseGuards(IncruitinWebhookGuard)
  async handleWebhook(
    @Body(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: false,
        transform: true,
      }),
    )
    dto: IncruitinWebhookEnvelopeDto,
  ) {
    const envelope: IncruitinEventEnvelope = {
      id: dto.id,
      type: dto.type,
      api_version: dto.api_version ?? 'v1',
      occurred_at: dto.occurred_at ?? new Date().toISOString(),
      created_at: dto.created_at,
      account_id: dto.account_id,
      external_org_id: dto.external_org_id,
      subject: dto.subject,
      data: dto.data ?? {},
    };
    return this.webhookService.processEvent(envelope);
  }
}
