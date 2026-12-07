export interface InterswitchEnvelope<T> {
  status: boolean;
  message: string;
  responseCode: string;
  data: T | null;
}

export interface InterswitchClientRecord {
  businessId: number;
  businessName: string;
  email: string;
  uniqueClientId: string;
  redirectUrl: string | null;
  alternateEmail: string | null;
  updatedAt: string;
}

export interface InterswitchBillerSubCategory {
  id: number;
  name: string;
  shortName: string;
  description: string;
  categoryProviderId: string | null;
  billProviderId: string | null;
  billProviderName: string | null;
  isEnabled: boolean;
  supportedCountries: string;
  clientId: number;
  iconUrl: string | null;
  subCategories: InterswitchBillerSubCategory[] | null;
}

export interface InterswitchBillerCategory {
  id: number;
  name: string;
  shortName: string;
  description: string;
  categoryProviderId: string | null;
  billProviderId: string | null;
  billProviderName: string | null;
  isEnabled: boolean;
  supportedCountries: string;
  clientId: number;
  iconUrl: string | null;
  subCategories: InterswitchBillerSubCategory[] | null;
}

export interface InterswitchBiller {
  billerId: string;
  billerCode: string;
  name: string;
  shortName: string;
  categoryId: number;
  subCategoryId: number;
  stateCode?: string;
}

export interface InterswitchPaymentItem {
  id: number;
  name: string;
  description: string;
  code: string;
  paymentItemCode: string;
  paymentItemCodeV1: string;
  isEnabled: boolean;
  isFixedAmount: boolean;
  amount: number;
  ordering: number;
  ussdShortCode: string | null;
  providerBillerItemCode: string | null;
  minimumAmountAllowed: number;
  maximumAmountAllowed: number;
  categoryId: number | null;
  categoryCode: string | null;
  category: string | null;
  billerId: number;
}

export interface InterswitchPaymentItemsResponse {
  paymentItems: InterswitchPaymentItem[];
}

export interface InterswitchTaxPayParams {
  billerCode: string;
  paymentItemCode: string;
  amountNaira: number;
  customerId: string;
  uniqueClientId?: string;
}

export class InterswitchApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly responseCode?: string,
  ) {
    super(message);
    this.name = 'InterswitchApiError';
  }
}

