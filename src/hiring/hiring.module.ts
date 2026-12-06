import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PeopleModule } from '../people/people.module';
import { HiringController } from './hiring.controller';
import { HiringService } from './hiring.service';
import { HiringSyncSchedulerService } from './hiring-sync-scheduler.service';
import { IncruitinClient } from './incruitin/incruitin.client';
import { IncruitinWebhookController } from './webhooks/incruitin-webhook.controller';
import { IncruitinWebhookGuard } from './webhooks/incruitin-webhook.guard';
import { IncruitinWebhookService } from './webhooks/incruitin-webhook.service';

@Module({
  imports: [AuthModule, PeopleModule],
  controllers: [HiringController, IncruitinWebhookController],
  providers: [
    IncruitinClient,
    IncruitinWebhookGuard,
    IncruitinWebhookService,
    HiringService,
    HiringSyncSchedulerService,
  ],
  exports: [HiringService, IncruitinClient],
})
export class HiringModule {}
