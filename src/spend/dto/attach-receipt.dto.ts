import { IsOptional } from 'class-validator';
import { IsPublicHttpsUrl } from '../../common/validators/safe-url.validator';

export class AttachReceiptDto {
  @IsOptional()
  @IsPublicHttpsUrl({
    message: 'receiptUrl must be a valid public HTTPS URL',
  })
  receiptUrl?: string;
}
