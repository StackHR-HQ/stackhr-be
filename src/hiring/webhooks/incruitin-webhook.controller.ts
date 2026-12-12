import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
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
   *
   * Typed as `Record<string, unknown>` so NestJS's global `ValidationPipe`
   * (`forbidNonWhitelisted: true`) skips the `Object` metatype, and we validate
   * explicitly with `forbidNonWhitelisted: false` to honor Incruitin's
   * forward-compatible v1 schema contract (unknown additive fields are ignored).
   * Returns 200 OK within <1s (Incruitin requires 2xx within 10s).
   */
  @Post('incruitin')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 300 } })
  @UseGuards(IncruitinWebhookGuard)
  async handleWebhook(@Body() body: Record<string, unknown>) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('Webhook payload must be a JSON object');
    }

    const dto = plainToInstance(IncruitinWebhookEnvelopeDto, body);
    const errors = await validate(dto, {
      whitelist: false,
      forbidNonWhitelisted: false,
    });
    if (errors.length > 0) {
      const messages = errors.flatMap((err) =>
        Object.values(err.constraints ?? {}),
      );
      throw new BadRequestException(
        messages.length > 0 ? messages : 'Invalid Incruitin webhook payload',
      );
    }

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
