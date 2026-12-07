import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { InterswitchAdminController } from './interswitch-admin.controller';
import { InterswitchClient } from './interswitch/interswitch.client';
import { TaxRemittanceController } from './tax-remittance.controller';
import { TaxRemittanceService } from './tax-remittance.service';

@Module({
  imports: [BillingModule],
  controllers: [TaxRemittanceController, InterswitchAdminController],
  providers: [InterswitchClient, TaxRemittanceService],
  exports: [TaxRemittanceService],
})
export class TaxRemittanceModule {}

