import { Type } from 'class-transformer';
import { IsArray, ValidateNested } from 'class-validator';
import { UpdateCompanyDto } from './update-company.dto';
import { AddEmployeeDto } from './add-employee.dto';

export class CompleteOnboardingDto {
  @ValidateNested()
  @Type(() => UpdateCompanyDto)
  companyInfo: UpdateCompanyDto;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AddEmployeeDto)
  employees: AddEmployeeDto[];
}

