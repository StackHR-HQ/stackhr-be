import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { runBypassingTenantContext } from '../../database/tenant-context';
import {
  DOCUMENT_STORAGE,
  type DocumentStorage,
} from '../../people/documents/document-storage';
import { validateDocumentFile } from '../../people/documents/document-file-validation';
import { IncruitinClient } from '../incruitin/incruitin.client';
import type {
  CandidateHireCancelledData,
  CandidateHiredData,
  CandidateHiredDocumentRef,
  IncruitinEventEnvelope,
} from '../incruitin/incruitin.types';

const EMPLOYMENT_TYPE_MAP: Record<string, string> = {
  full_time: 'FULL_TIME',
  'full-time': 'FULL_TIME',
  part_time: 'PART_TIME',
  'part-time': 'PART_TIME',
  contract: 'CONTRACT',
  freelance: 'CONTRACT',
  internship: 'INTERN',
  intern: 'INTERN',
};

const MAX_IMPORTED_DOCS_PER_HIRE = 5;

@Injectable()
export class IncruitinWebhookService {
  private readonly logger = new Logger(IncruitinWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly incruitinClient: IncruitinClient,
    @Optional()
    @Inject(DOCUMENT_STORAGE)
    private readonly documentStorage?: DocumentStorage,
  ) {}

  /**
   * Unified event processor for both signed webhooks and the catch-up event poller.
   * Deduplicates by `event.id`, tracks per-subject `sequence` ordering, and executes
   * stateful handlers for account setup, hire handoff, hire cancellation, and erasure.
   */
  async processEvent(
    envelope: IncruitinEventEnvelope,
  ): Promise<{ received: true; status: string; eventId: string }> {
    const eventId = envelope?.id;
    const eventType = envelope?.type;

    if (!eventId || !eventType) {
      return {
        received: true,
        status: 'IGNORED',
        eventId: eventId ?? 'unknown',
      };
    }

    return runBypassingTenantContext(async () => {
      // 1. Idempotency / deduplication check by eventId
      const existing = await this.prisma.incruitinWebhookEvent.findUnique({
        where: { eventId },
        select: { id: true, status: true },
      });

      if (existing) {
        return { received: true, status: 'DUPLICATE', eventId };
      }

      // Resolve StackHR organizationId EXCLUSIVELY from a non-UNLINKED IncruitinAccount (HSEC-02).
      // Never trust an unverified external_org_id fallback from the webhook payload.
      const linkedAccount = envelope.account_id
        ? await this.prisma.incruitinAccount.findUnique({
            where: { incruitinAccountId: envelope.account_id },
            select: { id: true, organizationId: true, status: true },
          })
        : null;

      const isActiveLink = Boolean(
        linkedAccount && linkedAccount.status !== 'UNLINKED',
      );
      const organizationId = isActiveLink
        ? linkedAccount!.organizationId
        : null;

      // Detect cross-tenant external_org_id mismatch
      if (
        isActiveLink &&
        envelope.external_org_id &&
        envelope.external_org_id !== linkedAccount!.organizationId
      ) {
        this.logger.warn(
          `Incruitin webhook ${eventId} org mismatch: account ${envelope.account_id} belongs to ${linkedAccount!.organizationId}, payload claimed ${envelope.external_org_id}`,
        );
        await this.prisma.auditEvent.create({
          data: {
            organizationId: linkedAccount!.organizationId,
            actorUserId: 'incruitin',
            action: 'hiring.webhook_org_mismatch',
            targetType: 'incruitin_webhook_event',
            targetId: eventId,
            description: `Rejected Incruitin webhook ${eventId} due to external_org_id mismatch`,
            changes: {
              claimedOrgId: envelope.external_org_id,
              actualOrgId: linkedAccount!.organizationId,
              eventType,
            },
          },
        });
        return { received: true, status: 'IGNORED', eventId };
      }

      // 2. Persist event record first (unique eventId guards concurrent retries)
      let eventRowId: string;
      try {
        const created = await this.prisma.incruitinWebhookEvent.create({
          data: {
            eventId,
            eventType,
            incruitinAccountId: envelope.account_id ?? 'unknown',
            organizationId,
            subjectType: envelope.subject?.type ?? null,
            subjectId: envelope.subject?.id ?? null,
            sequence:
              typeof envelope.subject?.sequence === 'number'
                ? envelope.subject.sequence
                : null,
            occurredAt: envelope.occurred_at
              ? new Date(envelope.occurred_at)
              : new Date(),
            status: 'RECEIVED',
            payload: envelope as unknown as Prisma.InputJsonValue,
          },
          select: { id: true },
        });
        eventRowId = created.id;
      } catch (err: unknown) {
        // Handle concurrent race on unique eventId
        const code = (err as { code?: string })?.code;
        if (code === 'P2002') {
          return { received: true, status: 'DUPLICATE', eventId };
        }
        throw err;
      }

      // 3. Per-subject sequence ordering guard: skip stale out-of-order events
      if (
        organizationId &&
        envelope.subject?.type &&
        envelope.subject?.id &&
        typeof envelope.subject.sequence === 'number'
      ) {
        const newerEvent = await this.prisma.incruitinWebhookEvent.findFirst({
          where: {
            organizationId,
            subjectType: envelope.subject.type,
            subjectId: envelope.subject.id,
            sequence: { gt: envelope.subject.sequence },
            status: 'PROCESSED',
          },
          select: { id: true },
        });

        if (newerEvent && eventType !== 'candidate.hired') {
          await this.markEvent(
            eventRowId,
            'IGNORED',
            'Superseded by higher sequence',
          );
          return { received: true, status: 'IGNORED', eventId };
        }
      }

      // 4. Route event by type
      try {
        let finalStatus: 'PROCESSED' | 'IGNORED' = 'PROCESSED';
        let note: string | null = null;

        if (eventType === 'ping') {
          finalStatus = 'PROCESSED';
        } else if (eventType === 'account.company_verified' && linkedAccount) {
          await this.prisma.incruitinAccount.update({
            where: { id: linkedAccount.id },
            data: { companyVerified: true, lastEventId: eventId },
          });
        } else if (
          eventType === 'account.careers_page_ready' &&
          linkedAccount
        ) {
          const careersUrl =
            typeof envelope.data?.careers_page === 'string'
              ? envelope.data.careers_page
              : typeof envelope.data?.public_url === 'string'
                ? envelope.data.public_url
                : null;
          await this.prisma.incruitinAccount.update({
            where: { id: linkedAccount.id },
            data: {
              ...(careersUrl ? { careersPageUrl: careersUrl } : {}),
              lastEventId: eventId,
            },
          });
        } else if (eventType === 'candidate.hired') {
          if (!organizationId) {
            finalStatus = 'IGNORED';
            note =
              'Unknown Incruitin account; no matching StackHR organization';
          } else {
            const hireOutcome = await this.handleCandidateHired(
              organizationId,
              envelope as unknown as IncruitinEventEnvelope<CandidateHiredData>,
            );
            finalStatus = hireOutcome.status;
            note = hireOutcome.note ?? null;
          }
        } else if (eventType === 'candidate.hire_cancelled') {
          if (organizationId) {
            await this.handleCandidateHireCancelled(organizationId, envelope);
          }
        } else if (eventType === 'candidate.erased') {
          if (organizationId) {
            await this.prisma.auditEvent.create({
              data: {
                organizationId,
                actorUserId: 'incruitin',
                action: 'hiring.candidate_erased',
                targetType: 'incruitin_candidate',
                targetId: envelope.subject?.id ?? eventId,
                description: `Candidate data erased in Incruitin (${envelope.subject?.id ?? 'unknown'})`,
              },
            });
          }
        }

        // Track latest processed eventId on account for poller bookmark
        if (linkedAccount && eventType !== 'ping') {
          await this.prisma.incruitinAccount
            .update({
              where: { id: linkedAccount.id },
              data: { lastEventId: eventId },
            })
            .catch(() => undefined);
        }

        await this.markEvent(eventRowId, finalStatus, note);
        return { received: true, status: finalStatus, eventId };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Failed processing Incruitin event ${eventId} (${eventType}): ${msg}`,
        );
        await this.markEvent(eventRowId, 'FAILED', msg);
        throw err;
      }
    });
  }

  private async handleCandidateHired(
    organizationId: string,
    envelope: IncruitinEventEnvelope<CandidateHiredData>,
  ): Promise<{ status: 'PROCESSED' | 'IGNORED'; note?: string }> {
    const data = envelope.data;
    const hireId = data?.hire_id;
    const email = data?.person?.email?.trim().toLowerCase();

    if (
      !hireId ||
      !email ||
      !data.person?.first_name ||
      !data.role?.job_title
    ) {
      return {
        status: 'IGNORED',
        note: 'Incomplete candidate.hired payload (missing required fields)',
      };
    }

    // Idempotent check by incruitinHireId
    const existingByHireId = await this.prisma.employee.findUnique({
      where: { incruitinHireId: hireId },
      select: { id: true },
    });
    if (existingByHireId) {
      return {
        status: 'PROCESSED',
        note: 'Employee already created for hire_id',
      };
    }

    // Duplicate email guard: never overwrite an existing employee
    const existingByEmail = await this.prisma.employee.findFirst({
      where: { organizationId, email },
      select: { id: true, fullName: true, status: true },
    });
    if (existingByEmail) {
      await this.prisma.auditEvent.create({
        data: {
          organizationId,
          actorUserId: data.confirmed_by?.external_user_id ?? 'incruitin',
          action: 'hiring.hire_duplicate_email',
          targetType: 'employee',
          targetId: existingByEmail.id,
          employeeId: existingByEmail.id,
          description: `Incruitin hire (${hireId}) skipped because an employee with email ${email} already exists`,
          changes: {
            incruitinHireId: hireId,
            email,
            existingStatus: existingByEmail.status,
          },
        },
      });
      return {
        status: 'IGNORED',
        note: `Duplicate email ${email} already exists in organization`,
      };
    }

    // Resolve optional departmentId & managerId safely within the same org
    let departmentId: string | null = null;
    const rawDeptId = data.role.department?.org_unit_external_id;
    if (rawDeptId) {
      const dept = await this.prisma.department.findFirst({
        where: { id: rawDeptId, organizationId },
        select: { id: true },
      });
      if (dept) departmentId = dept.id;
    }

    let managerId: string | null = null;
    const rawManagerId = data.role.reporting_manager?.person_external_id;
    if (rawManagerId) {
      const mgr = await this.prisma.employee.findFirst({
        where: { id: rawManagerId, organizationId },
        select: { id: true },
      });
      if (mgr) managerId = mgr.id;
    }

    const fullName =
      `${data.person.first_name.trim()} ${data.person.last_name?.trim() ?? ''}`.trim();
    const employmentType =
      EMPLOYMENT_TYPE_MAP[data.role.employment_type?.toLowerCase() ?? ''] ??
      'FULL_TIME';
    const startDate = data.role.start_date
      ? new Date(`${data.role.start_date}T00:00:00.000Z`)
      : new Date();

    const employee = await this.prisma.employee.create({
      data: {
        organizationId,
        fullName,
        email,
        phone: data.person.phone ?? null,
        jobTitle: data.role.job_title.trim(),
        employmentType,
        startDate,
        workLocation: data.role.work_location ?? null,
        departmentId,
        department: data.role.department?.name ?? null,
        managerId,
        status: 'PENDING_INVITATION',
        annualSalaryMinor: BigInt(0),
        salaryAmount: 0,
        hireSource: 'INCRUITIN',
        incruitinHireId: hireId,
        incruitinCandidateId: envelope.subject?.id ?? null,
        incruitinJobTitle: data.role.job_title.trim(),
      },
      select: { id: true, fullName: true, jobTitle: true },
    });

    await this.prisma.auditEvent.create({
      data: {
        organizationId,
        actorUserId: data.confirmed_by?.external_user_id ?? 'incruitin',
        action: 'hiring.candidate_hired',
        targetType: 'employee',
        targetId: employee.id,
        employeeId: employee.id,
        description: `Hired with Incruitin · ${employee.jobTitle} (${employee.fullName}) — awaiting salary & onboarding invitation`,
        changes: {
          hireSource: 'INCRUITIN',
          incruitinHireId: hireId,
          jobId: data.job_id,
          startDate: data.role.start_date,
          employmentType,
        },
      },
    });

    // Fetch CV / offer letter asynchronously so the webhook returns 200 OK well under 10s
    const docs = Array.isArray(data.documents)
      ? data.documents.slice(0, MAX_IMPORTED_DOCS_PER_HIRE)
      : [];
    if (docs.length > 0 && this.documentStorage) {
      void this.importHireDocumentsAsync(
        organizationId,
        envelope.account_id,
        employee.id,
        data.confirmed_by?.external_user_id ?? null,
        docs,
      );
    }

    return { status: 'PROCESSED' };
  }

  private async handleCandidateHireCancelled(
    organizationId: string,
    envelope: IncruitinEventEnvelope<CandidateHireCancelledData>,
  ): Promise<void> {
    const hireId = envelope.data?.hire_id;
    const candidateId = envelope.data?.candidate_id ?? envelope.subject?.id;

    const employee = hireId
      ? await this.prisma.employee.findFirst({
          where: { organizationId, incruitinHireId: hireId },
          select: {
            id: true,
            fullName: true,
            status: true,
            invitationAcceptedAt: true,
          },
        })
      : candidateId
        ? await this.prisma.employee.findFirst({
            where: { organizationId, incruitinCandidateId: candidateId },
            select: {
              id: true,
              fullName: true,
              status: true,
              invitationAcceptedAt: true,
            },
          })
        : null;

    if (!employee) {
      return;
    }

    if (employee.invitationAcceptedAt === null) {
      await this.prisma.invitation.updateMany({
        where: {
          organizationId,
          employeeId: employee.id,
          status: 'PENDING',
        },
        data: { status: 'REVOKED' },
      });

      await this.prisma.employee.update({
        where: { id: employee.id },
        data: {
          status: 'OFFBOARDED',
          invitationToken: null,
        },
      });

      await this.prisma.auditEvent.create({
        data: {
          organizationId,
          actorUserId: 'incruitin',
          action: 'hiring.hire_cancelled',
          targetType: 'employee',
          targetId: employee.id,
          employeeId: employee.id,
          description: `Hire cancelled in Incruitin for ${employee.fullName}; pending onboarding invitation withdrawn`,
        },
      });
    } else {
      await this.prisma.auditEvent.create({
        data: {
          organizationId,
          actorUserId: 'incruitin',
          action: 'hiring.hire_cancelled_after_activation',
          targetType: 'employee',
          targetId: employee.id,
          employeeId: employee.id,
          description: `Hire cancelled in Incruitin for already-active employee ${employee.fullName}; manual HR review required`,
        },
      });
    }
  }

  /**
   * Downloads candidate CV / offer letter from Incruitin's 10-minute single-use link,
   * validates size & magic bytes via validateDocumentFile (HSEC-04), and stores it in
   * StackHR's DocumentStorage without blocking the webhook response.
   */
  public async importHireDocumentsAsync(
    organizationId: string,
    incruitinAccountId: string,
    employeeId: string,
    uploadedByUserId: string | null,
    docs: CandidateHiredDocumentRef[],
  ): Promise<void> {
    if (!this.documentStorage) return;

    for (const doc of docs.slice(0, MAX_IMPORTED_DOCS_PER_HIRE)) {
      if (!doc.link) continue;
      try {
        const downloaded = await this.incruitinClient.downloadCandidateDocument(
          doc.link,
          incruitinAccountId,
        );
        const safeName = (
          doc.filename || `${doc.kind || 'document'}.pdf`
        ).replace(/[^a-zA-Z0-9._ -]/g, '_');
        const mimeType = (
          doc.content_type ||
          downloaded.contentType ||
          'application/pdf'
        )
          .split(';')[0]
          .trim()
          .toLowerCase();

        validateDocumentFile({
          originalname: safeName,
          mimetype: mimeType,
          size: downloaded.buffer.length,
          buffer: downloaded.buffer,
        });

        const storageKey = `org/${organizationId}/employees/${employeeId}/incruitin/${randomUUID()}-${safeName}`;

        await this.documentStorage.put({
          key: storageKey,
          body: downloaded.buffer,
          contentType: mimeType,
        });

        await runBypassingTenantContext(() =>
          this.prisma.document.create({
            data: {
              organizationId,
              employeeId,
              scope: 'EMPLOYEE',
              name:
                doc.kind === 'offer_letter'
                  ? `Offer Letter — ${safeName}`
                  : `CV — ${safeName}`,
              category: doc.kind === 'offer_letter' ? 'Contract' : 'Other',
              visibility: 'Employee and HR',
              storageKey,
              fileName: safeName,
              mimeType,
              sizeBytes: downloaded.buffer.length,
              uploadedByUserId: uploadedByUserId ?? 'incruitin',
            },
          }),
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Async import of Incruitin ${doc.kind} for employee ${employeeId} failed: ${msg}`,
        );
      }
    }
  }

  private async markEvent(
    id: string,
    status: 'PROCESSED' | 'IGNORED' | 'FAILED',
    errorMessage?: string | null,
  ): Promise<void> {
    await this.prisma.incruitinWebhookEvent.update({
      where: { id },
      data: {
        status,
        processedAt: new Date(),
        errorMessage: errorMessage ?? null,
      },
    });
  }
}
