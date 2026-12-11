import type { EntitlementsService } from '../../billing/entitlements.service';
import type { EmailService } from '../../notifications/email.service';
import { PlanUpgradeRequiredException } from '../../billing/plan-upgrade-required.exception';
import type { PrismaService } from '../../database/prisma.service';
import type { DocumentStorage } from '../../people/documents/document-storage';
import type { IncruitinClient } from '../incruitin/incruitin.client';
import type { IncruitinEventEnvelope } from '../incruitin/incruitin.types';
import { IncruitinWebhookService } from './incruitin-webhook.service';

describe('IncruitinWebhookService', () => {
  function setup() {
    const prisma: Record<string, any> = {
      incruitinWebhookEvent: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'row-1' }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      incruitinAccount: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'acct-row-1',
          organizationId: 'org-1',
          status: 'ACTIVE',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          slug: 'acme',
          name: 'Acme Foods Ltd',
        }),
      },
      employee: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({
          id: 'emp-new-1',
          fullName: 'Emeka Obi',
          jobTitle: 'Quality Control Supervisor',
        }),
        update: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
      department: {
        findFirst: jest.fn().mockResolvedValue({ id: 'dept-qa' }),
      },
      invitation: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      document: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 'doc-1' }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      deadLetterEvent: {
        create: jest.fn().mockResolvedValue({ id: 'dlq-1' }),
      },
      member: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      auditEvent: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn(prisma),
      ),
    };

    const entitlements = {
      assertCanAddEmployees: jest.fn().mockResolvedValue(undefined),
    };

    const incruitinClient = {
      downloadCandidateDocument: jest.fn().mockResolvedValue({
        buffer: Buffer.from('%PDF-1.4 mock'),
        contentType: 'application/pdf',
      }),
    };

    const storagePut = jest.fn().mockResolvedValue(undefined);
    const storageDelete = jest.fn().mockResolvedValue(undefined);
    const documentStorage: DocumentStorage = {
      put: storagePut,
      get: jest.fn(),
      delete: storageDelete,
    };

    const emailService = {
      send: jest.fn().mockResolvedValue({ id: 'mail-1' }),
    };

    const service = new IncruitinWebhookService(
      prisma as unknown as PrismaService,
      incruitinClient as unknown as IncruitinClient,
      documentStorage,
      entitlements as unknown as EntitlementsService,
      emailService as unknown as EmailService,
    );

    return {
      service,
      prisma,
      incruitinClient,
      documentStorage,
      storagePut,
      storageDelete,
      entitlements,
      emailService,
    };
  }

  it('creates PENDING_INVITATION employee with 0 salary on candidate.hired and maps freelance -> CONTRACT', async () => {
    const { service, prisma } = setup();

    const event: IncruitinEventEnvelope = {
      id: 'evt_hire_1',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-05T08:00:00.000Z',
      account_id: 'inc-acct-1',
      external_org_id: 'org-1',
      subject: { type: 'candidate', id: 'cand-1', sequence: 9 },
      data: {
        hire_id: 'hire-1',
        job_id: 'job-1',
        person: {
          first_name: 'Emeka',
          last_name: 'Obi',
          email: 'Emeka.Obi@example.com',
          phone: '+2348000000000',
        },
        role: {
          job_title: 'Quality Control Supervisor',
          employment_type: 'freelance',
          start_date: '2027-01-15',
          department: { org_unit_external_id: 'dept-qa', name: 'QA' },
          work_location: 'Ikeja, Lagos',
        },
        documents: [
          {
            kind: 'cv',
            filename: 'Emeka Obi CV.pdf',
            content_type: 'application/pdf',
            link: 'POST /partner/v1/accounts/inc-acct-1/jobs/job-1/candidates/cand-1/cv-link',
          },
        ],
      },
    };

    const result = await service.processEvent(event);

    expect(result).toEqual({
      received: true,
      status: 'PROCESSED',
      eventId: 'evt_hire_1',
    });
    expect(prisma.employee.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-1',
          fullName: 'Emeka Obi',
          email: 'emeka.obi@example.com',
          employmentType: 'CONTRACT',
          status: 'PENDING_INVITATION',
          annualSalaryMinor: BigInt(0),
          salaryAmount: 0,
          hireSource: 'INCRUITIN',
          incruitinHireId: 'hire-1',
          incruitinCandidateId: 'cand-1',
          departmentId: 'dept-qa',
        }),
      }),
    );
  });

  it('deduplicates replayed events by eventId without creating a second employee', async () => {
    const { service, prisma } = setup();
    prisma.incruitinWebhookEvent.findUnique.mockResolvedValue({
      id: 'existing-evt',
      status: 'PROCESSED',
    });

    const result = await service.processEvent({
      id: 'evt_dup_1',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-05T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {},
    });

    expect(result.status).toBe('DUPLICATE');
    expect(prisma.employee.create).not.toHaveBeenCalled();
  });

  it('skips duplicate email without overwriting existing employee and records audit event', async () => {
    const { service, prisma } = setup();
    prisma.employee.findFirst.mockResolvedValue({
      id: 'emp-existing',
      fullName: 'Existing Emeka',
      status: 'ACTIVE',
    });

    const result = await service.processEvent({
      id: 'evt_dup_email',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-05T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {
        hire_id: 'hire-dup-email',
        job_id: 'job-1',
        person: {
          first_name: 'Emeka',
          last_name: 'Obi',
          email: 'emeka@example.com',
        },
        role: {
          job_title: 'Engineer',
          employment_type: 'full_time',
          start_date: '2027-02-01',
        },
      },
    });

    expect(result.status).toBe('IGNORED');
    expect(prisma.employee.create).not.toHaveBeenCalled();
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.hire_duplicate_email',
        }),
      }),
    );
  });

  it('revokes pending invitation and marks pre-hire OFFBOARDED on candidate.hire_cancelled', async () => {
    const { service, prisma } = setup();
    prisma.employee.findFirst.mockResolvedValue({
      id: 'emp-prehire-1',
      fullName: 'Emeka Obi',
      status: 'PENDING_INVITATION',
      invitationAcceptedAt: null,
    });

    const result = await service.processEvent({
      id: 'evt_cancel_1',
      type: 'candidate.hire_cancelled',
      api_version: 'v1',
      occurred_at: '2027-01-06T08:00:00.000Z',
      account_id: 'inc-acct-1',
      subject: { type: 'candidate', id: 'cand-1', sequence: 10 },
      data: { hire_id: 'hire-1' },
    });

    expect(result.status).toBe('PROCESSED');
    expect(prisma.invitation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          employeeId: 'emp-prehire-1',
          status: 'PENDING',
        }),
        data: { status: 'REVOKED' },
      }),
    );
    expect(prisma.employee.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'emp-prehire-1' },
        data: expect.objectContaining({ status: 'OFFBOARDED' }),
      }),
    );
  });

  it('does NOT auto-offboard an already-activated employee on candidate.hire_cancelled', async () => {
    const { service, prisma } = setup();
    prisma.employee.findFirst.mockResolvedValue({
      id: 'emp-active-1',
      fullName: 'Emeka Obi',
      status: 'ACTIVE',
      invitationAcceptedAt: new Date('2027-01-05T12:00:00.000Z'),
    });

    await service.processEvent({
      id: 'evt_cancel_active',
      type: 'candidate.hire_cancelled',
      api_version: 'v1',
      occurred_at: '2027-01-07T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: { hire_id: 'hire-1' },
    });

    expect(prisma.employee.update).not.toHaveBeenCalled();
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.hire_cancelled_after_activation',
        }),
      }),
    );
  });

  it('HSEC-02: ignores candidate.hired for unknown or UNLINKED accounts even if external_org_id is supplied', async () => {
    const { service, prisma } = setup();
    prisma.incruitinAccount.findUnique.mockResolvedValue({
      id: 'acct-unlinked',
      organizationId: 'org-victim',
      status: 'UNLINKED',
    });

    const result = await service.processEvent({
      id: 'evt_unlinked_1',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-08T08:00:00.000Z',
      account_id: 'inc-acct-unlinked',
      external_org_id: 'org-victim',
      data: {
        hire_id: 'hire-unlinked',
        job_id: 'job-1',
        person: {
          first_name: 'Spoofed',
          last_name: 'User',
          email: 'spoof@example.com',
        },
        role: {
          job_title: 'Engineer',
          employment_type: 'full_time',
          start_date: '2027-02-01',
        },
      },
    });

    expect(result.status).toBe('IGNORED');
    expect(prisma.employee.create).not.toHaveBeenCalled();
  });

  it('HSEC-02: rejects webhook when external_org_id does not match linked account organizationId', async () => {
    const { service, prisma } = setup();

    const result = await service.processEvent({
      id: 'evt_mismatch_1',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-08T08:00:00.000Z',
      account_id: 'inc-acct-1',
      external_org_id: 'org-other',
      data: {},
    });

    expect(result.status).toBe('IGNORED');
    expect(prisma.employee.create).not.toHaveBeenCalled();
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.webhook_org_mismatch',
        }),
      }),
    );
  });

  it('HSEC-04: rejects downloaded CV with invalid magic bytes before storing in DocumentStorage', async () => {
    const { service, incruitinClient, storagePut, prisma } = setup();
    incruitinClient.downloadCandidateDocument.mockResolvedValue({
      buffer: Buffer.from('<html><script>alert(1)</script></html>', 'utf8'),
      contentType: 'application/pdf',
    });

    await service.importHireDocumentsAsync(
      'org-1',
      'inc-acct-1',
      'emp-1',
      null,
      [
        {
          kind: 'cv',
          filename: 'malicious.pdf',
          content_type: 'application/pdf',
          link: 'POST /partner/v1/accounts/inc-acct-1/jobs/j-1/candidates/c-1/cv-link',
        },
      ],
    );

    expect(storagePut).not.toHaveBeenCalled();
    expect(prisma.document.create).not.toHaveBeenCalled();
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.cv_import_failed',
        }),
      }),
    );
  });

  it('re-claims and processes a FAILED candidate.hired event on retry instead of returning DUPLICATE', async () => {
    const { service, prisma } = setup();
    const hireEnvelope: IncruitinEventEnvelope = {
      id: 'evt_transient_1',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-08T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {
        hire_id: 'hire_transient_1',
        job_id: 'job_1',
        person: {
          first_name: 'Emeka',
          last_name: 'Obi',
          email: 'emeka.retry@example.com',
        },
        role: {
          job_title: 'QA Supervisor',
          employment_type: 'full_time',
          start_date: '2027-02-01',
        },
      },
    };

    prisma.employee.create.mockRejectedValueOnce(new Error('connection reset'));
    await expect(service.processEvent(hireEnvelope)).rejects.toThrow(
      'connection reset',
    );
    expect(prisma.incruitinWebhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'row-1' },
        data: expect.objectContaining({ status: 'FAILED' }),
      }),
    );

    prisma.incruitinWebhookEvent.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      status: 'FAILED',
    });
    prisma.incruitinWebhookEvent.updateMany.mockResolvedValueOnce({ count: 1 });

    const retryResult = await service.processEvent(hireEnvelope);
    expect(retryResult.status).toBe('PROCESSED');
    expect(prisma.employee.create).toHaveBeenCalledTimes(2);
    expect(prisma.employee.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          employeeNumber: 'ACME-EMP-0001',
        }),
      }),
    );
  });

  it('flags over-plan-limit hires via audit event without dropping or retry-looping the webhook', async () => {
    const { service, prisma, entitlements } = setup();
    entitlements.assertCanAddEmployees.mockRejectedValueOnce(
      new PlanUpgradeRequiredException('Seat limit reached', {
        feature: 'employees',
        currentPlan: 'FREE',
        requiredPlan: 'STARTER',
      }),
    );

    const res = await service.processEvent({
      id: 'evt_cap_1',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-08T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {
        hire_id: 'hire_cap_1',
        job_id: 'job_1',
        person: {
          first_name: 'Tola',
          last_name: 'Ojo',
          email: 'tola@example.com',
        },
        role: { job_title: 'Analyst' },
      },
    });

    expect(res.status).toBe('PROCESSED');
    expect(prisma.employee.create).toHaveBeenCalled();
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.hire_over_plan_limit',
        }),
      }),
    );
  });

  it('reactivates a previously cancelled Incruitin pre-hire on re-hire (new hire_id)', async () => {
    const { service, prisma } = setup();
    prisma.employee.findFirst.mockResolvedValueOnce({
      id: 'emp-cancelled-1',
      fullName: 'Emeka Obi',
      status: 'OFFBOARDED',
      hireSource: 'INCRUITIN',
      userId: null,
      invitationAcceptedAt: null,
    });

    const res = await service.processEvent({
      id: 'evt_rehire_1',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-09T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {
        hire_id: 'hire_new_2',
        job_id: 'job_2',
        person: {
          first_name: 'Emeka',
          last_name: 'Obi',
          email: 'emeka.obi@example.com',
        },
        role: { job_title: 'Lead QA Supervisor' },
      },
    });

    expect(res.status).toBe('PROCESSED');
    expect(prisma.employee.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'emp-cancelled-1' },
        data: expect.objectContaining({
          status: 'PENDING_INVITATION',
          incruitinHireId: 'hire_new_2',
          jobTitle: 'Lead QA Supervisor',
        }),
      }),
    );
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.candidate_rehired',
        }),
      }),
    );
  });

  it('scrubs stored payloads, deletes storage files, marks FAILED rows IGNORED, and deletes cancelled pre-hire on candidate.erased', async () => {
    const { service, prisma, storageDelete } = setup();
    prisma.employee.findFirst.mockResolvedValueOnce({ id: 'emp-erased-1' });
    prisma.document.findMany.mockResolvedValueOnce([
      {
        id: 'doc-1',
        storageKey: 'org/org-1/employees/emp-erased-1/incruitin/cv.pdf',
      },
    ]);

    const res = await service.processEvent({
      id: 'evt_erased_1',
      type: 'candidate.erased',
      api_version: 'v1',
      occurred_at: '2027-01-10T08:00:00.000Z',
      account_id: 'inc-acct-1',
      subject: { type: 'candidate', id: 'cand-erased-1', sequence: 10 },
      data: {},
    });

    expect(res.status).toBe('PROCESSED');
    expect(prisma.incruitinWebhookEvent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-1', subjectId: 'cand-erased-1' },
      }),
    );
    expect(prisma.incruitinWebhookEvent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          subjectId: 'cand-erased-1',
          status: { in: ['FAILED', 'RECEIVED', 'PROCESSING'] },
        }),
        data: expect.objectContaining({ status: 'IGNORED' }),
      }),
    );
    expect(storageDelete).toHaveBeenCalledWith(
      'org/org-1/employees/emp-erased-1/incruitin/cv.pdf',
    );
    expect(prisma.document.deleteMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', employeeId: 'emp-erased-1' },
    });
    expect(prisma.employee.delete).toHaveBeenCalledWith({
      where: { id: 'emp-erased-1' },
    });
  });

  it('re-claims a stale PROCESSING row left behind by a crash instead of returning DUPLICATE', async () => {
    const { service, prisma } = setup();
    prisma.incruitinWebhookEvent.findUnique.mockResolvedValueOnce({
      id: 'row-stale',
      status: 'PROCESSING',
      claimedAt: new Date(Date.now() - 5 * 60 * 1000),
      attempts: 0,
    });

    const res = await service.processEvent({
      id: 'evt_stale_1',
      type: 'ping',
      api_version: 'v1',
      occurred_at: '2027-01-10T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {},
    });

    expect(res.status).toBe('PROCESSED');
    expect(prisma.incruitinWebhookEvent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'row-stale' }),
        data: expect.objectContaining({ status: 'PROCESSING' }),
      }),
    );
  });

  it('short-circuits a fresh PROCESSING row as DUPLICATE', async () => {
    const { service, prisma } = setup();
    prisma.incruitinWebhookEvent.findUnique.mockResolvedValueOnce({
      id: 'row-fresh',
      status: 'PROCESSING',
      claimedAt: new Date(),
      attempts: 0,
    });

    const res = await service.processEvent({
      id: 'evt_fresh_1',
      type: 'ping',
      api_version: 'v1',
      occurred_at: '2027-01-10T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {},
    });

    expect(res.status).toBe('DUPLICATE');
    expect(prisma.incruitinWebhookEvent.updateMany).not.toHaveBeenCalled();
  });

  it('routes repeatedly failing events to DeadLetterEvent and marks DEAD_LETTERED on attempt 5', async () => {
    const { service, prisma } = setup();
    prisma.incruitinWebhookEvent.findUnique.mockResolvedValueOnce({
      id: 'row-poison',
      status: 'FAILED',
      claimedAt: null,
      attempts: 4,
    });
    prisma.employee.create.mockRejectedValueOnce(new Error('DB exploded'));

    await expect(
      service.processEvent({
        id: 'evt_poison_1',
        type: 'candidate.hired',
        api_version: 'v1',
        occurred_at: '2027-01-10T08:00:00.000Z',
        account_id: 'inc-acct-1',
        data: {
          hire_id: 'hire_poison',
          job_id: 'job_1',
          person: {
            first_name: 'Ada',
            last_name: 'Lovelace',
            email: 'ada@example.com',
          },
          role: { job_title: 'Engineer' },
        },
      }),
    ).rejects.toThrow('DB exploded');

    expect(prisma.deadLetterEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          originalId: 'row-poison',
          eventType: 'incruitin.webhook.candidate.hired',
          retryCount: 5,
        }),
      }),
    );
    expect(prisma.incruitinWebhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'row-poison' },
        data: expect.objectContaining({
          status: 'DEAD_LETTERED',
          attempts: 5,
          nextAttemptAt: null,
        }),
      }),
    );
  });

  it('never drops candidate.erased or candidate.hire_cancelled due to a higher-sequence stage_changed event', async () => {
    const { service, prisma } = setup();

    // 1. candidate.erased bypasses sequence guard completely
    await service.processEvent({
      id: 'evt_erased_seq',
      type: 'candidate.erased',
      api_version: 'v1',
      occurred_at: '2027-01-10T08:00:00.000Z',
      account_id: 'inc-acct-1',
      subject: { type: 'candidate', id: 'cand-1', sequence: 1 },
      data: {},
    });
    expect(prisma.incruitinWebhookEvent.findFirst).not.toHaveBeenCalled();

    // 2. candidate.hire_cancelled only checks for higher-sequence candidate.hired
    await service.processEvent({
      id: 'evt_cancel_seq',
      type: 'candidate.hire_cancelled',
      api_version: 'v1',
      occurred_at: '2027-01-10T08:00:00.000Z',
      account_id: 'inc-acct-1',
      subject: { type: 'candidate', id: 'cand-1', sequence: 2 },
      data: { hire_id: 'hire_1' },
    });
    expect(prisma.incruitinWebhookEvent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          eventType: 'candidate.hired',
        }),
      }),
    );
  });

  it('omits candidate email PII from hiring.hire_duplicate_email audit rows', async () => {
    const { service, prisma } = setup();
    prisma.employee.findFirst.mockResolvedValueOnce({
      id: 'emp-existing-99',
      fullName: 'Existing Person',
      status: 'ACTIVE',
      hireSource: 'MANUAL',
      userId: 'usr-99',
      invitationAcceptedAt: new Date(),
    });

    const res = await service.processEvent({
      id: 'evt_dup_email_pii',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-10T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {
        hire_id: 'hire_dup_99',
        job_id: 'job_1',
        person: {
          first_name: 'Secret',
          last_name: 'Candidate',
          email: 'secret.candidate@example.com',
        },
        role: { job_title: 'Analyst' },
      },
    });

    expect(res.status).toBe('IGNORED');
    const auditCall = prisma.auditEvent.create.mock.calls[0][0].data;
    expect(auditCall.action).toBe('hiring.hire_duplicate_email');
    expect(auditCall.description).not.toContain('secret.candidate@example.com');
    expect(auditCall.changes).not.toHaveProperty('email');
    expect(auditCall.changes.existingEmployeeId).toBe('emp-existing-99');
  });

  it('checks plan seat cap when reactivating a cancelled pre-hire and notifies HR if over cap', async () => {
    const { service, prisma, entitlements, emailService } = setup();
    prisma.employee.findFirst.mockResolvedValueOnce({
      id: 'emp-cancelled-cap',
      fullName: 'Emeka Obi',
      status: 'OFFBOARDED',
      hireSource: 'INCRUITIN',
      userId: null,
      invitationAcceptedAt: null,
    });
    entitlements.assertCanAddEmployees.mockRejectedValueOnce(
      new PlanUpgradeRequiredException('Seat cap exceeded', {
        feature: 'employees',
        currentPlan: 'FREE',
        requiredPlan: 'STARTER',
      }),
    );
    prisma.member.findMany.mockResolvedValueOnce([
      { user: { email: 'hr@acme.com', name: 'HR Lead' } },
    ]);

    const res = await service.processEvent({
      id: 'evt_rehire_over_cap',
      type: 'candidate.hired',
      api_version: 'v1',
      occurred_at: '2027-01-10T08:00:00.000Z',
      account_id: 'inc-acct-1',
      data: {
        hire_id: 'hire_rehire_cap',
        job_id: 'job_2',
        person: {
          first_name: 'Emeka',
          last_name: 'Obi',
          email: 'emeka.obi@example.com',
        },
        role: { job_title: 'Lead QA' },
      },
    });

    expect(res.status).toBe('PROCESSED');
    expect(entitlements.assertCanAddEmployees).toHaveBeenCalledWith('org-1', 1);
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'hiring.hire_over_plan_limit',
        }),
      }),
    );
    await new Promise((r) => setImmediate(r));
    expect(emailService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'hr@acme.com',
      }),
    );
  });
});
