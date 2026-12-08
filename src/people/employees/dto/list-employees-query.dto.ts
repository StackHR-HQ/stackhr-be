import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class ListEmployeesQueryDto {
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/, { message: 'page must be a positive integer' })
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d+$/, { message: 'pageSize must be a positive integer' })
  pageSize?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  employmentStatus?: string;
}

