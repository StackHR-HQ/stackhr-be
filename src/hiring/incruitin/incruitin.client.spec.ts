import { ServiceUnavailableException } from '@nestjs/common';
import { ResilientHttpClient } from '../../common/resilience/resilient-client';
import { IncruitinClient } from './incruitin.client';
import { IncruitinApiError } from './incruitin.types';

describe('IncruitinClient', () => {
  const originalEnv = process.env.NODE_ENV;
  const originalId = process.env.INCRUITIN_CLIENT_ID;
  const originalSecret = process.env.INCRUITIN_CLIENT_SECRET;
  const originalMock = process.env.INCRUITIN_MOCK_MODE;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    delete process.env.INCRUITIN_CLIENT_ID;
    delete process.env.INCRUITIN_CLIENT_SECRET;
    delete process.env.INCRUITIN_MOCK_MODE;
  });

  afterAll(() => {
    process.env.NODE_ENV = originalEnv;
    if (originalId === undefined) delete process.env.INCRUITIN_CLIENT_ID;
    else process.env.INCRUITIN_CLIENT_ID = originalId;
    if (originalSecret === undefined)
      delete process.env.INCRUITIN_CLIENT_SECRET;
    else process.env.INCRUITIN_CLIENT_SECRET = originalSecret;
    if (originalMock === undefined) delete process.env.INCRUITIN_MOCK_MODE;
    else process.env.INCRUITIN_MOCK_MODE = originalMock;
  });

  it('runs in mock mode in non-production when INCRUITIN_CLIENT_ID / SECRET are not set', async () => {
    const client = new IncruitinClient(new ResilientHttpClient());
    expect(client.isMockMode()).toBe(true);

    const acct = await client.createAccount({
      external_org_id: 'org-1',
      company: { name: 'Acme Ltd' },
      owner: {
        external_user_id: 'usr-1',
        email: 'bisi@acme.com',
        first_name: 'Bisi',
        last_name: 'Adewale',
      },
    });
    expect(acct.account_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(acct.owner?.role).toBe('owner');

    const link = await client.mintLoginLink(
      acct.account_id,
      acct.owner!.user_id,
    );
    expect(link.url).toContain('#t=');

    const doc = await client.downloadCandidateDocument(
      `POST /partner/v1/accounts/${acct.account_id}/jobs/j-1/candidates/c-1/cv-link`,
      acct.account_id,
    );
    expect(doc.contentType).toBe('application/pdf');
    expect(doc.buffer.toString('utf8')).toContain('%PDF');
  });

  it('HSEC-01: rejects cross-account or path-traversal cv-link instructions', async () => {
    const client = new IncruitinClient(new ResilientHttpClient());

    await expect(
      client.downloadCandidateDocument(
        'POST /partner/v1/accounts/other-acct/jobs/j-1/candidates/c-1/cv-link',
        'my-acct',
      ),
    ).rejects.toThrow(IncruitinApiError);

    await expect(
      client.downloadCandidateDocument(
        'POST /partner/v1/accounts/my-acct/../../oauth/token',
        'my-acct',
      ),
    ).rejects.toThrow(IncruitinApiError);

    await expect(
      client.downloadCandidateDocument(
        'POST https://evil.com/steal',
        'my-acct',
      ),
    ).rejects.toThrow(IncruitinApiError);
  });

  it('HSEC-07: fails closed in production when credentials are missing and INCRUITIN_MOCK_MODE is not true', async () => {
    process.env.NODE_ENV = 'production';
    const client = new IncruitinClient(new ResilientHttpClient());

    expect(client.isMockMode()).toBe(false);
    await expect(client.mintLoginLink('acct-1', 'user-1')).rejects.toThrow(
      ServiceUnavailableException,
    );

    process.env.INCRUITIN_MOCK_MODE = 'true';
    expect(client.isMockMode()).toBe(true);
  });
});
