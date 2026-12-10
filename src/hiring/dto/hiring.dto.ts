import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

export class EnableHiringDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Matches(/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, {
    message: 'workEmailDomain must be a valid domain (e.g. company.com)',
  })
  workEmailDomain?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  country?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  state?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  city?: string;

  @IsOptional()
  @IsUrl(
    { protocols: ['https'], require_protocol: true, require_tld: true },
    { message: 'website must be a valid HTTPS URL' },
  )
  @MaxLength(200)
  website?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  timezone?: string;
}

export class MintLoginLinkDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Matches(/^\/(?!\/)[^\s]*$/, {
    message: 'next must be a relative Incruitin path starting with /',
  })
  next?: string;
}

export class StaffSwitchesDto {
  @IsOptional()
  @IsBoolean()
  canEditJobs?: boolean;

  @IsOptional()
  @IsBoolean()
  canPublishJobs?: boolean;

  @IsOptional()
  @IsBoolean()
  canMoveCandidates?: boolean;

  @IsOptional()
  @IsBoolean()
  canDisqualifyCandidates?: boolean;

  @IsOptional()
  @IsBoolean()
  canConfirmHires?: boolean;

  @IsOptional()
  @IsBoolean()
  canExportCandidates?: boolean;

  @IsOptional()
  @IsBoolean()
  canDeleteCandidates?: boolean;
}

export class GrantHiringAccessDto {
  @IsOptional()
  @IsIn(['admin', 'staff'], { message: 'role must be admin or staff' })
  role?: 'admin' | 'staff';

  @IsOptional()
  @ValidateNested()
  @Type(() => StaffSwitchesDto)
  switches?: StaffSwitchesDto;
}

export class ListHiringActivityQueryDto {
  @IsOptional()
  @Transform(({ value }) => (value === undefined ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
