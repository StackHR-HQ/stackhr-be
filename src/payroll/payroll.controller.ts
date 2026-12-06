import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { RequireRoles, CurrentUser } from '../auth/auth.decorators';
import { USER_ROLES } from '../auth/auth.constants';
import type { AuthenticatedUser } from '../auth/auth.types';
import { PayrollService } from './payroll.service';
import { SetCompensationDto } from './dto/set-compensation.dto';
import { CreatePayrollRunDto } from './dto/create-payroll-run.dto';
import { FundingCheckDto } from './dto/funding-check.dto';
import { Idempotent } from '../common/idempotency/idempotency.decorator';
import { RequireEntitlement } from '../billing/require-entitlement.decorator';

const ADMIN_ROLES = [
  USER_ROLES.BUSINESS_OWNER,
  USER_ROLES.BUSINESS_ADMIN,
  USER_ROLES.HR_ADMIN,
];

@Controller('payroll')
@UseGuards(AuthGuard, RolesGuard)
export class PayrollController {
  constructor(private readonly payrollService: PayrollService) {}

  @Post('compensation')
  @RequireRoles(...ADMIN_ROLES)
  setCompensation(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SetCompensationDto,
  ) {
    return this.payrollService.setCompensation(user, dto);
  }

  @Get('compensation')
  @RequireRoles(...ADMIN_ROLES)
  getAllCompensations(@CurrentUser() user: AuthenticatedUser) {
    return this.payrollService.getAllCompensations(user);
  }

  @Get('compensation/:employeeId')
  getCompensationHistory(
    @CurrentUser() user: AuthenticatedUser,
    @Param('employeeId') employeeId: string,
  ) {
    return this.payrollService.getCompensationHistory(user, employeeId);
  }

  @Post('runs')
  @RequireRoles(...ADMIN_ROLES)
  @RequireEntitlement('payroll')
  createRun(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreatePayrollRunDto,
  ) {
    return this.payrollService.createRun(user, dto);
  }

  @Post('runs/:id/calculate')
  @RequireRoles(...ADMIN_ROLES)
  @RequireEntitlement('payroll')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  calculateRun(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') runId: string,
  ) {
    return this.payrollService.calculateRun(user, runId);
  }

  @Post('runs/:id/submit')
  @RequireRoles(...ADMIN_ROLES)
  @RequireEntitlement('payroll')
  submitRunForApproval(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') runId: string,
  ) {
    return this.payrollService.submitRunForApproval(user, runId);
  }

  @Post('runs/:id/funding-check')
  @RequireRoles(...ADMIN_ROLES)
  @RequireEntitlement('payroll')
  fundingCheck(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') runId: string,
    @Body() dto: FundingCheckDto,
  ) {
    return this.payrollService.fundingCheck(user, runId, dto);
  }

  @Post('runs/:id/execute')
  @RequireRoles(...ADMIN_ROLES)
  @Idempotent({ required: true })
  @RequireEntitlement('disbursement')
  executePayment(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') runId: string,
  ) {
    return this.payrollService.executePayment(user, runId);
  }

  @Post('runs/:id/reconcile')
  @RequireRoles(...ADMIN_ROLES)
  @RequireEntitlement('payroll')
  reconcileRun(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') runId: string,
  ) {
    return this.payrollService.reconcileRun(user, runId);
  }

  @Get('runs')
  @RequireRoles(...ADMIN_ROLES)
  getRuns(@CurrentUser() user: AuthenticatedUser) {
    return this.payrollService.getRuns(user);
  }

  @Get('runs/:id')
  @RequireRoles(...ADMIN_ROLES)
  getRunById(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') runId: string,
  ) {
    return this.payrollService.getRunById(user, runId);
  }

  @Get('runs/:id/audit-events')
  @RequireRoles(...ADMIN_ROLES)
  getRunAuditEvents(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') runId: string,
  ) {
    return this.payrollService.getRunAuditEvents(user, runId);
  }

  @Get('payslips')
  @RequireRoles(...ADMIN_ROLES)
  getPayslips(
    @CurrentUser() user: AuthenticatedUser,
    @Query('payrollRunId') payrollRunId?: string,
    @Query('employeeId') employeeId?: string,
  ) {
    return this.payrollService.getPayslips(user, { payrollRunId, employeeId });
  }
}
