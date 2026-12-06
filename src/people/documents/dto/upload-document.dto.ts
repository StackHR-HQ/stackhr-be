import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

const DOCUMENT_CATEGORIES = [
  'Policy',
  'Handbook',
  'Contract',
  'Identification',
  'Compliance',
  'Compensation',
  'Other',
] as const;

export class UploadDocumentDto {
  @IsString()
  @IsNotEmpty({ message: 'Document name is required' })
  @MaxLength(200)
  name: string;

  @IsString()
  @IsIn(DOCUMENT_CATEGORIES, {
    message: `Category must be one of: ${DOCUMENT_CATEGORIES.join(', ')}`,
  })
  category: string;

  @IsString()
  @IsIn(['company', 'employee'], {
    message: 'Scope must be company or employee',
  })
  scope: 'company' | 'employee';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  employeeId?: string;
}

