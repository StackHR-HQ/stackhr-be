import { Type } from 'class-transformer';
import {
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class IncruitinEventSubjectDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  type: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  id: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  sequence?: number;
}

export class IncruitinWebhookEnvelopeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  id: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  type: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  api_version?: string;

  @IsOptional()
  @IsISO8601()
  occurred_at?: string;

  @IsOptional()
  @IsISO8601()
  created_at?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  account_id: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  external_org_id?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => IncruitinEventSubjectDto)
  subject?: IncruitinEventSubjectDto;

  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;
}

