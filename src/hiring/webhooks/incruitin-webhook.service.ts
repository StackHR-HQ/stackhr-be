import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client';
import { USER_ROLES } from '../../auth/auth.constants';
import { EntitlementsService } from '../../billing/entitlements.service';
import { PlanUpgradeRequiredException } from '../../billing/plan-upgrade-required.exception';
import {
  computeNextEmployeeNumber,
  getOrgPrefix,
} from '../../common/utils/employee-number.util';
import { PrismaService } from '../../database/prisma.service';
import { runBypassingTenantContext } from '../../database/tenant-context';
import { EmailService } from '../../notifications/email.service';
import { validateDocumentFile } from '../../people/documents/document-file-validation';
import {
  DOCUMENT_STORAGE,
  type DocumentStorage,
} from '../../people/documents/document-storage';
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
const MAX_EMPLOYEE_NUMBER_RETRIES = 3;
export const WEBHOOK_PROCESSING_LEASE_MS = 2 * 60 * 1000;
export const MAX_WEBHOOK_RETRY_ATTEMPTS = 5;

function isEmployeeNumberUniqueConflict(err: unknown): boolean {
  const e = err as { code?: string; meta?: { target?: unknown } };
  if (e?.code !== 'P2002') return false;
  const target = e.meta?.target;
  if (Array.isArray(target)) {
    return target.includes('employeeNumber');
  }
  if (typeof target === 'string') {
    return target.includes('employeeNumber');
  }
  return false;
}

@Injectable()
export class IncruitinWebhookService {
  private readonly logger = new Logger(IncruitinWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly incruitinClient: IncruitinClient,
    @Optional()
    @Inject(DOCUMENT_STORAGE)
    private readonly documentStorage?: DocumentStorage,
    @Optional()
    private readonly entitlements?: EntitlementsService,
    @Optional()
    private readonly emailService?: EmailService,
  ) {}

  /**
   * Unified event processor for both signed webhooks and the catch-up event poller.
   * Deduplicates by `event.id` (re-claiming FAILED, RECEIVED, or stale PROCESSING
   * rows on retry), routes repeatedly failing events to DeadLetterEvent, tracks
   * per-subject `sequence` ordering, and executes stateful handlers for account
   * setup, hire handoff, hire cancellation, and candidate erasure.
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
      const now = new Date();
      const staleCutoff = new Date(now.getTime() - WEBHOOK_PROCESSING_LEASE_MS);

      // 1. Idempotency / deduplication check by eventId.
      // Short-circuit terminal states (PROCESSED, IGNORED, DEAD_LETTERED) and
      // freshly-claimed PROCESSING rows. FAILED, RECEIVED, or stale PROCESSING
      // rows (crash mid-flight) are atomically re-claimed.
      const existing = await this.prisma.incruitinWebhookEvent.findUnique({
        where: { eventId },
        select: { id: true, status: true, claimedAt: true, attempts: true },
      });

      let eventRowId: string | null = null;
      let currentAttempts = 0;

      if (existing) {
        if (
          existing.status === 'PROCESSED' ||
          existing.status === 'IGNORED' ||
          existing.status === 'DEAD_LETTERED'
        ) {
          return { received: true, status: 'DUPLICATE', eventId };
        }

        if (
          existing.status === 'PROCESSING' &&
          existing.claimedAt &&
          existing.claimedAt.getTime() >= staleCutoff.getTime()
        ) {
          return { received: true, status: 'DUPLICATE', eventId };
        }

        const claimed = await this.prisma.incruitinWebhookEvent.updateMany({
          where: {
            id: existing.id,
            OR: [
              { status: { in: ['FAILED', 'RECEIVED'] } },
              { status: 'PROCESSING', claimedAt: null },
              { status: 'PROCESSING', claimedAt: { lt: staleCutoff } },
            ],
          },
          data: {
            status: 'PROCESSING',
            claimedAt: now,
            errorMessage: null,
          },
        });
        if (claimed.count !== 1) {
          return { received: true, status: 'DUPLICATE', eventId };
        }
        eventRowId = existing.id;
        currentAttempts = existing.attempts ?? 0;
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
        if (eventRowId) {
          await this.markEvent(
            eventRowId,
            'IGNORED',
            'external_org_id mismatch',
          );
        }
        return { received: true, status: 'IGNORED', eventId };
      }

      // 2. Persist event record first if not re-claimed (unique eventId guards concurrent retries)
      if (!eventRowId) {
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
                : now,
              status: 'PROCESSING',
              claimedAt: now,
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
      }

      // 3. Per-subject sequence ordering guard: skip stale out-of-order events.
      // - `candidate.erased` is NEVER skipped (legal obligation).
      // - `candidate.hired` is only superseded by a higher-sequence `candidate.hire_cancelled`.
      // - `candidate.hire_cancelled` is only superseded by a higher-sequence `candidate.hired`
      //   (never by informational events like `candidate.stage_changed`).
      if (
        eventType !== 'candidate.erased' &&
        organizationId &&
        envelope.subject?.type &&
        envelope.subject?.id &&
        typeof envelope.subject.sequence === 'number'
      ) {
        const supersedingTypeFilter =
          eventType === 'candidate.hired'
            ? { eventType: 'candidate.hire_cancelled' }
            : eventType === 'candidate.hire_cancelled'
              ? { eventType: 'candidate.hired' }
              : {};

        const newerEvent = await this.prisma.incruitinWebhookEvent.findFirst({
          where: {
            organizationId,
            subjectType: envelope.subject.type,
            subjectId: envelope.subject.id,
            sequence: { gt: envelope.subject.sequence },
            status: 'PROCESSED',
            ...supersedingTypeFilter,
          },
          select: { id: true },
        });

        if (newerEvent) {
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
            await this.handleCandidateErased(
              organizationId,
              envelope,
              eventId,
              eventRowId,
            );
          }
        }

        // Track latest processed eventId on account
        if (linkedAccount && eventType !== 'ping') {
          await this.prisma.incruitinAccount
            .update({
              where: { id: linkedAccount.id },
              data: { lastEventId: eventId },
            })
            .catch((err: unknown) =>
              this.logger.warn(
                `Failed updating lastEventId on account ${linkedAccount.id}: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
        }

        await this.markEvent(eventRowId, finalStatus, note);
        return { received: true, status: finalStatus, eventId };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Failed processing Incruitin event ${eventId} (${eventType}): ${msg}`,
        );
        await this.recordFailure(
          eventRowId,
          organizationId,
          eventType,
          envelope,
          currentAttempts,
          err,
          msg,
        );
        throw err;
      }
    });
  }

  private async checkEmployeeSeatCap(
    organizationId: string,
    hireId: string,
  ): Promise<{ overPlanLimit: boolean; planLimitMessage: string | null }> {
    if (!this.entitlements) {
      return { overPlanLimit: false, planLimitMessage: null };
    }
    try {
      await this.entitlements.assertCanAddEmployees(organizationId, 1);
      return { overPlanLimit: false, planLimitMessage: null };
    } catch (err: unknown) {
      if (err instanceof PlanUpgradeRequiredException) {
        this.logger.warn(
          `Incruitin hire ${hireId} for org ${organizationId} exceeds plan seat cap: ${err.message}`,
        );
        return { overPlanLimit: true, planLimitMessage: err.message };
      }
      throw err;
    }
  }

  private async notifyHrOverPlanLimit(
    organizationId: string,
    hireId: string,
    employeeName: string,
    jobTitle: string,
    planLimitMessage: string,
  ): Promise<void> {
    if (!this.emailService) return;
    try {
      const admins = await this.prisma.member.findMany({
        where: {
          organizationId,
          role: { in: [USER_ROLES.BUSINESS_OWNER, USER_ROLES.HR_ADMIN] },
        },
        include: {
          user: { select: { email: true, name: true } },
        },
      });
      for (const admin of admins) {
        const email = admin.user?.email;
        if (!email) continue;
        await this.emailService.send({
          to: email,
          subject: `Action required: Plan seat limit reached for new hire ${employeeName}`,
          text: `Hi ${admin.user?.name ?? 'there'},\n\n${employeeName} (${jobTitle}) was hired via Incruitin and saved as a pending pre-hire in StackHR, but your organization has exceeded its current plan seat limit.\n\nDetails: ${planLimitMessage}\n\nPlease upgrade your plan or offboard an unused seat before sending their onboarding invitation.`,
          html: `<p>Hi ${admin.user?.name ?? 'there'},</p><p><strong>${employeeName}</strong> (${jobTitle}) was hired via Incruitin and saved as a pending pre-hire in StackHR, but your organization has exceeded its current plan seat limit.</p><p><strong>Details:</strong> ${planLimitMessage}</p><p>Please upgrade your plan or offboard an unused seat before sending their onboarding invitation.</p>`,
          idempotencyKey: `incruitin-over-cap:${organizationId}:${hireId}:${email}`,
        });
      }
    } catch (err: unknown) {
      this.logger.warn(
        `Failed sending over-plan-limit notification for hire ${hireId} in org ${organizationId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private isCancelledUnactivatedIncruitinPreHire(emp: {
    hireSource?: string | null;
    status: string;
    userId?: string | null;
    invitationAcceptedAt?: Date | null;
  }): boolean {
    return (
      emp.hireSource === 'INCRUITIN' &&
      emp.status === 'OFFBOARDED' &&
      !emp.userId &&
      !emp.invitationAcceptedAt
    );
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

    // Idempotent check by incruitinHireId
    const existingByHireId = await this.prisma.employee.findUnique({
      where: { incruitinHireId: hireId },
      select: {
        id: true,
        fullName: true,
        status: true,
        hireSource: true,
        userId: true,
        invitationAcceptedAt: true,
      },
    });
    if (existingByHireId) {
      if (this.isCancelledUnactivatedIncruitinPreHire(existingByHireId)) {
        return this.reactivateCancelledPreHire(
          organizationId,
          existingByHireId.id,
          hireId,
          fullName,
          email,
          employmentType,
          startDate,
          departmentId,
          managerId,
          envelope,
        );
      }
      return {
        status: 'PROCESSED',
        note: 'Employee already created for hire_id',
      };
    }

    // Case-insensitive duplicate email guard: reactivate cancelled Incruitin pre-hires;
    // never overwrite active/existing employees.
    const existingByEmail = await this.prisma.employee.findFirst({
      where: {
        organizationId,
        email: { equals: email, mode: 'insensitive' },
      },
      select: {
        id: true,
        fullName: true,
        status: true,
        hireSource: true,
        userId: true,
        invitationAcceptedAt: true,
      },
    });
    if (existingByEmail) {
      if (this.isCancelledUnactivatedIncruitinPreHire(existingByEmail)) {
        return this.reactivateCancelledPreHire(
          organizationId,
          existingByEmail.id,
          hireId,
          fullName,
          email,
          employmentType,
          startDate,
          departmentId,
          managerId,
          envelope,
        );
      }

      // Store employee ID only (no candidate email PII in immutable audit logs)
      await this.prisma.auditEvent.create({
        data: {
          organizationId,
          actorUserId: data.confirmed_by?.external_user_id ?? 'incruitin',
          action: 'hiring.hire_duplicate_email',
          targetType: 'employee',
          targetId: existingByEmail.id,
          employeeId: existingByEmail.id,
          description: `Incruitin hire (${hireId}) needs HR review: matches existing employee ${existingByEmail.id}`,
          changes: {
            incruitinHireId: hireId,
            existingEmployeeId: existingByEmail.id,
            existingStatus: existingByEmail.status,
            needsHrReview: true,
          },
        },
      });
      return {
        status: 'IGNORED',
        note: `Duplicate email matches existing employee ${existingByEmail.id}`,
      };
    }

    // Check plan employee seat cap without failing the webhook into a retry loop.
    // Over-cap hires are saved as PENDING_INVITATION (so no hire is lost), gated
    // before onboarding invitations can be sent, and flagged to HR.
    const { overPlanLimit, planLimitMessage } = await this.checkEmployeeSeatCap(
      organizationId,
      hireId,
    );

    const jobTitle = data.role.job_title.trim();

    // Compute employeeNumber inside the transaction and retry on unique collision
    let employee: { id: string; fullName: string; jobTitle: string } | null =
      null;
    for (
      let attempt = 1;
      attempt <= MAX_EMPLOYEE_NUMBER_RETRIES;
      attempt += 1
    ) {
      try {
        employee = await this.prisma.$transaction(async (tx) => {
          const [org, existingNumbers] = await Promise.all([
            tx.organization.findUnique({
              where: { id: organizationId },
              select: { slug: true, name: true },
            }),
            tx.employee.findMany({
              where: { organizationId, employeeNumber: { not: null } },
              select: { employeeNumber: true },
            }),
          ]);
          const prefix = getOrgPrefix(org);
          const employeeNumber = computeNextEmployeeNumber(
            prefix,
            existingNumbers,
          );

          const created = await tx.employee.create({
            data: {
              organizationId,
              employeeNumber,
              fullName,
              email,
              phone: data.person.phone ?? null,
              jobTitle,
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
              incruitinJobTitle: jobTitle,
            },
            select: { id: true, fullName: true, jobTitle: true },
          });

          await tx.auditEvent.create({
            data: {
              organizationId,
              actorUserId: data.confirmed_by?.external_user_id ?? 'incruitin',
              action: overPlanLimit
                ? 'hiring.hire_over_plan_limit'
                : 'hiring.candidate_hired',
              targetType: 'employee',
              targetId: created.id,
              employeeId: created.id,
              description: overPlanLimit
                ? `Hired with Incruitin · ${created.jobTitle} (${created.fullName}) — over plan seat limit (${planLimitMessage})`
                : `Hired with Incruitin · ${created.jobTitle} (${created.fullName}) — awaiting salary & onboarding invitation`,
              changes: {
                hireSource: 'INCRUITIN',
                incruitinHireId: hireId,
                jobId: data.job_id,
                startDate: data.role.start_date,
                employmentType,
                employeeNumber,
                ...(overPlanLimit
                  ? { overPlanLimit: true, planLimitMessage }
                  : {}),
              },
            },
          });

          return created;
        });
        break;
      } catch (err: unknown) {
        if (
          attempt < MAX_EMPLOYEE_NUMBER_RETRIES &&
          isEmployeeNumberUniqueConflict(err)
        ) {
          continue;
        }
        throw err;
      }
    }

    if (!employee) {
      throw new Error('Failed to create employee record');
    }

    if (overPlanLimit && planLimitMessage) {
      void this.notifyHrOverPlanLimit(
        organizationId,
        hireId,
        employee.fullName,
        employee.jobTitle,
        planLimitMessage,
      );
    }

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

  private async reactivateCancelledPreHire(
    organizationId: string,
    employeeId: string,
    hireId: string,
    fullName: string,
    email: string,
    employmentType: string,
    startDate: Date,
    departmentId: string | null,
    managerId: string | null,
    envelope: IncruitinEventEnvelope<CandidateHiredData>,
  ): Promise<{ status: 'PROCESSED'; note: string }> {
    const data = envelope.data;
    const jobTitle = data.role.job_title.trim();

    // Reactivating moves the employee from OFFBOARDED back to PENDING_INVITATION (a seat-holding status)
    const { overPlanLimit, planLimitMessage } = await this.checkEmployeeSeatCap(
      organizationId,
      hireId,
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.employee.update({
        where: { id: employeeId },
        data: {
          fullName,
          email,
          phone: data.person.phone ?? null,
          jobTitle,
          incruitinJobTitle: jobTitle,
          employmentType,
          startDate,
          workLocation: data.role.work_location ?? null,
          departmentId,
          department: data.role.department?.name ?? null,
          managerId,
          status: 'PENDING_INVITATION',
          incruitinHireId: hireId,
          incruitinCandidateId: envelope.subject?.id ?? null,
        },
      });

      await tx.auditEvent.create({
        data: {
          organizationId,
          actorUserId: data.confirmed_by?.external_user_id ?? 'incruitin',
          action: overPlanLimit
            ? 'hiring.hire_over_plan_limit'
            : 'hiring.candidate_rehired',
          targetType: 'employee',
          targetId: employeeId,
          employeeId,
          description: overPlanLimit
            ? `Re-hired with Incruitin · ${jobTitle} (${fullName}) — over plan seat limit (${planLimitMessage})`
            : `Re-hired with Incruitin · ${jobTitle} (${fullName}) after prior cancellation`,
          changes: {
            hireSource: 'INCRUITIN',
            incruitinHireId: hireId,
            jobId: data.job_id,
            startDate: data.role.start_date,
            employmentType,
            ...(overPlanLimit ? { overPlanLimit: true, planLimitMessage } : {}),
          },
        },
      });
    });

    if (overPlanLimit && planLimitMessage) {
      void this.notifyHrOverPlanLimit(
        organizationId,
        hireId,
        fullName,
        jobTitle,
        planLimitMessage,
      );
    }

    const docs = Array.isArray(data.documents)
      ? data.documents.slice(0, MAX_IMPORTED_DOCS_PER_HIRE)
      : [];
    if (docs.length > 0 && this.documentStorage) {
      void this.importHireDocumentsAsync(
        organizationId,
        envelope.account_id,
        employeeId,
        data.confirmed_by?.external_user_id ?? null,
        docs,
      );
    }

    return {
      status: 'PROCESSED',
      note: 'Reactivated previously cancelled Incruitin pre-hire',
    };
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
   * Purges candidate PII held in StackHR on `candidate.erased`:
   * 1. Scrubs raw `payload` on all prior webhook events for this subject and
   *    marks any non-terminal rows IGNORED so they never wedge the retry queue.
   * 2. Deletes stored files from DocumentStorage and deletes any cancelled,
   *    never-activated Incruitin pre-hire and its imported document rows.
   */
  private async handleCandidateErased(
    organizationId: string,
    envelope: IncruitinEventEnvelope,
    eventId: string,
    currentEventRowId: string,
  ): Promise<void> {
    const candidateId = envelope.subject?.id;

    if (candidateId) {
      const erasedAt = new Date();
      await this.prisma.incruitinWebhookEvent.updateMany({
        where: {
          organizationId,
          subjectId: candidateId,
        },
        data: {
          payload: {
            erased: true,
            erasedAt: erasedAt.toISOString(),
          },
        },
      });

      // Mark any prior FAILED/RECEIVED/PROCESSING rows for this candidate as IGNORED
      // so scrubbed payloads never linger in the retry queue.
      await this.prisma.incruitinWebhookEvent.updateMany({
        where: {
          organizationId,
          subjectId: candidateId,
          id: { not: currentEventRowId },
          status: { in: ['FAILED', 'RECEIVED', 'PROCESSING'] },
        },
        data: {
          status: 'IGNORED',
          processedAt: erasedAt,
          nextAttemptAt: null,
          errorMessage: 'Candidate erased before processing',
        },
      });

      const preHire = await this.prisma.employee.findFirst({
        where: {
          organizationId,
          incruitinCandidateId: candidateId,
          hireSource: 'INCRUITIN',
          status: 'OFFBOARDED',
          userId: null,
          invitationAcceptedAt: null,
        },
        select: { id: true },
      });

      if (preHire) {
        const docs = await this.prisma.document.findMany({
          where: { organizationId, employeeId: preHire.id },
          select: { id: true, storageKey: true },
        });

        if (this.documentStorage) {
          for (const doc of docs) {
            if (doc.storageKey) {
              await this.documentStorage.delete(doc.storageKey);
            }
          }
        }

        await this.prisma.document.deleteMany({
          where: { organizationId, employeeId: preHire.id },
        });
        await this.prisma.employee.delete({ where: { id: preHire.id } });
      }
    }

    await this.prisma.auditEvent.create({
      data: {
        organizationId,
        actorUserId: 'incruitin',
        action: 'hiring.candidate_erased',
        targetType: 'incruitin_candidate',
        targetId: candidateId ?? eventId,
        description: `Candidate data erased in Incruitin (${candidateId ?? 'unknown'}); stored event payloads and files scrubbed`,
      },
    });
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
        await runBypassingTenantContext(() =>
          this.prisma.auditEvent.create({
            data: {
              organizationId,
              actorUserId: uploadedByUserId ?? 'incruitin',
              action: 'hiring.cv_import_failed',
              targetType: 'employee',
              targetId: employeeId,
              employeeId,
              description: `Failed to import ${doc.kind || 'document'} from Incruitin (${msg}); HR can re-fetch from Incruitin`,
              changes: {
                kind: doc.kind ?? 'cv',
                filename: doc.filename ?? null,
                error: msg,
              },
            },
          }),
        ).catch((auditErr: unknown) =>
          this.logger.error(
            `Failed recording cv_import_failed audit event: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
          ),
        );
      }
    }
  }

  private async markEvent(
    id: string,
    status: 'PROCESSED' | 'IGNORED',
    errorMessage?: string | null,
  ): Promise<void> {
    await this.prisma.incruitinWebhookEvent.update({
      where: { id },
      data: {
        status,
        processedAt: new Date(),
        nextAttemptAt: null,
        errorMessage: errorMessage ?? null,
      },
    });
  }

  private async recordFailure(
    eventRowId: string,
    organizationId: string | null,
    eventType: string,
    envelope: IncruitinEventEnvelope,
    previousAttempts: number,
    err: unknown,
    errorMessage: string,
  ): Promise<void> {
    const nextAttempts = previousAttempts + 1;
    const now = new Date();

    if (nextAttempts >= MAX_WEBHOOK_RETRY_ATTEMPTS) {
      await this.prisma.deadLetterEvent.create({
        data: {
          id: randomUUID(),
          organizationId: organizationId ?? 'unknown',
          originalId: eventRowId,
          eventType: `incruitin.webhook.${eventType}`,
          aggregateType: 'incruitin_webhook_event',
          aggregateId: eventRowId,
          payload: envelope as unknown as Prisma.InputJsonValue,
          failureReason: errorMessage,
          stackTrace: err instanceof Error ? err.stack : undefined,
          retryCount: nextAttempts,
        },
      });

      await this.prisma.incruitinWebhookEvent.update({
        where: { id: eventRowId },
        data: {
          status: 'DEAD_LETTERED',
          attempts: nextAttempts,
          nextAttemptAt: null,
          processedAt: now,
          errorMessage,
        },
      });
      return;
    }

    const delayMs = Math.min(
      60 * 60 * 1000,
      2 * 60 * 1000 * Math.pow(2, nextAttempts - 1),
    );
    await this.prisma.incruitinWebhookEvent.update({
      where: { id: eventRowId },
      data: {
        status: 'FAILED',
        attempts: nextAttempts,
        nextAttemptAt: new Date(now.getTime() + delayMs),
        processedAt: now,
        errorMessage,
      },
    });
  }
}
