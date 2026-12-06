import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CompleteOnboardingDto } from '../onboarding/dto/complete-onboarding.dto';
import { UploadDocumentDto } from './documents/dto/upload-document.dto';
import { ListEmployeesQueryDto } from './employees/dto/list-employees-query.dto';
import { DecideLeaveRequestDto } from './leave/dto/decide-leave-request.dto';

describe('Phase 2 Retrofitted Controller DTOs', () => {
  describe('CompleteOnboardingDto', () => {
    it('accepts valid nested companyInfo and employees array', async () => {
      const dto = plainToInstance(CompleteOnboardingDto, {
        companyInfo: {
          companyName: 'Acme Nigeria Ltd',
          industry: 'Technology',
          companySize: '11-50',
        },
        employees: [
          {
            fullName: 'Ada Obi',
            email: 'ada@acme.ng',
            department: 'Engineering',
            jobTitle: 'Engineer',
            employmentType: 'full-time',
            salary: 500000,
            startDate: '2026-01-15',
          },
        ],
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it('rejects non-array employees', async () => {
      const dto = plainToInstance(CompleteOnboardingDto, {
        companyInfo: { companyName: 'Acme' },
        employees: 'not-an-array',
      });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  describe('UploadDocumentDto', () => {
    it('accepts valid company document metadata', async () => {
      const dto = plainToInstance(UploadDocumentDto, {
        name: 'Employee Handbook 2026',
        category: 'Handbook',
        scope: 'company',
      });
      expect(await validate(dto)).toHaveLength(0);
    });

    it('rejects invalid category or scope', async () => {
      const dto = plainToInstance(UploadDocumentDto, {
        name: 'Doc',
        category: 'InvalidCat',
        scope: 'global',
      });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('ListEmployeesQueryDto', () => {
    it('accepts valid pagination and search params', async () => {
      const dto = plainToInstance(ListEmployeesQueryDto, {
        page: '1',
        pageSize: '25',
        search: 'Ada',
        employmentStatus: 'active',
      });
      expect(await validate(dto)).toHaveLength(0);
    });

    it('rejects non-numeric page param', async () => {
      const dto = plainToInstance(ListEmployeesQueryDto, { page: 'abc' });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  describe('DecideLeaveRequestDto', () => {
    it.each(['approved', 'rejected', 'APPROVED', 'REJECTED'])(
      'accepts valid decision status: %s',
      async (status) => {
        const dto = plainToInstance(DecideLeaveRequestDto, { status });
        expect(await validate(dto)).toHaveLength(0);
      },
    );

    it('rejects invalid decision status', async () => {
      const dto = plainToInstance(DecideLeaveRequestDto, {
        status: 'cancelled',
      });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });
});
