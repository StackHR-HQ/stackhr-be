import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { USER_ROLES } from '../auth/auth.constants';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';
import { OffboardEmployeeDto } from './dto/offboard-employee.dto';
import { EmployeeQueryDto } from './dto/employee-query.dto';
import { ReassignManagerDto } from './dto/reassign-manager.dto';
import {
  getOrgPrefix,
  computeNextEmployeeNumber,
} from '../common/utils/employee-number.util';
import { EntitlementsService } from '../billing/entitlements.service';
import { SEAT_HOLDING_STATUSES } from '../billing/billing-catalog';

@Injectable()
export class EmployeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  private checkOrgContext(user: AuthenticatedUser): string {
    if (!user.organizationId) {
      throw new BadRequestException(
        'An active organization context is required',
      );
    }
    return user.organizationId;
  }

  private async validateNoManagerCycle(
    employeeId: string,
    targetManagerId: string,
  ): Promise<void> {
    let currentId: string | null = targetManagerId;
    const visited = new Set<string>();

    while (currentId) {
      if (currentId === employeeId) {
        throw new BadRequestException(
          'Circular manager hierarchy relationship detected',
        );
      }
      if (visited.has(currentId)) {
        break;
      }
      visited.add(currentId);

      const managerObj: { managerId: string | null } | null =
        await this.prisma.employee.findFirst({
          where: { id: currentId },
          select: { managerId: true },
        });

      currentId = managerObj?.managerId ?? null;
    }
  }

  async createEmployee(user: AuthenticatedUser, dto: CreateEmployeeDto) {
    const orgId = this.checkOrgContext(user);
    await this.entitlements.assertCanAddEmployees(orgId, 1);

    const existing = await this.prisma.employee.findFirst({
      where: { email: dto.email },
    });
    if (existing) {
      throw new ConflictException(
        'An employee with this email already exists in the organization',
      );
    }

    if (dto.managerId) {
      const manager = await this.prisma.employee.findFirst({
        where: { id: dto.managerId },
      });
      if (!manager) {
        throw new NotFoundException('Specified manager not found');
      }
    }

    let employeeNumber = dto.employeeNumber;
    if (employeeNumber) {
      const existingWithNum = await this.prisma.employee.findFirst({
        where: { organizationId: orgId, employeeNumber },
      });
      if (existingWithNum) {
        throw new ConflictException(
          `Employee number "${employeeNumber}" is already in use in this organization`,
        );
      }
    } else {
      const org = await this.prisma.organization.findUnique({
        where: { id: orgId },
        select: { slug: true, name: true },
      });
      const prefix = getOrgPrefix(org);

      const existingEmployees = await this.prisma.employee.findMany({
        where: { organizationId: orgId, employeeNumber: { not: null } },
        select: { employeeNumber: true },
      });
      employeeNumber = computeNextEmployeeNumber(prefix, existingEmployees);
    }

    const employee = await this.prisma.employee.create({
      data: {
        id: randomUUID(),
        organizationId: orgId,
        fullName: dto.fullName,
        email: dto.email,
        department: dto.department,
        jobTitle: dto.jobTitle,
        employmentType: dto.employmentType,
        salaryAmount: dto.salaryAmount,
        annualSalaryMinor: BigInt((dto.salaryAmount ?? 0) * 1200),
        startDate: new Date(dto.startDate),
        managerId: dto.managerId ?? null,
        employeeNumber,
        status: 'ACTIVE',
        pensionProvider: dto.pensionProvider ?? null,
        pfaCode: dto.pfaCode ?? null,
        pensionRsaNumber: dto.pensionRsaNumber ?? null,
      },
    });

    if (dto.salaryAmount && dto.salaryAmount > 0) {
      await this.prisma.compensationRecord.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          employeeId: employee.id,
          effectiveFrom: employee.startDate,
          basicSalary: dto.salaryAmount * 100,
          housingAllowance: 0,
          transportAllowance: 0,
          otherAllowances: 0,
          currency: 'NGN',
          paymentFrequency: 'MONTHLY',
        },
      });

      await this.prisma.compensationHistory.create({
        data: {
          organizationId: orgId,
          employeeId: employee.id,
          annualSalaryMinor: BigInt(dto.salaryAmount * 1200),
          currency: 'NGN',
          payFrequency: 'MONTHLY',
          effectiveDate: employee.startDate,
          changedByUserId: user.id,
        },
      });
    }

    // Automatically allocate leave balances for existing leave types in organization
    const existingLeaveTypes = this.prisma.leaveType
      ? await this.prisma.leaveType.findMany({
          where: { organizationId: orgId },
        })
      : [];
    if (existingLeaveTypes.length > 0 && this.prisma.leaveBalance) {
      const currentYear = new Date().getUTCFullYear();
      for (const lt of existingLeaveTypes) {
        const days = lt.daysPerYear ?? lt.defaultDays ?? 20;
        await this.prisma.leaveBalance
          .create({
            data: {
              id: randomUUID(),
              organizationId: orgId,
              employeeId: employee.id,
              leaveTypeId: lt.id,
              year: currentYear,
              allocatedDays: days,
              totalDays: days,
              usedDays: 0,
              pendingDays: 0,
              remainingDays: days,
            },
          })
          .catch(() => undefined);
      }
    }

    return { employee };
  }

  async findAll(user: AuthenticatedUser, query: EmployeeQueryDto) {
    this.checkOrgContext(user);
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? query.limit : 10;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.department) {
      where.department = query.department;
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.search) {
      where.OR = [
        { fullName: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
        { jobTitle: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [employees, total] = await Promise.all([
      this.prisma.employee.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          manager: {
            select: {
              id: true,
              fullName: true,
              email: true,
              jobTitle: true,
            },
          },
        },
      }),
      this.prisma.employee.count({ where }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      data: employees.map((emp) => {
        const copy = { ...emp };
        delete (copy as any).invitationToken;
        return copy;
      }),
      meta: {
        total,
        page,
        limit,
        totalPages,
      },
    };
  }

  async findOne(user: AuthenticatedUser, id: string) {
    this.checkOrgContext(user);
    const employee = await this.prisma.employee.findFirst({
      where: { id },
      include: {
        manager: {
          select: {
            id: true,
            fullName: true,
            email: true,
            jobTitle: true,
          },
        },
        directReports: {
          select: {
            id: true,
            fullName: true,
            email: true,
            jobTitle: true,
            status: true,
          },
        },
      },
    });

    if (!employee) {
      throw new NotFoundException(`Employee with ID "${id}" not found`);
    }

    const safeEmployee = { ...employee };
    delete (safeEmployee as any).invitationToken;
    return { employee: safeEmployee };
  }

  async updateEmployee(
    user: AuthenticatedUser,
    id: string,
    dto: UpdateEmployeeDto,
  ) {
    const orgId = this.checkOrgContext(user);
    const employee = await this.prisma.employee.findFirst({
      where: { id },
    });

    if (!employee) {
      throw new NotFoundException(`Employee with ID "${id}" not found`);
    }

    if (dto.managerId) {
      if (dto.managerId === id) {
        throw new BadRequestException(
          'An employee cannot be their own manager',
        );
      }
      const manager = await this.prisma.employee.findFirst({
        where: { id: dto.managerId },
      });
      if (!manager) {
        throw new NotFoundException('Specified manager not found');
      }
      await this.validateNoManagerCycle(id, dto.managerId);
    }

    if (dto.email && dto.email !== employee.email) {
      const existing = await this.prisma.employee.findFirst({
        where: { email: dto.email },
      });
      if (existing) {
        throw new ConflictException(
          'An employee with this email already exists',
        );
      }
    }

    if (dto.employeeNumber) {
      const duplicate = await this.prisma.employee.findFirst({
        where: {
          organizationId: orgId,
          employeeNumber: dto.employeeNumber,
          id: { not: id },
        },
      });
      if (duplicate) {
        throw new ConflictException(
          `Employee number "${dto.employeeNumber}" is already in use in this organization`,
        );
      }
    }

    if (
      dto.status &&
      SEAT_HOLDING_STATUSES.includes(dto.status) &&
      !SEAT_HOLDING_STATUSES.includes(employee.status)
    ) {
      await this.entitlements.assertCanAddEmployees(orgId, 1);
    }

    const updated = await this.prisma.employee.update({
      where: { id },
      data: {
        ...(dto.fullName && { fullName: dto.fullName }),
        ...(dto.email && { email: dto.email }),
        ...(dto.department && { department: dto.department }),
        ...(dto.jobTitle && { jobTitle: dto.jobTitle }),
        ...(dto.employmentType && { employmentType: dto.employmentType }),
        ...(dto.salaryAmount !== undefined && {
          salaryAmount: dto.salaryAmount,
        }),
        ...(dto.startDate && { startDate: new Date(dto.startDate) }),
        ...(dto.managerId !== undefined && { managerId: dto.managerId }),
        ...(dto.status && { status: dto.status }),
        ...(dto.employeeNumber !== undefined && {
          employeeNumber: dto.employeeNumber,
        }),
        ...(dto.pensionProvider !== undefined && {
          pensionProvider: dto.pensionProvider,
        }),
        ...(dto.pfaCode !== undefined && {
          pfaCode: dto.pfaCode,
        }),
        ...(dto.pensionRsaNumber !== undefined && {
          pensionRsaNumber: dto.pensionRsaNumber,
        }),
      },
    });

    if (dto.managerId !== undefined && dto.managerId !== employee.managerId) {
      this.eventEmitter?.emit('organization.structure.changed', {
        organizationId: orgId,
      });
    }

    return { employee: updated };
  }

  async reassignManager(
    user: AuthenticatedUser,
    employeeId: string,
    dto: ReassignManagerDto,
  ) {
    this.checkOrgContext(user);

    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId },
    });
    if (!employee) {
      throw new NotFoundException(`Employee with ID "${employeeId}" not found`);
    }

    const newManagerId = dto.managerId ?? null;

    if (newManagerId) {
      if (newManagerId === employeeId) {
        throw new BadRequestException(
          'An employee cannot be their own manager',
        );
      }
      const manager = await this.prisma.employee.findFirst({
        where: { id: newManagerId },
      });
      if (!manager) {
        throw new NotFoundException(
          `Manager with ID "${newManagerId}" not found`,
        );
      }
      await this.validateNoManagerCycle(employeeId, newManagerId);
    }

    const updated = await this.prisma.employee.update({
      where: { id: employeeId },
      data: {
        managerId: newManagerId,
      },
      include: {
        manager: {
          select: {
            id: true,
            fullName: true,
            email: true,
            jobTitle: true,
          },
        },
      },
    });

    if (newManagerId !== employee.managerId && user.organizationId) {
      this.eventEmitter?.emit('organization.structure.changed', {
        organizationId: user.organizationId,
      });
    }

    return {
      message: 'Manager reassigned successfully',
      employee: updated,
    };
  }

  async listManagers(user: AuthenticatedUser) {
    this.checkOrgContext(user);

    const [allEmployees, managerMembers] = await Promise.all([
      this.prisma.employee.findMany({
        orderBy: { fullName: 'asc' },
        select: {
          id: true,
          userId: true,
          fullName: true,
          email: true,
          department: true,
          jobTitle: true,
          status: true,
          managerId: true,
        },
      }),
      this.prisma.tenantClient.member.findMany({
        where: { role: USER_ROLES.MANAGER },
        select: { userId: true },
      }),
    ]);

    const managerUserIds = new Set(
      (managerMembers as { userId: string }[]).map((m) => m.userId),
    );
    const reportsByManager = new Map<string, typeof allEmployees>();

    for (const emp of allEmployees) {
      if (emp.managerId) {
        const list = reportsByManager.get(emp.managerId) ?? [];
        list.push(emp);
        reportsByManager.set(emp.managerId, list);
      }
    }

    const managers = allEmployees
      .filter(
        (emp) =>
          reportsByManager.has(emp.id) ||
          (emp.userId ? managerUserIds.has(emp.userId) : false),
      )
      .map((emp) => {
        const directReports = (reportsByManager.get(emp.id) ?? []).map((r) => ({
          id: r.id,
          fullName: r.fullName,
          email: r.email,
          department: r.department,
          jobTitle: r.jobTitle,
          status: r.status,
        }));
        return {
          id: emp.id,
          userId: emp.userId,
          fullName: emp.fullName,
          email: emp.email,
          department: emp.department,
          jobTitle: emp.jobTitle,
          status: emp.status,
          isManagerRole: emp.userId ? managerUserIds.has(emp.userId) : false,
          directReportsCount: directReports.length,
          directReports,
        };
      });

    return { managers };
  }

  async getHierarchyTree(user: AuthenticatedUser) {
    this.checkOrgContext(user);

    const allEmployees = await this.prisma.employee.findMany({
      orderBy: { fullName: 'asc' },
      select: {
        id: true,
        fullName: true,
        email: true,
        department: true,
        jobTitle: true,
        status: true,
        managerId: true,
      },
    });

    const empMap = new Map<string, any>();
    allEmployees.forEach((emp) => {
      empMap.set(emp.id, { ...emp, directReports: [] });
    });

    const rootEmployees: any[] = [];

    allEmployees.forEach((emp) => {
      const current = empMap.get(emp.id);
      if (emp.managerId && empMap.has(emp.managerId)) {
        empMap.get(emp.managerId).directReports.push(current);
      } else {
        rootEmployees.push(current);
      }
    });

    return {
      organizationTree: rootEmployees,
    };
  }

  async getDepartmentSummary(user: AuthenticatedUser) {
    const orgId = this.checkOrgContext(user);

    const [orgDepartments, employees] = await Promise.all([
      this.prisma.department.findMany({
        where: { organizationId: orgId },
        orderBy: { name: 'asc' },
        include: {
          headEmployee: {
            select: {
              id: true,
              fullName: true,
              email: true,
              jobTitle: true,
            },
          },
        },
      }),
      this.prisma.employee.findMany({
        orderBy: [{ department: 'asc' }, { fullName: 'asc' }],
        select: {
          id: true,
          fullName: true,
          email: true,
          departmentId: true,
          department: true,
          jobTitle: true,
          status: true,
        },
      }),
    ]);

    const deptBuckets = new Map<
      string,
      {
        id: string | null;
        name: string;
        department: string;
        headEmployeeId: string | null;
        head: {
          id: string;
          fullName: string;
          email: string;
          jobTitle: string;
        } | null;
        employees: typeof employees;
      }
    >();

    const deptIdByName = new Map<string, string>();
    for (const dept of orgDepartments) {
      deptIdByName.set(dept.name.trim().toLowerCase(), dept.id);
      deptBuckets.set(dept.id, {
        id: dept.id,
        name: dept.name,
        department: dept.name,
        headEmployeeId: dept.headEmployeeId ?? null,
        head: dept.headEmployee ?? null,
        employees: [],
      });
    }

    for (const emp of employees) {
      const matchedDeptId =
        emp.departmentId && deptBuckets.has(emp.departmentId)
          ? emp.departmentId
          : emp.department
            ? deptIdByName.get(emp.department.trim().toLowerCase())
            : undefined;
      const bucketKey =
        matchedDeptId ?? `name:${emp.department || 'Unassigned'}`;
      if (!deptBuckets.has(bucketKey)) {
        const label = emp.department || 'Unassigned';
        deptBuckets.set(bucketKey, {
          id: emp.departmentId ?? null,
          name: label,
          department: label,
          headEmployeeId: null,
          head: null,
          employees: [],
        });
      }
      deptBuckets.get(bucketKey)!.employees.push(emp);
    }

    const departments = Array.from(deptBuckets.values()).map((bucket) => ({
      id: bucket.id,
      name: bucket.name,
      department: bucket.department,
      headEmployeeId: bucket.headEmployeeId,
      head: bucket.head,
      count: bucket.employees.length,
      employees: bucket.employees,
    }));

    return {
      departments,
      totalDepartments: departments.length,
      totalEmployees: employees.length,
    };
  }

  async offboardEmployee(
    user: AuthenticatedUser,
    id: string,
    dto: OffboardEmployeeDto,
  ) {
    const orgId = this.checkOrgContext(user);
    const employee = await this.prisma.employee.findFirst({
      where: { id },
    });

    if (!employee) {
      throw new NotFoundException(`Employee with ID "${id}" not found`);
    }

    if (employee.status === 'OFFBOARDED') {
      throw new BadRequestException('Employee is already offboarded');
    }

    const offboardDate = dto.offboardDate
      ? new Date(dto.offboardDate)
      : new Date();
    if (Number.isNaN(offboardDate.getTime())) {
      throw new BadRequestException('Invalid offboardDate');
    }

    const endOfTodayUtc = new Date();
    endOfTodayUtc.setUTCHours(23, 59, 59, 999);
    const nextStatus =
      offboardDate.getTime() > endOfTodayUtc.getTime()
        ? 'OFFBOARDING'
        : 'OFFBOARDED';
    const reason = dto.reason ?? 'Standard offboarding';

    const updated = await this.prisma.employee.update({
      where: { id },
      data: {
        status: nextStatus,
        terminationDate: offboardDate,
      },
    });

    await this.prisma.auditEvent.create({
      data: {
        organizationId: orgId,
        actorUserId: user.id,
        action: 'employee.offboarded',
        targetType: 'employee',
        targetId: id,
        description: `Employee ${employee.fullName} marked ${nextStatus} (${reason})`,
        changes: {
          previousStatus: employee.status,
          status: nextStatus,
          terminationDate: offboardDate.toISOString(),
          reason,
        },
      },
    });

    return {
      message:
        nextStatus === 'OFFBOARDING'
          ? 'Employee offboarding scheduled successfully'
          : 'Employee offboarded successfully',
      employee: updated,
      offboardDetails: {
        offboardDate: offboardDate.toISOString(),
        reason,
      },
    };
  }
}
