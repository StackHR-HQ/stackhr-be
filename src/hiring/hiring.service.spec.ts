import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import type { PrismaService } from '../database/prisma.service';
import { HiringService } from './hiring.service';
import type { IncruitinClient } from './incruitin/incruitin.client';
import { IncruitinApiError } from './incruitin/incruitin.types';

describe('HiringService', () => {
  const hrUser: AuthenticatedUser = {
    id: 'usr-1',
    name: 'Bisi Adewale',
    email: 'bisi.adewale@acmefoods.com',
    userType: 'BUSINESS',
    role: 'HR_ADMIN',
    organizationId: 'org-1',
  };

  function setup() {
    const prisma = {
      incruitinAccount: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      incruitinUserLink: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({
          id: 'link-1',
          incruitinUserId: 'inc-usr-1',
          role: 'admin',
          status: 'ACTIVE',
        }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'org-1',
          name: 'Acme Foods Ltd',
          industry: 'Food Production',
        }),
      },
      department: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'dept-1', name: 'Operations', parentDepartmentId: null },
          { id: 'dept-qa', name: 'QA', parentDepartmentId: 'dept-1' },
        ]),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'emp-mgr-1',
            fullName: 'Funke Adeyemi',
            jobTitle: 'Head of Operations',
            departmentId: 'dept-1',
          },
        ]),
      },
      member: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([{ userId: 'usr-mgr-1' }]),
      },
      incruitinWebhookEvent: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      auditEvent: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
    };

    const incruitinClient = {
      isMockMode: jest.fn().mockReturnValue(true),
      createAccount: jest.fn().mockResolvedValue({
        account_id: 'inc-acct-1',
        external_org_id: 'org-1',
        state: 'active',
        owner: {
          user_id: 'inc-owner-1',
          external_user_id: 'usr-1',
          role: 'owner',
        },
        company: { state: 'not_verified' },
        careers_page: null,
      }),
      addUser: jest.fn().mockResolvedValue({
        user_id: 'inc-usr-2',
        external_user_id: 'usr-2',
        role: 'admin',
        state: 'active',
      }),
      mintLoginLink: jest.fn().mockResolvedValue({
        url: 'https://incruitin.com/partner-login#t=abc',
        expires_at: '2026-12-06T12:01:00Z',
      }),
      syncOrgStructure: jest.fn().mockResolvedValue(undefined),
      removeUser: jest.fn().mockResolvedValue(undefined),
      updateUser: jest.fn().mockResolvedValue(undefined),
      unlinkAccount: jest.fn().mockResolvedValue(undefined),
    };

    const service = new HiringService(
      prisma as unknown as PrismaService,
      incruitinClient as unknown as IncruitinClient,
    );

    return { service, prisma, incruitinClient };
  }

  it('rejects shared role-inbox emails when enabling Hiring (Guide §3 First Owner rule)', async () => {
    const { service } = setup();
    await expect(
      service.enableHiring({ ...hrUser, email: 'hr@acmefoods.com' }, {}),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects STACKHR_ADMIN staff from enabling Hiring on a client org', async () => {
    const { service } = setup();
    await expect(
      service.enableHiring(
        { ...hrUser, userType: 'STACKHR_ADMIN', role: 'STACKHR_ADMIN' },
        {},
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('enables Hiring, creates Owner link, and syncs departments/managers without contact details', async () => {
    const { service, prisma, incruitinClient } = setup();
    prisma.incruitinAccount.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        id: 'acct-1',
        organizationId: 'org-1',
        incruitinAccountId: 'inc-acct-1',
        status: 'ACTIVE',
        companyVerified: false,
        careersPageUrl: null,
        workEmailDomain: 'acmefoods.com',
        lastOrgSyncedAt: null,
      });

    await service.enableHiring(hrUser, { state: 'Lagos', city: 'Ikeja' });

    expect(incruitinClient.createAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        external_org_id: 'org-1',
        owner: expect.objectContaining({
          external_user_id: 'usr-1',
          first_name: 'Bisi',
          last_name: 'Adewale',
        }),
      }),
      'stk-prov-org-1',
    );

    expect(incruitinClient.syncOrgStructure).toHaveBeenCalledWith(
      'inc-acct-1',
      {
        units: [
          {
            external_id: 'dept-1',
            name: 'Operations',
            parent_external_id: null,
          },
          {
            external_id: 'dept-qa',
            name: 'QA',
            parent_external_id: 'dept-1',
          },
        ],
        people: [
          {
            external_id: 'emp-mgr-1',
            name: 'Funke Adeyemi',
            title: 'Head of Operations',
            unit_external_id: 'dept-1',
          },
        ],
      },
    );
  });

  it('blocks EMPLOYEE role from minting a Hiring login link', async () => {
    const { service } = setup();
    await expect(
      service.mintLoginLink({ ...hrUser, role: 'EMPLOYEE' }, {}),
    ).rejects.toThrow(ForbiddenException);
  });

  it('blocks MANAGER without explicit Hiring grant from minting a login link', async () => {
    const { service, prisma } = setup();
    prisma.incruitinAccount.findUnique.mockResolvedValue({
      id: 'acct-1',
      incruitinAccountId: 'inc-acct-1',
      status: 'ACTIVE',
    });

    await expect(
      service.mintLoginLink({ ...hrUser, role: 'MANAGER' }, {}),
    ).rejects.toThrow(ForbiddenException);
  });

  it('auto-provisions HR_ADMIN on first login-link request and returns one-time URL', async () => {
    const { service, prisma, incruitinClient } = setup();
    prisma.incruitinAccount.findUnique.mockResolvedValue({
      id: 'acct-1',
      incruitinAccountId: 'inc-acct-1',
      status: 'ACTIVE',
    });

    const result = await service.mintLoginLink(hrUser, { next: '/jobs' });

    expect(incruitinClient.addUser).toHaveBeenCalled();
    expect(result).toEqual({
      url: 'https://incruitin.com/partner-login#t=abc',
      expiresAt: '2026-12-06T12:01:00Z',
    });
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.login_link_minted',
        }),
      }),
    );
  });

  it('HSEC-03: blocks MANAGER without active IncruitinUserLink from reading GET /hiring/activity', async () => {
    const { service } = setup();
    await expect(
      service.getActivity({ ...hrUser, role: 'MANAGER' }, 20),
    ).rejects.toThrow(ForbiddenException);
  });

  it('HSEC-03: strips raw candidate PII (email, phone, CV links) from GET /hiring/activity', async () => {
    const { service, prisma } = setup();
    prisma.incruitinWebhookEvent.findMany.mockResolvedValue([
      {
        id: 'row-1',
        eventId: 'evt-1',
        eventType: 'candidate.hired',
        subjectType: 'candidate',
        subjectId: 'cand-1',
        sequence: 9,
        occurredAt: new Date('2027-01-05T08:00:00Z'),
        status: 'PROCESSED',
        payload: {
          data: {
            person: {
              email: 'secret@example.com',
              phone: '+2348000000000',
            },
            role: { job_title: 'Backend Engineer' },
            documents: [{ link: 'POST /partner/v1/.../cv-link' }],
          },
        },
      },
    ]);

    const res = await service.getActivity(hrUser, 10);
    expect(res.items).toHaveLength(1);
    const item = res.items[0] as Record<string, unknown>;
    expect(item.payload).toBeUndefined();
    expect(item.summary).toEqual({ jobTitle: 'Backend Engineer' });
    expect(JSON.stringify(res)).not.toContain('secret@example.com');
    expect(JSON.stringify(res)).not.toContain('+2348000000000');
  });

  it('lists active and link-pending Hiring users while excluding REMOVED links', async () => {
    const { service, prisma } = setup();
    const createdAt = new Date('2026-12-06T12:00:00Z');
    const updatedAt = new Date('2026-12-06T12:05:00Z');
    prisma.incruitinUserLink.findMany.mockResolvedValue([
      {
        id: 'link-1',
        userId: 'usr-1',
        incruitinUserId: 'inc-usr-1',
        role: 'owner',
        status: 'ACTIVE',
        createdAt,
        updatedAt,
        user: { name: 'Bisi Adewale', email: 'bisi.adewale@acmefoods.com' },
      },
      {
        id: 'link-2',
        userId: 'usr-2',
        incruitinUserId: 'inc-usr-2',
        role: 'staff',
        status: 'LINK_PENDING',
        createdAt,
        updatedAt,
        user: { name: 'Tunde Bello', email: 'tunde.bello@acmefoods.com' },
      },
    ]);

    const res = await service.listUsers(hrUser);

    expect(prisma.incruitinUserLink.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        status: { not: 'REMOVED' },
      },
      include: {
        user: {
          select: {
            name: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(res).toEqual({
      items: [
        {
          id: 'link-1',
          userId: 'usr-1',
          incruitinUserId: 'inc-usr-1',
          name: 'Bisi Adewale',
          email: 'bisi.adewale@acmefoods.com',
          role: 'owner',
          status: 'ACTIVE',
          createdAt,
          updatedAt,
        },
        {
          id: 'link-2',
          userId: 'usr-2',
          incruitinUserId: 'inc-usr-2',
          name: 'Tunde Bello',
          email: 'tunde.bello@acmefoods.com',
          role: 'staff',
          status: 'LINK_PENDING',
          createdAt,
          updatedAt,
        },
      ],
    });
  });

  it('returns an empty list from GET /hiring/users when no users have access yet', async () => {
    const { service } = setup();
    await expect(service.listUsers(hrUser)).resolves.toEqual({ items: [] });
  });

  it('includes machine-readable code and details.reason on 409 email_in_use / domain_taken', async () => {
    const { service, incruitinClient } = setup();
    incruitinClient.createAccount.mockRejectedValueOnce(
      new IncruitinApiError(409, 'Email in use', 'email_in_use'),
    );

    await expect(service.enableHiring(hrUser, {})).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        code: 'email_in_use',
        details: { reason: 'email_in_use' },
      }),
    });

    incruitinClient.createAccount.mockRejectedValueOnce(
      new IncruitinApiError(409, 'Domain taken', 'domain_taken'),
    );

    await expect(service.enableHiring(hrUser, {})).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        code: 'domain_taken',
        details: { reason: 'domain_taken' },
      }),
    });
  });

  it('auto-revokes Incruitin seat when a StackHR member is removed or demoted to EMPLOYEE', async () => {
    const { service, prisma, incruitinClient } = setup();
    prisma.incruitinAccount.findUnique.mockResolvedValue({
      id: 'acct-1',
      incruitinAccountId: 'inc-acct-1',
      status: 'ACTIVE',
    });
    prisma.incruitinUserLink.findUnique.mockResolvedValue({
      id: 'link-2',
      userId: 'usr-2',
      incruitinUserId: 'inc-usr-2',
      role: 'staff',
      status: 'ACTIVE',
    });

    await service.handleMemberRemoved({
      organizationId: 'org-1',
      userId: 'usr-2',
      actorUserId: 'usr-1',
    });

    expect(incruitinClient.removeUser).toHaveBeenCalledWith(
      'inc-acct-1',
      'inc-usr-2',
    );
    expect(prisma.incruitinUserLink.update).toHaveBeenCalledWith({
      where: { id: 'link-2' },
      data: { status: 'REMOVED' },
    });
  });

  it('records owner_transfer_required audit alert if removed member is Incruitin owner', async () => {
    const { service, prisma, incruitinClient } = setup();
    prisma.incruitinAccount.findUnique.mockResolvedValue({
      id: 'acct-1',
      incruitinAccountId: 'inc-acct-1',
      status: 'ACTIVE',
    });
    prisma.incruitinUserLink.findUnique.mockResolvedValue({
      id: 'link-owner',
      userId: 'usr-1',
      incruitinUserId: 'inc-owner-1',
      role: 'owner',
      status: 'ACTIVE',
    });

    await service.handleMemberRemoved({
      organizationId: 'org-1',
      userId: 'usr-1',
      actorUserId: 'usr-admin',
    });

    expect(incruitinClient.removeUser).not.toHaveBeenCalled();
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.owner_transfer_required',
        }),
      }),
    );
  });

  it('records hiring.access_revoke_failed and re-throws when Incruitin removal fails so Outbox retries', async () => {
    const { service, prisma, incruitinClient } = setup();
    prisma.incruitinAccount.findUnique.mockResolvedValueOnce({
      id: 'acct-1',
      incruitinAccountId: 'inc-acct-1',
      status: 'ACTIVE',
    });
    prisma.incruitinUserLink.findUnique.mockResolvedValueOnce({
      id: 'link-2',
      incruitinUserId: 'inc-usr-2',
      role: 'staff',
      status: 'ACTIVE',
    });
    incruitinClient.removeUser.mockRejectedValueOnce(
      new Error('Incruitin 503'),
    );

    await expect(
      service.handleMemberRemoved({
        organizationId: 'org-1',
        userId: 'usr-2',
        actorUserId: 'usr-admin',
      }),
    ).rejects.toThrow('Incruitin 503');

    expect(prisma.incruitinUserLink.update).not.toHaveBeenCalled();
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.access_revoke_failed',
        }),
      }),
    );
  });

  it('reconcileRevokedSeats revokes ACTIVE non-owner links for removed or demoted users', async () => {
    const { service, prisma, incruitinClient } = setup();
    prisma.incruitinAccount.findUnique
      .mockResolvedValueOnce({
        id: 'acct-1',
        incruitinAccountId: 'inc-acct-1',
        status: 'ACTIVE',
      })
      .mockResolvedValueOnce({
        id: 'acct-1',
        incruitinAccountId: 'inc-acct-1',
        status: 'ACTIVE',
      });
    prisma.incruitinUserLink.findMany.mockResolvedValueOnce([
      {
        id: 'link-removed',
        userId: 'usr-gone',
        incruitinUserId: 'inc-usr-gone',
        role: 'staff',
        status: 'ACTIVE',
      },
      {
        id: 'link-ok',
        userId: 'usr-hr',
        incruitinUserId: 'inc-usr-hr',
        role: 'admin',
        status: 'ACTIVE',
      },
    ]);
    prisma.member.findMany.mockResolvedValueOnce([
      { userId: 'usr-hr', role: 'HR_ADMIN' },
    ]);
    prisma.incruitinUserLink.findUnique.mockResolvedValueOnce({
      id: 'link-removed',
      userId: 'usr-gone',
      incruitinUserId: 'inc-usr-gone',
      role: 'staff',
      status: 'ACTIVE',
    });

    const revokedCount = await service.reconcileRevokedSeats('org-1');
    expect(revokedCount).toBe(1);
    expect(incruitinClient.removeUser).toHaveBeenCalledWith(
      'inc-acct-1',
      'inc-usr-gone',
    );
  });
});
