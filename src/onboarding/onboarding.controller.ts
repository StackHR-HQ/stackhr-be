import {
  Body,
  BadRequestException,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser, RequireRoles } from '../auth/auth.decorators';
import { USER_ROLES } from '../auth/auth.constants';
import { RolesGuard } from '../auth/roles.guard';
import type {
  AuthenticatedRequest,
  AuthenticatedUser,
} from '../auth/auth.types';
import { OnboardingService } from './onboarding.service';
import type { CompanyInfoInput, EmployeeInput } from './onboarding.service';
import { UpdateCompanyDto } from './dto/update-company.dto';
import { AddEmployeeDto } from './dto/add-employee.dto';
import { CompleteOnboardingDto } from './dto/complete-onboarding.dto';
import { ImportEmployeesDto } from './dto/import-employees.dto';
import {
  AssignChecklistDto,
  CreateOnboardingTemplateDto,
  UpdateChecklistTaskDto,
} from './dto/create-template.dto';

const BUSINESS_ADMIN_ROLES = [
  USER_ROLES.BUSINESS_OWNER,
  USER_ROLES.BUSINESS_ADMIN,
  USER_ROLES.HR_ADMIN,
];

@Controller('onboarding')
@UseGuards(AuthGuard, RolesGuard)
export class OnboardingController {
  constructor(private readonly onboardingService: OnboardingService) {}

  @Get('status')
  getStatus(@Req() request: AuthenticatedRequest) {
    return this.onboardingService.getStatus(request.user!);
  }

  @Get('company')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  getCompany(@CurrentUser() user: AuthenticatedUser) {
    return this.onboardingService.getCompanyInfo(user);
  }

  @Patch('company')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  updateCompany(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateCompanyDto,
  ) {
    return this.onboardingService.updateCompanyInfo(
      user,
      this.companyInput(dto),
    );
  }

  @Post('complete')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  complete(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CompleteOnboardingDto,
  ) {
    if (
      !dto?.companyInfo ||
      typeof dto.companyInfo !== 'object' ||
      Array.isArray(dto.companyInfo)
    ) {
      throw new BadRequestException('companyInfo must be an object');
    }
    if (!Array.isArray(dto.employees)) {
      throw new BadRequestException('employees must be an array');
    }
    const employees = dto.employees.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new BadRequestException('employee must be an object');
      }
      return this.employeeInput(row);
    });
    return this.onboardingService.complete(
      user,
      this.companyInput(dto.companyInfo),
      employees,
    );
  }

  @Post('employees')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  addEmployee(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AddEmployeeDto,
  ) {
    return this.onboardingService.addEmployee(user, this.employeeInput(dto));
  }

  @Post('employees/import')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  importEmployees(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ImportEmployeesDto,
  ) {
    return this.onboardingService.importEmployees(user, dto.csv);
  }

  @Get('templates')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  listTemplates(@CurrentUser() user: AuthenticatedUser) {
    return this.onboardingService.listTemplates(user);
  }

  @Post('templates')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  saveTemplate(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateOnboardingTemplateDto,
  ) {
    return this.onboardingService.saveTemplate(user, dto);
  }

  @Get('checklists')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  listChecklists(@CurrentUser() user: AuthenticatedUser) {
    return this.onboardingService.listChecklists(user);
  }

  @Get('checklists/:employeeId')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  getEmployeeChecklist(
    @CurrentUser() user: AuthenticatedUser,
    @Param('employeeId') employeeId: string,
  ) {
    return this.onboardingService.getEmployeeChecklist(user, employeeId);
  }

  @Post('checklists')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  assignChecklist(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AssignChecklistDto,
  ) {
    if (!dto.employeeId) {
      throw new BadRequestException('employeeId is required');
    }
    return this.onboardingService.assignChecklist(
      user,
      dto.employeeId,
      dto.templateId,
    );
  }

  @Post('checklists/:employeeId/assign')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  assignChecklistForEmployee(
    @CurrentUser() user: AuthenticatedUser,
    @Param('employeeId') employeeId: string,
    @Body() dto: AssignChecklistDto,
  ) {
    return this.onboardingService.assignChecklist(
      user,
      employeeId,
      dto.templateId,
    );
  }

  @Patch('checklists/:employeeId/tasks/:taskId')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  updateChecklistTask(
    @CurrentUser() user: AuthenticatedUser,
    @Param('employeeId') employeeId: string,
    @Param('taskId') taskId: string,
    @Body() dto: UpdateChecklistTaskDto,
  ) {
    return this.onboardingService.updateChecklistTask(
      user,
      employeeId,
      taskId,
      dto.completed,
    );
  }

  @Patch('checklists/:employeeId/items/:itemId')
  @RequireRoles(...BUSINESS_ADMIN_ROLES)
  updateChecklistItem(
    @CurrentUser() user: AuthenticatedUser,
    @Param('employeeId') employeeId: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateChecklistTaskDto,
  ) {
    return this.onboardingService.updateChecklistTask(
      user,
      employeeId,
      itemId,
      dto.completed,
    );
  }

  private companyInput(body: Partial<UpdateCompanyDto>): CompanyInfoInput {
    return {
      companyName: String(body.companyName ?? body.name ?? ''),
      industry: String(body.industry ?? ''),
      companySize: String(body.companySize ?? ''),
      currency: body.currency ?? undefined,
      payrollFrequency: body.payrollFrequency ?? undefined,
      taxId: body.taxId ?? undefined,
      logo: body.logo ?? undefined,
      logoDataUrl: body.logoDataUrl ?? undefined,
    };
  }

  private employeeInput(body: Partial<AddEmployeeDto>): EmployeeInput {
    return {
      id: body.id ?? undefined,
      fullName: String(body.fullName ?? ''),
      email: String(body.email ?? ''),
      department: String(body.department ?? ''),
      jobTitle: String(body.jobTitle ?? ''),
      employmentType: String(body.employmentType ?? ''),
      salary: Number(body.salary ?? 0),
      startDate: String(body.startDate ?? ''),
      managerId: body.managerId ?? undefined,
      managerName: body.managerName ?? body.manager ?? undefined,
      managerEmail: body.managerEmail ?? undefined,
    };
  }
}
