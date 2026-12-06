import {
  IsBoolean,
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { IsAllowedAppUrl } from '../../common/validators/safe-url.validator';

export class SendWaitlistLaunchEmailDto {
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @IsOptional()
  @IsEmail()
  testEmail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  testName?: string;

  @IsOptional()
  @IsAllowedAppUrl()
  signupUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  customMessage?: string;
}
