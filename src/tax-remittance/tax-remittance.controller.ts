import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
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
import { RequireEntitlement } from '../billing/require-entitlement.decorator';
import { Idempotent } from '../common/idempotency/idempotency.decorator';
import {
  BillerIdParamDto,
  BillersQueryDto,
  ConfirmTaxRemittanceDto,
  CreatePayrollTaxRemittanceDto,
  CreateStandaloneTaxRemittanceDto,
  FailTaxRemittanceDto,
  ListTaxRemittancesQueryDto,
  RecordTaxCallbackDto,
  UpdateTaxConfigDto,
} from './dto/tax-remittance.dto';
import { TaxRemittanceService } from './tax-remittance.service';

const TAX_ADMIN_ROLES = [
  USER_ROLES.BUSINESS_OWNER,
  USER_ROLES.BUSINESS_ADMIN,
  USER_ROLES.HR_ADMIN,
];

@Controller('tax-remittance')
@UseGuards(AuthGuard, RolesGuard)
@RequireRoles(...TAX_ADMIN_ROLES)
export class TaxRemittanceController {
  constructor(private readonly taxRemittanceService: TaxRemittanceService) {}

  @Get('categories')
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  getTaxCategories() {
    return this.taxRemittanceService.getTaxCategories();
  }

  @Get('billers')
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  getBillers(@Query() query: BillersQueryDto) {
    return this.taxRemittanceService.getBillers(query.subCategoryId);
  }

  @Get('billers/:billerId/payment-items')
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  getPaymentItems(@Param() params: BillerIdParamDto) {
    return this.taxRemittanceService.getPaymentItems(params.billerId);
  }

  @Get('config')
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  getConfig(@CurrentUser() user: AuthenticatedUser) {
    return this.taxRemittanceService.getConfig(user);
  }

  @Patch('config')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  updateConfig(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateTaxConfigDto,
  ) {
    return this.taxRemittanceService.updateConfig(user, dto);
  }

  @Post('remittances/from-payroll/:payrollRunId')
  @RequireEntitlement('payeRemittance')
  @Idempotent({ required: true })
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  createFromPayroll(
    @CurrentUser() user: AuthenticatedUser,
    @Param('payrollRunId') payrollRunId: string,
    @Body() dto: CreatePayrollTaxRemittanceDto,
  ) {
    return this.taxRemittanceService.createFromPayroll(user, payrollRunId, dto);
  }

  @Post('remittances')
  @RequireEntitlement('payeRemittance')
  @Idempotent({ required: true })
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  createStandalone(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateStandaloneTaxRemittanceDto,
  ) {
    return this.taxRemittanceService.createStandalone(user, dto);
  }

  @Get('remittances')
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  listRemittances(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListTaxRemittancesQueryDto,
  ) {
    return this.taxRemittanceService.listRemittances(user, query);
  }

  @Get('remittances/:id')
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  getRemittance(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.taxRemittanceService.getRemittance(user, id);
  }

  @Post('remittances/:id/callback')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  recordCallback(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: RecordTaxCallbackDto,
  ) {
    return this.taxRemittanceService.recordCallback(user, id, dto);
  }

  @Post('remittances/:id/confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  confirmRemittance(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: ConfirmTaxRemittanceDto,
  ) {
    return this.taxRemittanceService.confirmRemittance(user, id, dto);
  }

  @Post('remittances/:id/fail')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  markFailed(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: FailTaxRemittanceDto,
  ) {
    return this.taxRemittanceService.markFailed(user, id, dto);
  }

  @Patch('remittances/:id/cancel')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  cancelRemittance(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.taxRemittanceService.cancelRemittance(user, id);
  }
}
