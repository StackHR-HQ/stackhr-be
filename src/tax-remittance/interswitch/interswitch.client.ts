import { isIP } from 'node:net';
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ResilientHttpClient } from '../../common/resilience/resilient-client';
import {
  InterswitchApiError,
  type InterswitchBiller,
  type InterswitchBillerCategory,
  type InterswitchClientRecord,
  type InterswitchEnvelope,
  type InterswitchPaymentItem,
  type InterswitchPaymentItemsResponse,
  type InterswitchTaxPayParams,
} from './interswitch.types';

const DEFAULT_QTC_BASE_URL =
  'https://qtc-core-service.k8.isw.la/api/v1/qtc/core';
const DEFAULT_CHECKOUT_BASE_URL = 'https://corporate360.interswitchgroup.com';
const MOCK_UNIQUE_CLIENT_ID = 'MOCK_STACKHR_IC360_CLIENT_001';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_CACHE_ENTRIES = 200; // TSEC-09: bounded cache to prevent cache-busting OOM

const BILLER_ID_RE = /^\d{1,12}$/;
const SAFE_CODE_RE = /^[A-Za-z0-9_-]{2,64}$/;
const SAFE_BTIN_RE = /^[A-Za-z0-9-]{4,32}$/;

/**
 * TSEC-05: SSRF defense — ensures configured Interswitch base URLs are public HTTPS
 * origins with no embedded credentials or private/link-local/loopback IP targets.
 */
export function isSafePublicHttpsUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }

  const ipVer = isIP(host);
  if (ipVer === 4) {
    const [a, b] = host.split('.').map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    ) {
      return false;
    }
  } else if (ipVer === 6) {
    if (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('::ffff:')
    ) {
      return false;
    }
  }
  return true;
}

interface CacheEntry<T> {
  value: T;
  expiresAtMs: number;
}

const MOCK_TAX_CATEGORIES: InterswitchBillerCategory[] = [
  {
    id: 1,
    name: 'Tax',
    shortName: 'Tax',
    description: 'Tax main category',
    categoryProviderId: null,
    billProviderId: null,
    billProviderName: null,
    isEnabled: true,
    supportedCountries: 'NG',
    clientId: 987790,
    iconUrl: 'tax.png',
    subCategories: [
      {
        id: 128,
        name: 'Federal Govt',
        shortName: 'FederalGovt',
        description: 'Federal Govt sub category (FIRS / NRS)',
        categoryProviderId: null,
        billProviderId: null,
        billProviderName: null,
        isEnabled: true,
        supportedCountries: 'All',
        clientId: 987790,
        iconUrl: 'federalgovt.png',
        subCategories: null,
      },
      {
        id: 110,
        name: 'Local Government Taxes',
        shortName: 'LGT',
        description: 'Local Government Taxes for QTC',
        categoryProviderId: null,
        billProviderId: null,
        billProviderName: null,
        isEnabled: true,
        supportedCountries: 'all',
        clientId: 987790,
        iconUrl: 'lgt.png',
        subCategories: null,
      },
      {
        id: 129,
        name: 'State Tax',
        shortName: 'StateTax',
        description: 'State Tax sub category (State IRS / PAYE)',
        categoryProviderId: null,
        billProviderId: null,
        billProviderName: null,
        isEnabled: true,
        supportedCountries: 'All',
        clientId: 987790,
        iconUrl: 'statetax.png',
        subCategories: null,
      },
    ],
  },
];

const MOCK_TAX_BILLERS: InterswitchBiller[] = [
  {
    billerId: '34001',
    billerCode: '34001LIRS',
    name: 'Lagos State Internal Revenue Service (LIRS)',
    shortName: 'LIRS',
    categoryId: 1,
    subCategoryId: 129,
    stateCode: 'LA',
  },
  {
    billerId: '34018',
    billerCode: '34018BERS',
    name: 'Benue State Internal Revenue Service (BIRS)',
    shortName: 'BIRS',
    categoryId: 1,
    subCategoryId: 129,
    stateCode: 'BE',
  },
  {
    billerId: '34019',
    billerCode: '34019RIRS',
    name: 'Rivers State Internal Revenue Service (RIRS)',
    shortName: 'RIRS',
    categoryId: 1,
    subCategoryId: 129,
    stateCode: 'RI',
  },
  {
    billerId: '34020',
    billerCode: '34020FCTIRS',
    name: 'FCT Internal Revenue Service (FCT-IRS)',
    shortName: 'FCT-IRS',
    categoryId: 1,
    subCategoryId: 129,
    stateCode: 'FC',
  },
  {
    billerId: '35001',
    billerCode: '35001FIRS',
    name: 'Federal Inland Revenue Service (FIRS / NRS)',
    shortName: 'FIRS',
    categoryId: 1,
    subCategoryId: 128,
  },
  {
    billerId: '36001',
    billerCode: '36001LGT',
    name: 'Local Government Development Levy',
    shortName: 'LGT',
    categoryId: 1,
    subCategoryId: 110,
  },
];

const MOCK_PAYMENT_ITEMS: Record<string, InterswitchPaymentItem[]> = {
  '34001': [
    {
      id: 1001,
      name: 'PAYE (Pay As You Earn)',
      description: 'Monthly Employee PAYE Tax Remittance — Lagos State IRS',
      code: '01',
      paymentItemCode: '0534001001',
      paymentItemCodeV1: '',
      isEnabled: true,
      isFixedAmount: false,
      amount: 0,
      ordering: 1,
      ussdShortCode: null,
      providerBillerItemCode: 'LIRS_PAYE',
      minimumAmountAllowed: 100,
      maximumAmountAllowed: 500_000_000,
      categoryId: 129,
      categoryCode: 'StateTax',
      category: 'State Tax',
      billerId: 34001,
    },
    {
      id: 1002,
      name: 'Withholding Tax (WHT)',
      description: 'State Withholding Tax Remittance — Lagos State IRS',
      code: '02',
      paymentItemCode: '0534001002',
      paymentItemCodeV1: '',
      isEnabled: true,
      isFixedAmount: false,
      amount: 0,
      ordering: 2,
      ussdShortCode: null,
      providerBillerItemCode: 'LIRS_WHT',
      minimumAmountAllowed: 100,
      maximumAmountAllowed: 500_000_000,
      categoryId: 129,
      categoryCode: 'StateTax',
      category: 'State Tax',
      billerId: 34001,
    },
  ],
  '34018': [
    {
      id: 1018,
      name: 'PAYE (Pay As You Earn)',
      description: 'Monthly Employee PAYE Tax Remittance — Benue State IRS',
      code: '01',
      paymentItemCode: '0534018802',
      paymentItemCodeV1: '',
      isEnabled: true,
      isFixedAmount: false,
      amount: 0,
      ordering: 1,
      ussdShortCode: null,
      providerBillerItemCode: 'BIRS_PAYE',
      minimumAmountAllowed: 100,
      maximumAmountAllowed: 500_000_000,
      categoryId: 129,
      categoryCode: 'StateTax',
      category: 'State Tax',
      billerId: 34018,
    },
  ],
  '34019': [
    {
      id: 1019,
      name: 'PAYE (Pay As You Earn)',
      description: 'Monthly Employee PAYE Tax Remittance — Rivers State IRS',
      code: '01',
      paymentItemCode: '0534019001',
      paymentItemCodeV1: '',
      isEnabled: true,
      isFixedAmount: false,
      amount: 0,
      ordering: 1,
      ussdShortCode: null,
      providerBillerItemCode: 'RIRS_PAYE',
      minimumAmountAllowed: 100,
      maximumAmountAllowed: 500_000_000,
      categoryId: 129,
      categoryCode: 'StateTax',
      category: 'State Tax',
      billerId: 34019,
    },
  ],
  '34020': [
    {
      id: 1020,
      name: 'PAYE (Pay As You Earn)',
      description: 'Monthly Employee PAYE Tax Remittance — FCT-IRS',
      code: '01',
      paymentItemCode: '0534020001',
      paymentItemCodeV1: '',
      isEnabled: true,
      isFixedAmount: false,
      amount: 0,
      ordering: 1,
      ussdShortCode: null,
      providerBillerItemCode: 'FCTIRS_PAYE',
      minimumAmountAllowed: 100,
      maximumAmountAllowed: 500_000_000,
      categoryId: 129,
      categoryCode: 'StateTax',
      category: 'State Tax',
      billerId: 34020,
    },
  ],
  '35001': [
    {
      id: 2001,
      name: 'Company Income Tax (CIT)',
      description: 'Federal Company Income Tax — FIRS / NRS',
      code: '01',
      paymentItemCode: '0535001001',
      paymentItemCodeV1: '',
      isEnabled: true,
      isFixedAmount: false,
      amount: 0,
      ordering: 1,
      ussdShortCode: null,
      providerBillerItemCode: 'FIRS_CIT',
      minimumAmountAllowed: 100,
      maximumAmountAllowed: 500_000_000,
      categoryId: 128,
      categoryCode: 'FederalGovt',
      category: 'Federal Govt',
      billerId: 35001,
    },
    {
      id: 2002,
      name: 'Value Added Tax (VAT)',
      description: 'Federal Value Added Tax — FIRS / NRS',
      code: '02',
      paymentItemCode: '0535001002',
      paymentItemCodeV1: '',
      isEnabled: true,
      isFixedAmount: false,
      amount: 0,
      ordering: 2,
      ussdShortCode: null,
      providerBillerItemCode: 'FIRS_VAT',
      minimumAmountAllowed: 100,
      maximumAmountAllowed: 500_000_000,
      categoryId: 128,
      categoryCode: 'FederalGovt',
      category: 'Federal Govt',
      billerId: 35001,
    },
  ],
  '36001': [
    {
      id: 3001,
      name: 'Business Premises & Development Levy',
      description: 'Local Government Statutory Levy',
      code: '01',
      paymentItemCode: '0536001001',
      paymentItemCodeV1: '',
      isEnabled: true,
      isFixedAmount: false,
      amount: 0,
      ordering: 1,
      ussdShortCode: null,
      providerBillerItemCode: 'LGT_LEVY',
      minimumAmountAllowed: 100,
      maximumAmountAllowed: 500_000_000,
      categoryId: 110,
      categoryCode: 'LGT',
      category: 'Local Government Taxes',
      billerId: 36001,
    },
  ],
};

@Injectable()
export class InterswitchClient {
  private readonly logger = new Logger(InterswitchClient.name);

  private categoriesCache: CacheEntry<InterswitchBillerCategory[]> | null =
    null;
  private readonly paymentItemsCache = new Map<
    string,
    CacheEntry<InterswitchPaymentItem[]>
  >();

  // In-memory mock state for client setup calls during dev/staging
  private mockClientRecord: InterswitchClientRecord = {
    businessId: 10001,
    businessName: 'StackHR Technologies Ltd',
    email: 'compliance@stackhr.app',
    uniqueClientId: MOCK_UNIQUE_CLIENT_ID,
    redirectUrl:
      process.env.INTERSWITCH_REDIRECT_URL ||
      'https://app.stackhr.app/compliance/tax-remittance/callback',
    alternateEmail:
      process.env.INTERSWITCH_ALTERNATE_EMAIL || 'finance@stackhr.app',
    updatedAt: new Date().toISOString(),
  };

  constructor(private readonly http: ResilientHttpClient) {}

  private get qtcBaseUrl(): string {
    const raw = (
      process.env.INTERSWITCH_QTC_BASE_URL || DEFAULT_QTC_BASE_URL
    ).replace(/\/+$/, '');
    if (!isSafePublicHttpsUrl(raw)) {
      throw new ServiceUnavailableException(
        'Interswitch QTC base URL is misconfigured',
      );
    }
    return raw;
  }

  private get checkoutBaseUrl(): string {
    const raw = (
      process.env.INTERSWITCH_CHECKOUT_BASE_URL || DEFAULT_CHECKOUT_BASE_URL
    ).replace(/\/+$/, '');
    if (!isSafePublicHttpsUrl(raw)) {
      throw new ServiceUnavailableException(
        'Interswitch checkout base URL is misconfigured',
      );
    }
    return raw;
  }

  private get requesterBearer(): string {
    return (process.env.INTERSWITCH_REQUESTER_BEARER || '').trim();
  }

  private get requesterToken(): string {
    return (process.env.INTERSWITCH_REQUESTER_TOKEN || '').trim();
  }

  public get uniqueClientId(): string {
    return (
      process.env.INTERSWITCH_UNIQUE_CLIENT_ID ||
      (this.isMockMode() ? this.mockClientRecord.uniqueClientId : '')
    ).trim();
  }

  /**
   * TSEC-07: Fail-closed in production.
   * When NODE_ENV=production, mock mode is ONLY enabled if INTERSWITCH_MOCK_MODE=true.
   */
  public isMockMode(): boolean {
    if (this.requesterBearer && this.requesterToken) {
      return false;
    }
    if (process.env.NODE_ENV === 'production') {
      return process.env.INTERSWITCH_MOCK_MODE === 'true';
    }
    return true;
  }

  private assertConfiguredOrMock(): boolean {
    if (this.isMockMode()) {
      return true;
    }
    if (!this.requesterBearer || !this.requesterToken) {
      throw new ServiceUnavailableException(
        'Interswitch tax remittance integration is not configured for this environment',
      );
    }
    return false;
  }

  private authHeaders(includeJsonContentType = false): Record<string, string> {
    return {
      Accept: 'text/plain',
      Authorization: `Bearer ${this.requesterBearer}`,
      accessToken: this.requesterToken,
      ...(includeJsonContentType ? { 'Content-Type': 'application/json' } : {}),
    };
  }

  /**
   * TSEC-06: Safely parse Interswitch envelope responses without leaking raw upstream
   * payloads or credentials to callers.
   */
  private async parseEnvelopeResponse<T>(
    response: Response,
    operation: string,
  ): Promise<T> {
    let parsed: InterswitchEnvelope<T> | null = null;
    try {
      const text = await response.text();
      parsed = text ? (JSON.parse(text) as InterswitchEnvelope<T>) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok || !parsed || parsed.status === false) {
      const code = parsed?.responseCode;
      this.logger.warn(
        `Interswitch [${operation}] failed (http=${response.status}, responseCode=${code ?? 'unknown'})`,
      );
      if (response.status === 404 || code === '01') {
        throw new NotFoundException(
          'Interswitch client record was not found for the requested identifier',
        );
      }
      if (response.status === 400 || code === '98') {
        throw new BadRequestException(
          'Interswitch rejected the request parameters',
        );
      }
      throw new InterswitchApiError(
        `Interswitch ${operation} failed`,
        response.status,
        code,
      );
    }

    return parsed.data as T;
  }

  private setBoundedCache<T>(
    map: Map<string, CacheEntry<T>>,
    key: string,
    value: T,
  ): void {
    if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
      const oldestKey: string | undefined = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
    map.set(key, { value, expiresAtMs: Date.now() + CACHE_TTL_MS });
  }

  /** 1. Generate Client ID — POST {BaseUrl}/business/business/third-party-client/generate-client-id */
  async generateClientId(): Promise<string> {
    if (this.assertConfiguredOrMock()) {
      return this.mockClientRecord.uniqueClientId;
    }

    const url = `${this.qtcBaseUrl}/business/business/third-party-client/generate-client-id`;
    const response = await this.http.fetch(
      url,
      { method: 'POST', headers: this.authHeaders(false) },
      {
        timeoutMs: 15000,
        circuitBreaker: { name: 'InterswitchIC360' },
      },
    );
    return this.parseEnvelopeResponse<string>(response, 'generateClientId');
  }

  /** 2. Upsert Redirect URL — POST {BaseUrl}/business/business/third-party-client/upsert-redirect-url */
  async upsertRedirectUrl(
    uniqueClientId: string,
    redirectUrl: string,
  ): Promise<InterswitchClientRecord> {
    if (this.assertConfiguredOrMock()) {
      this.mockClientRecord = {
        ...this.mockClientRecord,
        uniqueClientId: uniqueClientId || this.mockClientRecord.uniqueClientId,
        redirectUrl,
        updatedAt: new Date().toISOString(),
      };
      return { ...this.mockClientRecord };
    }

    const url = `${this.qtcBaseUrl}/business/business/third-party-client/upsert-redirect-url`;
    const response = await this.http.fetch(
      url,
      {
        method: 'POST',
        headers: this.authHeaders(true),
        body: JSON.stringify({ redirectUrl, uniqueClientId }),
      },
      {
        timeoutMs: 15000,
        circuitBreaker: { name: 'InterswitchIC360' },
      },
    );
    return this.parseEnvelopeResponse<InterswitchClientRecord>(
      response,
      'upsertRedirectUrl',
    );
  }

  /** 3. Retrieve Third-Party Client Record — GET {BaseUrl}/business/business/third-party-client */
  async getClientRecord(
    uniqueClientId?: string,
  ): Promise<InterswitchClientRecord> {
    if (this.assertConfiguredOrMock()) {
      return { ...this.mockClientRecord };
    }

    const url = new URL(
      `${this.qtcBaseUrl}/business/business/third-party-client`,
    );
    if (uniqueClientId) {
      url.searchParams.set('uniqueClientId', uniqueClientId);
    }

    const response = await this.http.fetch(
      url,
      { method: 'GET', headers: this.authHeaders(false) },
      {
        timeoutMs: 15000,
        circuitBreaker: { name: 'InterswitchIC360' },
      },
    );
    return this.parseEnvelopeResponse<InterswitchClientRecord>(
      response,
      'getClientRecord',
    );
  }

  /** 4. Upsert Alternate Email — POST {BaseUrl}/business/business/third-party-client/upsert-alternate-email */
  async upsertAlternateEmail(
    alternateEmail: string,
    uniqueClientId?: string,
  ): Promise<InterswitchClientRecord> {
    if (this.assertConfiguredOrMock()) {
      this.mockClientRecord = {
        ...this.mockClientRecord,
        alternateEmail,
        updatedAt: new Date().toISOString(),
      };
      return { ...this.mockClientRecord };
    }

    const url = `${this.qtcBaseUrl}/business/business/third-party-client/upsert-alternate-email`;
    const body: Record<string, string> = { alternateEmail };
    if (uniqueClientId) {
      body.uniqueClientId = uniqueClientId;
    }

    const response = await this.http.fetch(
      url,
      {
        method: 'POST',
        headers: this.authHeaders(true),
        body: JSON.stringify(body),
      },
      {
        timeoutMs: 15000,
        circuitBreaker: { name: 'InterswitchIC360' },
      },
    );
    return this.parseEnvelopeResponse<InterswitchClientRecord>(
      response,
      'upsertAlternateEmail',
    );
  }

  /** 5. Get Biller Categories — GET {BaseUrl}/api/v1/bulk/biller/thirdparty/categories */
  async getBillerCategories(): Promise<InterswitchBillerCategory[]> {
    if (this.categoriesCache && Date.now() < this.categoriesCache.expiresAtMs) {
      return this.categoriesCache.value;
    }

    if (this.assertConfiguredOrMock()) {
      this.categoriesCache = {
        value: MOCK_TAX_CATEGORIES,
        expiresAtMs: Date.now() + CACHE_TTL_MS,
      };
      return MOCK_TAX_CATEGORIES;
    }

    const url = `${this.qtcBaseUrl}/api/v1/bulk/biller/thirdparty/categories`;
    const response = await this.http.fetch(
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(this.requesterBearer
            ? { Authorization: `Bearer ${this.requesterBearer}` }
            : {}),
          ...(this.requesterToken ? { accessToken: this.requesterToken } : {}),
        },
      },
      {
        timeoutMs: 15000,
        circuitBreaker: { name: 'InterswitchIC360' },
      },
    );

    if (!response.ok) {
      this.logger.warn(
        `Interswitch [getBillerCategories] failed with HTTP ${response.status}`,
      );
      throw new BadGatewayException(
        'Unable to fetch tax biller categories from Interswitch',
      );
    }

    const categories = (await response.json()) as InterswitchBillerCategory[];
    this.categoriesCache = {
      value: Array.isArray(categories) ? categories : [],
      expiresAtMs: Date.now() + CACHE_TTL_MS,
    };
    return this.categoriesCache.value;
  }

  /**
   * Intermediate biller discovery seam (categoryId -> billers with billerId + billerCode).
   * In mock mode, returns curated Nigerian Tax billers (State IRS, FIRS/NRS, LGT).
   * In live mode, fails closed with 503 until Interswitch confirms the live
   * billers-by-category endpoint path — never serves fabricated IDs as live data.
   */
  getTaxBillers(subCategoryId?: number): Promise<InterswitchBiller[]> {
    if (!this.isMockMode()) {
      return Promise.reject(
        new ServiceUnavailableException(
          'Interswitch live billers-by-category endpoint is not yet configured; awaiting Interswitch API specification',
        ),
      );
    }

    if (subCategoryId !== undefined) {
      return Promise.resolve(
        MOCK_TAX_BILLERS.filter((b) => b.subCategoryId === subCategoryId),
      );
    }
    return Promise.resolve(MOCK_TAX_BILLERS);
  }

  /** 6. Get Payment Items — GET {BaseUrl}/api/v1/bulk/biller/thirdparty/paymentitems/{billerId} */
  async getPaymentItems(billerId: string): Promise<InterswitchPaymentItem[]> {
    // TSEC-05: Strict numeric billerId validation to prevent path traversal / SSRF
    if (!BILLER_ID_RE.test(billerId)) {
      throw new BadRequestException('billerId must be a valid numeric ID');
    }

    const cached = this.paymentItemsCache.get(billerId);
    if (cached && Date.now() < cached.expiresAtMs) {
      return cached.value;
    }

    if (this.assertConfiguredOrMock()) {
      const items = MOCK_PAYMENT_ITEMS[billerId] ?? [];
      this.setBoundedCache(this.paymentItemsCache, billerId, items);
      return items;
    }

    const url = `${this.qtcBaseUrl}/api/v1/bulk/biller/thirdparty/paymentitems/${encodeURIComponent(billerId)}`;
    const response = await this.http.fetch(
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(this.requesterBearer
            ? { Authorization: `Bearer ${this.requesterBearer}` }
            : {}),
          ...(this.requesterToken ? { accessToken: this.requesterToken } : {}),
        },
      },
      {
        timeoutMs: 15000,
        circuitBreaker: { name: 'InterswitchIC360' },
      },
    );

    if (!response.ok) {
      this.logger.warn(
        `Interswitch [getPaymentItems] failed with HTTP ${response.status} for billerId=${billerId}`,
      );
      throw new BadGatewayException(
        'Unable to fetch payment items from Interswitch',
      );
    }

    const body = (await response.json()) as InterswitchPaymentItemsResponse;
    const items = Array.isArray(body?.paymentItems) ? body.paymentItems : [];
    this.setBoundedCache(this.paymentItemsCache, billerId, items);
    return items;
  }

  /**
   * TSEC-02: Builds the hosted Interswitch Corporate360 tax payment URL using
   * URL + URLSearchParams (never raw string concatenation) and strict format checks.
   * In mock mode, routes to StackHR's local/staging mock checkout stub instead of
   * the live corporate360.interswitchgroup.com payment page.
   */
  buildTaxCheckoutUrl(params: InterswitchTaxPayParams): string {
    const clientId = (params.uniqueClientId || this.uniqueClientId).trim();
    if (!clientId) {
      throw new ServiceUnavailableException(
        'Interswitch uniqueClientId is not configured',
      );
    }
    if (!SAFE_CODE_RE.test(params.billerCode)) {
      throw new BadRequestException('Invalid billerCode format');
    }
    if (!SAFE_CODE_RE.test(params.paymentItemCode)) {
      throw new BadRequestException('Invalid paymentItemCode format');
    }
    if (!SAFE_BTIN_RE.test(params.customerId)) {
      throw new BadRequestException('Invalid customerId (BTIN) format');
    }
    if (!Number.isInteger(params.amountNaira) || params.amountNaira <= 0) {
      throw new BadRequestException('amountNaira must be a positive integer');
    }

    const url = this.isMockMode()
      ? new URL(
          '/compliance/tax-remittance/mock-checkout',
          (process.env.STACKHR_APP_URL || 'http://localhost:5173').replace(
            /\/+$/,
            '',
          ),
        )
      : new URL('/tax/pay', this.checkoutBaseUrl);
    url.searchParams.set('billerCode', params.billerCode);
    url.searchParams.set('paymentItemCode', params.paymentItemCode);
    url.searchParams.set('amount', String(params.amountNaira));
    url.searchParams.set('customerId', params.customerId);
    url.searchParams.set('uniqueClientId', clientId);
    return url.toString();
  }
}
