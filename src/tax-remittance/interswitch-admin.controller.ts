import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { USER_ROLES } from '../auth/auth.constants';
import { CurrentUser, RequireRoles } from '../auth/auth.decorators';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthenticatedUser } from '../auth/auth.types';
import { RolesGuard } from '../auth/roles.guard';
import {
  UpsertInterswitchAlternateEmailDto,
  UpsertInterswitchRedirectUrlDto,
} from './dto/tax-remittance.dto';
import { UserThrottlerGuard } from './guards/user-throttler.guard';
import { TaxRemittanceService } from './tax-remittance.service';

@Controller('stackhr-admin/interswitch')
@UseGuards(AuthGuard, RolesGuard, UserThrottlerGuard)
@RequireRoles(USER_ROLES.STACKHR_ADMIN)
@Throttle({ default: { ttl: 60000, limit: 3 } })
export class InterswitchAdminController {
  constructor(private readonly taxRemittanceService: TaxRemittanceService) {}

  @Post('client/generate-id')
  generateClientId(@CurrentUser() user: AuthenticatedUser) {
    return this.taxRemittanceService.adminGenerateClientId(user);
  }

  @Post('client/redirect-url')
  @HttpCode(HttpStatus.OK)
  upsertRedirectUrl(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpsertInterswitchRedirectUrlDto,
  ) {
    return this.taxRemittanceService.adminUpsertRedirectUrl(user, dto);
  }

  @Post('client/alternate-email')
  @HttpCode(HttpStatus.OK)
  upsertAlternateEmail(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpsertInterswitchAlternateEmailDto,
  ) {
    return this.taxRemittanceService.adminUpsertAlternateEmail(user, dto);
  }

  @Get('client')
  @Throttle({ default: { ttl: 60000, limit: 15 } })
  getClientRecord(@Query('uniqueClientId') uniqueClientId?: string) {
    return this.taxRemittanceService.adminGetClientRecord(uniqueClientId);
  }
}

