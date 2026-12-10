import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ResilientHttpClient } from '../../common/resilience/resilient-client';
import { MAX_DOCUMENT_BYTES } from '../../people/documents/document-file-validation';
import {
  AddIncruitinUserPayload,
  CreateIncruitinAccountPayload,
  IncruitinAccountResponse,
  IncruitinApiError,
  IncruitinDocumentLinkResponse,
  IncruitinEventsListResponse,
  IncruitinLoginLinkResponse,
  IncruitinOrgSnapshotPayload,
  IncruitinRole,
  IncruitinStaffSwitches,
  IncruitinUserResponse,
} from './incruitin.types';

const DEFAULT_BASE_URL = 'https://api.sandbox.incruitin.com/partner/v1';
const DEFAULT_TOKEN_URL = 'https://api.sandbox.incruitin.com/oauth/token';
const DEFAULT_SCOPES =
  'accounts:write users:write login_links:write jobs:read candidates:read hires:read files:read events:read webhooks:write';
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const CV_LINK_PATH_RE =
  /^(?:POST\s+)?\/partner\/v1\/accounts\/([a-zA-Z0-9-]+)\/jobs\/[a-zA-Z0-9-]+\/candidates\/[a-zA-Z0-9-]+\/cv-link$/;

function isSafeHttpsDownloadUrl(rawUrl: string): boolean {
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

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

@Injectable()
export class IncruitinClient {
  private readonly logger = new Logger(IncruitinClient.name);
  private tokenCache: CachedToken | null = null;

  constructor(private readonly http: ResilientHttpClient) {}

  private get baseUrl(): string {
    return (process.env.INCRUITIN_BASE_URL || DEFAULT_BASE_URL).replace(
      /\/+$/,
      '',
    );
  }

  private get tokenUrl(): string {
    return (process.env.INCRUITIN_TOKEN_URL || DEFAULT_TOKEN_URL).trim();
  }

  private get clientId(): string {
    return (process.env.INCRUITIN_CLIENT_ID || '').trim();
  }

  private get clientSecret(): string {
    return (process.env.INCRUITIN_CLIENT_SECRET || '').trim();
  }

  /**
   * True when running in mock mode.
   * Fail-closed in production (HSEC-07): production only allows mock mode when
   * `INCRUITIN_MOCK_MODE=true` is explicitly set; otherwise missing credentials
   * throw ServiceUnavailableException instead of silently faking accounts.
   */
  public isMockMode(): boolean {
    if (this.clientId && this.clientSecret) {
      return false;
    }
    if (process.env.NODE_ENV === 'production') {
      return process.env.INCRUITIN_MOCK_MODE === 'true';
    }
    return true;
  }

  private assertConfiguredOrMock(): boolean {
    if (this.isMockMode()) {
      return true;
    }
    if (!this.clientId || !this.clientSecret) {
      throw new ServiceUnavailableException(
        'Hiring integration is not configured for this environment',
      );
    }
    return false;
  }

  /** Fetches and caches an OAuth 2.0 client_credentials bearer token (1h TTL). */
  async getAccessToken(): Promise<string> {
    if (this.assertConfiguredOrMock()) {
      return 'inc_ptk_mock_token';
    }

    if (
      this.tokenCache &&
      Date.now() + TOKEN_REFRESH_BUFFER_MS < this.tokenCache.expiresAtMs
    ) {
      return this.tokenCache.accessToken;
    }

    const credentials = Buffer.from(
      `${this.clientId}:${this.clientSecret}`,
      'utf8',
    ).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      scope: DEFAULT_SCOPES,
    }).toString();

    const response = await this.http.fetch(
      this.tokenUrl,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${credentials}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      },
      { circuitBreaker: { name: 'IncruitinOAuth' } },
    );

    const payload = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!response.ok || !payload.access_token) {
      throw new IncruitinApiError(
        response.status,
        payload.error_description ||
          payload.error ||
          'Failed to obtain Incruitin OAuth access token',
        'invalid_token',
      );
    }

    const ttlMs = Math.max(60, Number(payload.expires_in ?? 3600)) * 1000;
    this.tokenCache = {
      accessToken: payload.access_token,
      expiresAtMs: Date.now() + ttlMs,
    };

    return this.tokenCache.accessToken;
  }

  async createAccount(
    payload: CreateIncruitinAccountPayload,
    idempotencyKey?: string,
  ): Promise<IncruitinAccountResponse> {
    if (this.assertConfiguredOrMock()) {
      this.logger.debug(
        `Mock mode: creating Incruitin account for external_org_id=${payload.external_org_id}`,
      );
      return {
        account_id: this.deterministicMockUuid(
          `acct:${payload.external_org_id}`,
        ),
        external_org_id: payload.external_org_id,
        state: 'active',
        owner: {
          user_id: this.deterministicMockUuid(
            `user:${payload.owner.external_user_id}`,
          ),
          external_user_id: payload.owner.external_user_id,
          role: 'owner',
        },
        company: {
          state: 'not_verified',
          verification: { next: 'send_code' },
        },
        careers_page: null,
      };
    }

    return this.request<IncruitinAccountResponse>('POST', '/accounts', {
      body: payload,
      idempotencyKey:
        idempotencyKey || `stk-prov-${payload.external_org_id}`.slice(0, 64),
    });
  }

  async getAccount(accountId: string): Promise<IncruitinAccountResponse> {
    if (this.assertConfiguredOrMock()) {
      return {
        account_id: accountId,
        external_org_id: 'mock_org',
        state: 'active',
        company: { state: 'not_verified' },
        careers_page: null,
      };
    }

    return this.request<IncruitinAccountResponse>(
      'GET',
      `/accounts/${encodeURIComponent(accountId)}`,
    );
  }

  async unlinkAccount(accountId: string): Promise<void> {
    if (this.assertConfiguredOrMock()) {
      this.logger.debug(`Mock mode: unlinking Incruitin account ${accountId}`);
      return;
    }

    await this.request<unknown>(
      'DELETE',
      `/accounts/${encodeURIComponent(accountId)}`,
    );
  }

  async addUser(
    accountId: string,
    payload: AddIncruitinUserPayload,
    actingUserId?: string,
  ): Promise<IncruitinUserResponse> {
    if (this.assertConfiguredOrMock()) {
      return {
        user_id: this.deterministicMockUuid(
          `user:${accountId}:${payload.external_user_id}`,
        ),
        external_user_id: payload.external_user_id,
        role: payload.role,
        state: 'active',
      };
    }

    return this.request<IncruitinUserResponse>(
      'POST',
      `/accounts/${encodeURIComponent(accountId)}/users`,
      {
        body: payload,
        actingUserId,
        idempotencyKey:
          `stk-usr-${accountId.slice(0, 12)}-${payload.external_user_id}`.slice(
            0,
            64,
          ),
      },
    );
  }

  async updateUser(
    accountId: string,
    incruitinUserId: string,
    payload: { role?: IncruitinRole; switches?: IncruitinStaffSwitches },
    actingUserId?: string,
  ): Promise<IncruitinUserResponse> {
    if (this.assertConfiguredOrMock()) {
      return {
        user_id: incruitinUserId,
        external_user_id: 'mock_user',
        role: payload.role ?? 'staff',
        state: 'active',
      };
    }

    return this.request<IncruitinUserResponse>(
      'PATCH',
      `/accounts/${encodeURIComponent(accountId)}/users/${encodeURIComponent(incruitinUserId)}`,
      { body: payload, actingUserId },
    );
  }

  async removeUser(
    accountId: string,
    incruitinUserId: string,
    actingUserId?: string,
  ): Promise<void> {
    if (this.assertConfiguredOrMock()) {
      return;
    }

    await this.request<unknown>(
      'DELETE',
      `/accounts/${encodeURIComponent(accountId)}/users/${encodeURIComponent(incruitinUserId)}`,
      { actingUserId },
    );
  }

  async mintLoginLink(
    accountId: string,
    incruitinUserId: string,
    nextPath = '/jobs',
  ): Promise<IncruitinLoginLinkResponse> {
    if (this.assertConfiguredOrMock()) {
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const mockToken = randomUUID().replace(/-/g, '');
      return {
        url: `https://sandbox.incruitin.com/partner-login?next=${encodeURIComponent(nextPath)}#t=${mockToken}`,
        expires_at: expiresAt,
      };
    }

    return this.request<IncruitinLoginLinkResponse>(
      'POST',
      `/accounts/${encodeURIComponent(accountId)}/users/${encodeURIComponent(incruitinUserId)}/login-links`,
      {
        body: { next: nextPath },
        idempotencyKey: `stk-ll-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      },
    );
  }

  async syncOrgStructure(
    accountId: string,
    snapshot: IncruitinOrgSnapshotPayload,
  ): Promise<void> {
    if (this.assertConfiguredOrMock()) {
      this.logger.debug(
        `Mock mode: syncing ${snapshot.units.length} dept(s) and ${snapshot.people.length} manager(s) to Incruitin account ${accountId}`,
      );
      return;
    }

    await this.request<unknown>(
      'PUT',
      `/accounts/${encodeURIComponent(accountId)}/org`,
      {
        body: snapshot,
        idempotencyKey: `stk-org-${accountId.slice(0, 12)}-${Date.now()}`.slice(
          0,
          64,
        ),
      },
    );
  }

  /**
   * Requests a 10-minute single-use file download link from the document's `link`
   * reference (pinned strictly to `expectedAccountId` to prevent SSRF / cross-account
   * path traversal) and downloads the raw file bytes with a 10 MB cap.
   * Only attaches the Partner Bearer token when the download URL shares the exact
   * HTTPS origin of `INCRUITIN_BASE_URL` (prevents token leakage to third-party hosts).
   */
  async downloadCandidateDocument(
    linkInstruction: string,
    expectedAccountId: string,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    const trimmedLink = linkInstruction.trim();
    const match = CV_LINK_PATH_RE.exec(trimmedLink);
    if (!match || match[1] !== expectedAccountId) {
      throw new IncruitinApiError(
        400,
        'Rejected invalid or cross-account Incruitin document link',
        'invalid_document_link',
      );
    }

    if (this.assertConfiguredOrMock()) {
      return {
        buffer: Buffer.from('%PDF-1.4\n% Mock Incruitin CV\n', 'utf8'),
        contentType: 'application/pdf',
      };
    }

    const rawPath = trimmedLink.replace(/^POST\s+/i, '').trim();
    const linkPath = rawPath.replace(/^\/partner\/v1/, '');

    const linkRes = await this.request<IncruitinDocumentLinkResponse>(
      'POST',
      linkPath,
      {
        body: {},
        idempotencyKey: `stk-doc-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      },
    );

    const downloadUrl =
      linkRes.download_url ||
      (linkRes.file_token
        ? `${this.baseUrl}/files/${encodeURIComponent(linkRes.file_token)}`
        : '');

    if (!downloadUrl || !isSafeHttpsDownloadUrl(downloadUrl)) {
      throw new IncruitinApiError(
        502,
        'Incruitin returned an unsafe or missing document download URL',
        'unsafe_download_url',
      );
    }

    const baseOrigin = new URL(this.baseUrl).origin;
    const downloadOrigin = new URL(downloadUrl).origin;
    const headers: Record<string, string> = {};
    if (downloadOrigin === baseOrigin) {
      const token = await this.getAccessToken();
      headers.Authorization = `Bearer ${token}`;
    }

    const fileRes = await this.http.fetch(
      downloadUrl,
      {
        method: 'GET',
        headers,
        redirect: 'error',
      },
      { circuitBreaker: { name: 'IncruitinFiles' } },
    );

    if (!fileRes.ok) {
      throw new IncruitinApiError(
        fileRes.status,
        `Failed to download Incruitin candidate document (${fileRes.status})`,
      );
    }

    const contentLengthHeader = fileRes.headers.get('content-length');
    if (
      contentLengthHeader &&
      Number(contentLengthHeader) > MAX_DOCUMENT_BYTES
    ) {
      throw new IncruitinApiError(
        413,
        'Candidate document exceeds 10 MB maximum size',
        'file_too_large',
      );
    }

    const arrayBuffer = await fileRes.arrayBuffer();
    if (arrayBuffer.byteLength > MAX_DOCUMENT_BYTES) {
      throw new IncruitinApiError(
        413,
        'Candidate document exceeds 10 MB maximum size',
        'file_too_large',
      );
    }

    return {
      buffer: Buffer.from(arrayBuffer),
      contentType:
        fileRes.headers.get('content-type') || 'application/octet-stream',
    };
  }

  async listEvents(params?: {
    after?: string;
    limit?: number;
  }): Promise<IncruitinEventsListResponse> {
    if (this.assertConfiguredOrMock()) {
      return { events: [], next_cursor: null };
    }

    const qs = new URLSearchParams();
    if (params?.after) qs.set('after', params.after);
    if (params?.limit) qs.set('limit', String(params.limit));
    const query = qs.toString() ? `?${qs.toString()}` : '';

    return this.request<IncruitinEventsListResponse>('GET', `/events${query}`);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    opts?: {
      body?: unknown;
      idempotencyKey?: string;
      actingUserId?: string;
    },
  ): Promise<T> {
    const token = await this.getAccessToken();
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };

    if (opts?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if ((method === 'POST' || method === 'PUT') && opts?.idempotencyKey) {
      headers['Idempotency-Key'] = opts.idempotencyKey;
    }
    if (opts?.actingUserId) {
      headers['Incruitin-Acting-User'] = opts.actingUserId;
    }

    const response = await this.http.fetch(
      url,
      {
        method,
        headers,
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      },
      { circuitBreaker: { name: 'IncruitinPartnerApi' } },
    );

    if (response.status === 204) {
      return undefined as T;
    }

    const json = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      data?: T;
      error?: {
        code?: string;
        message?: string;
        detail?: Record<string, unknown> & { reason?: string };
      };
    };

    if (!response.ok || json.success === false) {
      const reason =
        typeof json.error?.detail?.reason === 'string'
          ? json.error.detail.reason
          : undefined;
      throw new IncruitinApiError(
        response.status,
        json.error?.message ||
          `Incruitin API request failed (${response.status})`,
        reason,
        json.error?.detail,
      );
    }

    return (json.data !== undefined ? json.data : json) as T;
  }

  private deterministicMockUuid(seed: string): string {
    const hex = createHash('sha256').update(seed).digest('hex');
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      `4${hex.slice(13, 16)}`,
      `a${hex.slice(17, 20)}`,
      hex.slice(20, 32),
    ].join('-');
  }
}
