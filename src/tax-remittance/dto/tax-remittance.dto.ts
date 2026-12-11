import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  Validate,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';

export const TAX_CATEGORIES = [
  'STATE_TAX',
  'FEDERAL_GOVT',
  'LOCAL_GOVT',
] as const;

export const TAX_REMITTANCE_STATUSES = [
  'PENDING_PAYMENT',
  'CALLBACK_RECEIVED',
  'PAID',
  'FAILED',
  'CANCELLED',
] as const;

const MAX_RAW_PARAM_KEYS = 30;
const MAX_RAW_PARAM_VALUE_LEN = 500;

@ValidatorConstraint({ name: 'BoundedFlatParams', async: false })
export class BoundedFlatParamsConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === undefined || value === null) return true;
    if (typeof value !== 'object' || Array.isArray(value)) return false;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > MAX_RAW_PARAM_KEYS) return false;
    for (const [k, v] of entries) {
      if (k.length === 0 || k.length > 64) return false;
      if (
        typeof v !== 'string' &&
        typeof v !== 'number' &&
        typeof v !== 'boolean'
      ) {
        return false;
      }
      if (typeof v === 'string' && v.length > MAX_RAW_PARAM_VALUE_LEN) {
        return false;
      }
    }
    return true;
  }

  defaultMessage(): string {
    return `rawParams must be a flat object with at most ${MAX_RAW_PARAM_KEYS} primitive entries (string values <= ${MAX_RAW_PARAM_VALUE_LEN} chars)`;
  }
}

export class BillerIdParamDto {
  @IsString()
  @Matches(/^\d{1,12}$/, {
    message: 'billerId must be a valid numeric identifier',
  })
  billerId: string;
}

export class BillersQueryDto {
  @IsOptional()
  @Transform(({ value }) => (value === undefined ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(999999)
  subCategoryId?: number;
}

export class ListTaxRemittancesQueryDto {
  @IsOptional()
  @IsIn(TAX_REMITTANCE_STATUSES)
  status?: (typeof TAX_REMITTANCE_STATUSES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(64)
  payrollRunId?: string;

  @IsOptional()
  @Transform(({ value }) => (value === undefined ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class UpdateTaxConfigDto {
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9-]{4,32}$/, {
    message: 'taxId (BTIN) must be 4-32 alphanumeric characters or hyphens',
  })
  taxId?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,12}$/, {
    message: 'defaultBillerId must be a numeric identifier',
  })
  defaultBillerId?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{2,64}$/, {
    message: 'defaultBillerCode must be 2-64 safe code characters',
  })
  defaultBillerCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  defaultBillerName?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{2,64}$/, {
    message: 'defaultPaymentItemCode must be 2-64 safe code characters',
  })
  defaultPaymentItemCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  defaultPaymentItemName?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z]{2,6}$/, {
    message: 'stateCode must be 2-6 uppercase letters (e.g. LA, FC, RI)',
  })
  stateCode?: string;
}

/**
 * TSEC-03: Locks both amount (from PayrollRun.totalTax) and payee (BTIN from
 * Organization.taxId; billerCode/billerName/paymentItemName/taxCategory resolved
 * server-side from the biller catalog). Global ValidationPipe(forbidNonWhitelisted)
 * rejects any client attempt to override amount, customerId, or billerCode.
 */
export class CreatePayrollTaxRemittanceDto {
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,12}$/, {
    message: 'billerId must be a numeric identifier',
  })
  billerId?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{2,64}$/, {
    message: 'paymentItemCode must be 2-64 safe code characters',
  })
  paymentItemCode?: string;
}

export class CreateStandaloneTaxRemittanceDto {
  @IsString()
  @Matches(/^\d{1,12}$/, {
    message: 'billerId must be a numeric identifier',
  })
  billerId: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{2,64}$/, {
    message: 'paymentItemCode must be 2-64 safe code characters',
  })
  paymentItemCode: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9-]{4,32}$/, {
    message:
      'customerId (BTIN) must be 4-32 alphanumeric characters or hyphens',
  })
  customerId?: string;

  @IsInt()
  @Min(100)
  @Max(500_000_000)
  amountNaira: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  periodMonth?: number;

  @IsOptional()
  @IsInt()
  @Min(2020)
  @Max(2100)
  periodYear?: number;
}

export class RecordTaxCallbackDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  providerTransactionRef?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  responseCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  status?: string;

  @IsOptional()
  @IsObject()
  @Validate(BoundedFlatParamsConstraint)
  rawParams?: Record<string, string | number | boolean>;
}

export class ConfirmTaxRemittanceDto {
  @IsString()
  @Matches(/^[A-Za-z0-9/_-]{3,80}$/, {
    message: 'receiptNumber must be 3-80 safe characters',
  })
  receiptNumber: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  providerTransactionRef?: string;

  @IsOptional()
  @IsUrl(
    { protocols: ['https'], require_protocol: true, require_tld: true },
    { message: 'receiptUrl must be a valid HTTPS URL' },
  )
  @MaxLength(500)
  receiptUrl?: string;

  @IsOptional()
  @IsISO8601()
  paidAt?: string;
}

export class FailTaxRemittanceDto {
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  providerResponseCode?: string;
}

export class UpsertInterswitchRedirectUrlDto {
  @IsUrl(
    { protocols: ['https'], require_protocol: true, require_tld: true },
    { message: 'redirectUrl must be a valid HTTPS URL' },
  )
  @MaxLength(300)
  redirectUrl: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{4,80}$/)
  uniqueClientId?: string;
}

export class UpsertInterswitchAlternateEmailDto {
  @IsEmail()
  @MaxLength(160)
  alternateEmail: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{4,80}$/)
  uniqueClientId?: string;
}
