import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { USER_ROLES, USER_TYPES } from '../auth/auth.constants';
import type { AuthenticatedUser } from '../auth/auth.types';
import { PrismaService } from '../database/prisma.service';
import { runBypassingTenantContext } from '../database/tenant-context';
import type {
  EnableHiringDto,
  GrantHiringAccessDto,
  MintLoginLinkDto,
} from './dto/hiring.dto';
import { IncruitinClient } from './incruitin/incruitin.client';
import {
  IncruitinApiError,
  type IncruitinAccountResponse,
  type IncruitinOrgSnapshotPayload,
  type IncruitinRole,
} from './incruitin/incruitin.types';

const SHARED_INBOX_PREFIXES = new Set([
  'admin',
  'careers',
  'contact',
  'hello',
  'hr',
  'info',
  'jobs',
  'no-reply',
  'noreply',
  'office',
  'support',
  'team',
]);

const AUTO_PROVISION_ROLES = new Set<string>([
  USER_ROLES.BUSINESS_OWNER,
  USER_ROLES.BUSINESS_ADMIN,
  USER_ROLES.HR_ADMIN,
]);

@Injectable()
export class HiringService {
  private readonly logger = new Logger(HiringService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly incruitinClient: IncruitinClient,
  ) {}

  private requireOrgId(user: AuthenticatedUser): string {
    if (!user.organizationId) {
      throw new ForbiddenException(
        'An active organization context is required',
      );
    }
    return user.organizationId;
  }

  private splitName(fullName: string): { firstName: string; lastName: string } {
    const trimmed = (fullName || '').trim();
    if (!trimmed) {
      return { firstName: 'Hiring', lastName: 'Lead' };
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length === 1) {
      return { firstName: parts[0], lastName: parts[0] };
    }
    return {
      firstName: parts[0],
      lastName: parts.slice(1).join(' '),
    };
  }

  private assertNamedClientOwner(user: AuthenticatedUser): void {
    if (user.userType !== USER_TYPES.BUSINESS) {
      throw new ForbiddenException(
        'The first Hiring Owner must be a named client user, never StackHR staff',
      );
    }
    const localPart = (user.email.split('@')[0] || '').trim().toLowerCase();
    if (!localPart || SHARED_INBOX_PREFIXES.has(localPart)) {
      throw new BadRequestException(
        'Please enable Hiring from a named personal work email rather than a shared inbox (e.g. info@ or hr@)',
      );
    }
  }

  async getStatus(user: AuthenticatedUser) {
    const organizationId = this.requireOrgId(user);
    const [account, userLink] = await Promise.all([
      this.prisma.incruitinAccount.findUnique({
        where: { organizationId },
      }),
      this.prisma.incruitinUserLink.findUnique({
        where: {
          organizationId_userId: { organizationId, userId: user.id },
        },
      }),
    ]);

    const roleEligible =
      AUTO_PROVISION_ROLES.has(user.role ?? '') ||
      (user.role === USER_ROLES.MANAGER && userLink?.status === 'ACTIVE');

    return {
      enabled: Boolean(account && account.status !== 'UNLINKED'),
      mockMode: this.incruitinClient.isMockMode(),
      account: account
        ? {
            id: account.id,
            incruitinAccountId: account.incruitinAccountId,
            status: account.status,
            companyVerified: account.companyVerified,
            careersPageUrl: account.careersPageUrl,
            workEmailDomain: account.workEmailDomain,
            lastOrgSyncedAt: account.lastOrgSyncedAt,
          }
        : null,
      userAccess: {
        canOpenHiring: Boolean(
          account && account.status === 'ACTIVE' && roleEligible,
        ),
        role: userLink?.role ?? null,
        status: userLink?.status ?? null,
      },
    };
  }

  async enableHiring(user: AuthenticatedUser, dto: EnableHiringDto) {
    const organizationId = this.requireOrgId(user);
    this.assertNamedClientOwner(user);

    const existing = await this.prisma.incruitinAccount.findUnique({
      where: { organizationId },
    });
    if (existing && existing.status !== 'UNLINKED') {
      return this.getStatus(user);
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true, industry: true },
    });
    if (!org) {
      throw new NotFoundException('Organization not found');
    }

    const emailDomain = (user.email.split('@')[1] || '').trim().toLowerCase();
    const workEmailDomain =
      dto.workEmailDomain?.trim().toLowerCase() || emailDomain;
    const { firstName, lastName } = this.splitName(user.name);

    const idempotencyKey =
      existing?.status === 'UNLINKED'
        ? `stk-prov-${organizationId}-${randomUUID().slice(0, 8)}`
        : `stk-prov-${organizationId}`;

    let remote: IncruitinAccountResponse;
    try {
      remote = await this.incruitinClient.createAccount(
        {
          external_org_id: organizationId,
          company: {
            name: org.name,
            work_email_domain: workEmailDomain || undefined,
            country: dto.country || 'Nigeria',
            state: dto.state,
            city: dto.city,
            industry: org.industry ? [org.industry] : undefined,
            website: dto.website,
          },
          owner: {
            external_user_id: user.id,
            email: user.email,
            first_name: firstName,
            last_name: lastName,
            timezone: dto.timezone || 'Africa/Lagos',
          },
        },
        idempotencyKey,
      );
    } catch (err: unknown) {
      if (err instanceof IncruitinApiError) {
        if (err.reason === 'email_in_use') {
          throw new ConflictException({
            message:
              'Your email already has an Incruitin account. Check your inbox for an email from Incruitin to approve linking it to StackHR.',
            code: 'email_in_use',
            details: { reason: 'email_in_use' },
          });
        }
        if (err.reason === 'domain_taken') {
          throw new ConflictException({
            message:
              'This company email domain is already verified on another Incruitin account. Contact support to link accounts.',
            code: 'domain_taken',
            details: { reason: 'domain_taken' },
          });
        }
      }
      throw err;
    }

    const status = remote.state === 'link_pending' ? 'LINK_PENDING' : 'ACTIVE';

    await this.prisma.incruitinAccount.upsert({
      where: { organizationId },
      create: {
        organizationId,
        incruitinAccountId: remote.account_id,
        status,
        companyVerified: remote.company?.state === 'verified',
        careersPageUrl: remote.careers_page ?? null,
        workEmailDomain: workEmailDomain || null,
        enabledByUserId: user.id,
      },
      update: {
        incruitinAccountId: remote.account_id,
        status,
        companyVerified: remote.company?.state === 'verified',
        careersPageUrl: remote.careers_page ?? null,
        workEmailDomain: workEmailDomain || null,
        enabledByUserId: user.id,
      },
    });

    if (remote.owner?.user_id) {
      await this.prisma.incruitinUserLink.upsert({
        where: { organizationId_userId: { organizationId, userId: user.id } },
        create: {
          organizationId,
          userId: user.id,
          incruitinUserId: remote.owner.user_id,
          role: 'owner',
          status,
        },
        update: {
          incruitinUserId: remote.owner.user_id,
          role: 'owner',
          status,
        },
      });
    }

    // Best-effort initial org snapshot push (departments + managers)
    await this.syncOrgStructure(organizationId).catch(() => undefined);

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'hiring.enabled',
      'incruitin_account',
      remote.account_id,
      `Enabled Hiring (by Incruitin) for ${org.name}`,
      { status, workEmailDomain: workEmailDomain || null },
    );

    return this.getStatus(user);
  }

  async mintLoginLink(user: AuthenticatedUser, dto: MintLoginLinkDto) {
    const organizationId = this.requireOrgId(user);
    if (user.role === USER_ROLES.EMPLOYEE) {
      throw new ForbiddenException('Employees do not have access to Hiring');
    }

    const account = await this.prisma.incruitinAccount.findUnique({
      where: { organizationId },
    });
    if (!account || account.status === 'UNLINKED') {
      throw new BadRequestException(
        'Hiring is not enabled for this organization yet',
      );
    }
    if (account.status === 'LINK_PENDING') {
      throw new ConflictException(
        'Incruitin account link is still pending owner email confirmation',
      );
    }

    let link = await this.prisma.incruitinUserLink.findUnique({
      where: { organizationId_userId: { organizationId, userId: user.id } },
    });

    if (!link || link.status === 'REMOVED') {
      if (!AUTO_PROVISION_ROLES.has(user.role ?? '')) {
        throw new ForbiddenException(
          'You have not been granted Hiring access. Ask an HR Admin or Business Owner to grant access.',
        );
      }

      const role: IncruitinRole = 'admin';
      const { firstName, lastName } = this.splitName(user.name);
      const remoteUser = await this.incruitinClient.addUser(
        account.incruitinAccountId,
        {
          external_user_id: user.id,
          email: user.email,
          first_name: firstName,
          last_name: lastName,
          role,
          timezone: 'Africa/Lagos',
        },
      );

      link = await this.prisma.incruitinUserLink.upsert({
        where: { organizationId_userId: { organizationId, userId: user.id } },
        create: {
          organizationId,
          userId: user.id,
          incruitinUserId: remoteUser.user_id,
          role: remoteUser.role,
          status:
            remoteUser.state === 'link_pending' ? 'LINK_PENDING' : 'ACTIVE',
        },
        update: {
          incruitinUserId: remoteUser.user_id,
          role: remoteUser.role,
          status:
            remoteUser.state === 'link_pending' ? 'LINK_PENDING' : 'ACTIVE',
        },
      });
    }

    if (link.status === 'LINK_PENDING') {
      throw new ConflictException(
        'Please confirm the account-linking email from Incruitin before opening Hiring',
      );
    }

    const loginLink = await this.incruitinClient.mintLoginLink(
      account.incruitinAccountId,
      link.incruitinUserId,
      dto.next || '/jobs',
    );

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'hiring.login_link_minted',
      'incruitin_user_link',
      link.id,
      `Minted one-time Incruitin sign-in link for ${user.email}`,
      { next: dto.next || '/jobs', role: link.role },
    );

    return {
      url: loginLink.url,
      expiresAt: loginLink.expires_at,
    };
  }

  async listUsers(user: AuthenticatedUser) {
    const organizationId = this.requireOrgId(user);
    const links = await this.prisma.incruitinUserLink.findMany({
      where: {
        organizationId,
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

    return {
      items: links.map((link) => ({
        id: link.id,
        userId: link.userId,
        incruitinUserId: link.incruitinUserId,
        name: link.user?.name ?? null,
        email: link.user?.email ?? null,
        role: link.role,
        status: link.status,
        createdAt: link.createdAt,
        updatedAt: link.updatedAt,
      })),
    };
  }

  async grantUserAccess(
    actor: AuthenticatedUser,
    targetUserId: string,
    dto: GrantHiringAccessDto,
  ) {
    const organizationId = this.requireOrgId(actor);
    const account = await this.prisma.incruitinAccount.findUnique({
      where: { organizationId },
    });
    if (!account || account.status !== 'ACTIVE') {
      throw new BadRequestException(
        'Hiring is not active for this organization',
      );
    }

    const membership = await this.prisma.member.findFirst({
      where: { organizationId, userId: targetUserId },
      include: { user: { select: { id: true, name: true, email: true } } },
    });
    if (!membership || !membership.user) {
      throw new NotFoundException('Organization member not found');
    }
    if (membership.role === USER_ROLES.EMPLOYEE) {
      throw new BadRequestException(
        'Standard employees cannot be granted Hiring access; promote to Manager or HR Admin first',
      );
    }

    const mappedRole: IncruitinRole =
      dto.role ??
      (AUTO_PROVISION_ROLES.has(membership.role) ? 'admin' : 'staff');

    const actorLink = await this.prisma.incruitinUserLink.findUnique({
      where: { organizationId_userId: { organizationId, userId: actor.id } },
    });

    const existing = await this.prisma.incruitinUserLink.findUnique({
      where: {
        organizationId_userId: { organizationId, userId: targetUserId },
      },
    });

    if (existing && existing.status === 'ACTIVE') {
      if (existing.role === 'owner') {
        throw new BadRequestException(
          'Cannot downgrade the Incruitin account Owner from StackHR',
        );
      }
      await this.incruitinClient.updateUser(
        account.incruitinAccountId,
        existing.incruitinUserId,
        { role: mappedRole, switches: dto.switches },
        actorLink?.incruitinUserId,
      );
      const updated = await this.prisma.incruitinUserLink.update({
        where: { id: existing.id },
        data: { role: mappedRole },
      });
      await this.recordAuditEvent(
        organizationId,
        actor.id,
        'hiring.access_granted',
        'incruitin_user_link',
        updated.id,
        `Updated Hiring access for ${membership.user.email} to ${mappedRole}`,
        { targetUserId, role: mappedRole },
      );
      return updated;
    }

    const { firstName, lastName } = this.splitName(membership.user.name);
    const remoteUser = await this.incruitinClient.addUser(
      account.incruitinAccountId,
      {
        external_user_id: membership.user.id,
        email: membership.user.email,
        first_name: firstName,
        last_name: lastName,
        role: mappedRole,
        timezone: 'Africa/Lagos',
        switches: mappedRole === 'staff' ? dto.switches : undefined,
      },
      actorLink?.incruitinUserId,
    );

    const saved = await this.prisma.incruitinUserLink.upsert({
      where: {
        organizationId_userId: { organizationId, userId: targetUserId },
      },
      create: {
        organizationId,
        userId: targetUserId,
        incruitinUserId: remoteUser.user_id,
        role: remoteUser.role,
        status: remoteUser.state === 'link_pending' ? 'LINK_PENDING' : 'ACTIVE',
      },
      update: {
        incruitinUserId: remoteUser.user_id,
        role: remoteUser.role,
        status: remoteUser.state === 'link_pending' ? 'LINK_PENDING' : 'ACTIVE',
      },
    });

    await this.recordAuditEvent(
      organizationId,
      actor.id,
      'hiring.access_granted',
      'incruitin_user_link',
      saved.id,
      `Granted Hiring access (${remoteUser.role}) to ${membership.user.email}`,
      { targetUserId, role: remoteUser.role },
    );

    return saved;
  }

  async revokeUserAccess(actor: AuthenticatedUser, targetUserId: string) {
    const organizationId = this.requireOrgId(actor);
    const account = await this.prisma.incruitinAccount.findUnique({
      where: { organizationId },
    });
    if (!account) {
      throw new NotFoundException(
        'Hiring is not enabled for this organization',
      );
    }

    const link = await this.prisma.incruitinUserLink.findUnique({
      where: {
        organizationId_userId: { organizationId, userId: targetUserId },
      },
    });
    if (!link || link.status === 'REMOVED') {
      throw new NotFoundException('User does not have active Hiring access');
    }
    if (link.role === 'owner') {
      throw new BadRequestException(
        'Cannot remove the Hiring account Owner. Transfer ownership in Incruitin first.',
      );
    }

    const actorLink = await this.prisma.incruitinUserLink.findUnique({
      where: { organizationId_userId: { organizationId, userId: actor.id } },
    });

    await this.incruitinClient.removeUser(
      account.incruitinAccountId,
      link.incruitinUserId,
      actorLink?.incruitinUserId,
    );

    await this.prisma.incruitinUserLink.update({
      where: { id: link.id },
      data: { status: 'REMOVED' },
    });

    await this.recordAuditEvent(
      organizationId,
      actor.id,
      'hiring.access_revoked',
      'incruitin_user_link',
      link.id,
      `Revoked Hiring access for user ${targetUserId}`,
      { targetUserId },
    );

    return { revoked: true, userId: targetUserId };
  }

  syncOrgStructureForUser(user: AuthenticatedUser) {
    return this.syncOrgStructure(this.requireOrgId(user));
  }

  /**
   * Pushes full department & manager snapshot to Incruitin (names & titles only —
   * never contact details, per Integration Guide §7).
   */
  async syncOrgStructure(organizationId: string): Promise<{
    unitsCount: number;
    peopleCount: number;
    syncedAt: Date;
  }> {
    return runBypassingTenantContext(async () => {
      const account = await this.prisma.incruitinAccount.findUnique({
        where: { organizationId },
      });
      if (!account || account.status !== 'ACTIVE') {
        throw new BadRequestException(
          'Hiring is not active for this organization',
        );
      }

      const managerMembers = await this.prisma.member.findMany({
        where: {
          organizationId,
          role: {
            in: [
              USER_ROLES.BUSINESS_OWNER,
              USER_ROLES.BUSINESS_ADMIN,
              USER_ROLES.HR_ADMIN,
              USER_ROLES.MANAGER,
            ],
          },
        },
        select: { userId: true },
      });
      const managerUserIds = managerMembers.map((m) => m.userId);

      const [departments, managers] = await Promise.all([
        this.prisma.department.findMany({
          where: { organizationId },
          select: { id: true, name: true, parentDepartmentId: true },
          orderBy: { name: 'asc' },
        }),
        this.prisma.employee.findMany({
          where: {
            organizationId,
            status: { in: ['ACTIVE', 'ONBOARDING'] },
            OR: [
              { directReports: { some: {} } },
              { departmentHeadOf: { some: {} } },
              ...(managerUserIds.length > 0
                ? [{ userId: { in: managerUserIds } }]
                : []),
            ],
          },
          select: {
            id: true,
            fullName: true,
            jobTitle: true,
            departmentId: true,
          },
          orderBy: { fullName: 'asc' },
        }),
      ]);

      const snapshot: IncruitinOrgSnapshotPayload = {
        units: departments.map((dept) => ({
          external_id: dept.id,
          name: dept.name,
          parent_external_id: dept.parentDepartmentId ?? null,
        })),
        people: managers.map((emp) => ({
          external_id: emp.id,
          name: emp.fullName,
          title: emp.jobTitle,
          unit_external_id: emp.departmentId ?? null,
        })),
      };

      await this.incruitinClient.syncOrgStructure(
        account.incruitinAccountId,
        snapshot,
      );

      const syncedAt = new Date();
      await this.prisma.incruitinAccount.update({
        where: { id: account.id },
        data: { lastOrgSyncedAt: syncedAt },
      });

      return {
        unitsCount: snapshot.units.length,
        peopleCount: snapshot.people.length,
        syncedAt,
      };
    });
  }

  async getActivity(user: AuthenticatedUser, limit = 50) {
    const organizationId = this.requireOrgId(user);

    // HSEC-03: Managers must have an active IncruitinUserLink to view Hiring activity
    if (!AUTO_PROVISION_ROLES.has(user.role ?? '')) {
      const link = await this.prisma.incruitinUserLink.findUnique({
        where: { organizationId_userId: { organizationId, userId: user.id } },
        select: { status: true },
      });
      if (!link || link.status !== 'ACTIVE') {
        throw new ForbiddenException(
          'You do not have active Hiring access for this organization',
        );
      }
    }

    const events = await runBypassingTenantContext(() =>
      this.prisma.incruitinWebhookEvent.findMany({
        where: { organizationId },
        orderBy: { occurredAt: 'desc' },
        take: Math.min(Math.max(limit, 1), 100),
        select: {
          id: true,
          eventId: true,
          eventType: true,
          subjectType: true,
          subjectId: true,
          sequence: true,
          occurredAt: true,
          status: true,
          payload: true,
        },
      }),
    );

    // HSEC-03: Never expose raw webhook payloads (contains candidate email/phone/CV links)
    return {
      items: events.map((ev) => ({
        id: ev.id,
        eventId: ev.eventId,
        eventType: ev.eventType,
        subjectType: ev.subjectType,
        subjectId: ev.subjectId,
        sequence: ev.sequence,
        occurredAt: ev.occurredAt,
        status: ev.status,
        summary: this.extractSafeActivitySummary(ev.payload),
      })),
    };
  }

  async disconnectHiring(user: AuthenticatedUser) {
    const organizationId = this.requireOrgId(user);
    const account = await this.prisma.incruitinAccount.findUnique({
      where: { organizationId },
    });
    if (!account || account.status === 'UNLINKED') {
      throw new NotFoundException('Hiring is not currently connected');
    }

    await this.incruitinClient.unlinkAccount(account.incruitinAccountId);

    await this.prisma.incruitinAccount.update({
      where: { id: account.id },
      data: { status: 'UNLINKED' },
    });

    await this.prisma.incruitinUserLink.updateMany({
      where: { organizationId, status: { not: 'REMOVED' } },
      data: { status: 'REMOVED' },
    });

    await this.recordAuditEvent(
      organizationId,
      user.id,
      'hiring.disconnected',
      'incruitin_account',
      account.incruitinAccountId,
      'Disconnected Hiring (by Incruitin) from organization',
    );

    return { disconnected: true };
  }

  private extractSafeActivitySummary(
    payload: unknown,
  ): Record<string, unknown> {
    const envelope =
      payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>)
        : {};
    const data =
      envelope.data && typeof envelope.data === 'object'
        ? (envelope.data as Record<string, unknown>)
        : {};

    const role =
      data.role && typeof data.role === 'object'
        ? (data.role as Record<string, unknown>)
        : undefined;
    const toStage =
      data.to && typeof data.to === 'object'
        ? (data.to as Record<string, unknown>)
        : undefined;

    const summary: Record<string, unknown> = {};
    if (typeof data.title === 'string') summary.jobTitle = data.title;
    else if (typeof role?.job_title === 'string') {
      summary.jobTitle = role.job_title;
    }
    if (typeof toStage?.name === 'string') summary.stageName = toStage.name;
    if (typeof data.status === 'string') summary.status = data.status;
    if (typeof data.reason === 'string') summary.reason = data.reason;
    if (typeof data.public_url === 'string') {
      summary.publicUrl = data.public_url;
    }
    return summary;
  }

  @OnEvent('organization.structure.changed')
  async handleOrganizationStructureChanged(payload: {
    organizationId: string;
  }): Promise<void> {
    if (!payload?.organizationId) return;
    await runBypassingTenantContext(async () => {
      const account = await this.prisma.incruitinAccount.findUnique({
        where: { organizationId: payload.organizationId },
        select: { status: true },
      });
      if (!account || account.status !== 'ACTIVE') {
        return;
      }
      await this.syncOrgStructure(payload.organizationId);
    }).catch((err: unknown) =>
      this.logger.warn(
        `Async Incruitin org sync after structure change failed for org ${payload.organizationId}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  @OnEvent('organization.member.removed')
  async handleMemberRemoved(payload: {
    organizationId: string;
    userId: string;
    actorUserId: string;
  }): Promise<void> {
    await this.revokeSeatForOrganizationMember(
      payload.organizationId,
      payload.userId,
      payload.actorUserId,
      'member removed from organization',
    );
  }

  @OnEvent('organization.member.role_updated')
  async handleMemberRoleUpdated(payload: {
    organizationId: string;
    userId: string;
    previousRole: string;
    role: string;
    actorUserId: string;
  }): Promise<void> {
    if (payload.role === USER_ROLES.EMPLOYEE) {
      await this.revokeSeatForOrganizationMember(
        payload.organizationId,
        payload.userId,
        payload.actorUserId,
        'member demoted to EMPLOYEE',
      );
      return;
    }

    if (
      AUTO_PROVISION_ROLES.has(payload.previousRole) &&
      payload.role === USER_ROLES.MANAGER
    ) {
      try {
        await runBypassingTenantContext(async () => {
          const [account, link] = await Promise.all([
            this.prisma.incruitinAccount.findUnique({
              where: { organizationId: payload.organizationId },
            }),
            this.prisma.incruitinUserLink.findUnique({
              where: {
                organizationId_userId: {
                  organizationId: payload.organizationId,
                  userId: payload.userId,
                },
              },
            }),
          ]);
          if (
            !account ||
            account.status !== 'ACTIVE' ||
            !link ||
            link.status !== 'ACTIVE' ||
            link.role === 'owner'
          ) {
            return;
          }
          await this.incruitinClient.updateUser(
            account.incruitinAccountId,
            link.incruitinUserId,
            { role: 'staff' },
          );
          await this.prisma.incruitinUserLink.update({
            where: { id: link.id },
            data: { role: 'staff' },
          });
          await this.recordAuditEvent(
            payload.organizationId,
            payload.actorUserId,
            'hiring.access_downgraded',
            'incruitin_user_link',
            link.id,
            `Downgraded Incruitin seat for user ${payload.userId} to staff after role change to MANAGER`,
            { targetUserId: payload.userId, role: 'staff' },
          );
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Failed downgrading Incruitin seat for user ${payload.userId}: ${msg}`,
        );
        await runBypassingTenantContext(() =>
          this.recordAuditEvent(
            payload.organizationId,
            payload.actorUserId,
            'hiring.access_downgrade_failed',
            'incruitin_user_link',
            payload.userId,
            `Failed downgrading Incruitin seat for user ${payload.userId} to staff (${msg}); will retry via outbox`,
            { targetUserId: payload.userId, error: msg },
          ),
        );
        throw err;
      }
    }
  }

  /**
   * Defense-in-depth reconciliation run by the daily scheduler: finds any
   * non-owner ACTIVE IncruitinUserLink whose user is no longer an org Member
   * or has been demoted to EMPLOYEE, and revokes their Incruitin seat.
   */
  async reconcileRevokedSeats(organizationId: string): Promise<number> {
    return runBypassingTenantContext(async () => {
      const [account, activeLinks, members] = await Promise.all([
        this.prisma.incruitinAccount.findUnique({
          where: { organizationId },
        }),
        this.prisma.incruitinUserLink.findMany({
          where: {
            organizationId,
            status: 'ACTIVE',
            role: { not: 'owner' },
          },
        }),
        this.prisma.member.findMany({
          where: { organizationId },
          select: { userId: true, role: true },
        }),
      ]);

      if (!account || account.status !== 'ACTIVE' || activeLinks.length === 0) {
        return 0;
      }

      const memberRoleByUserId = new Map(
        members.map((m) => [m.userId, m.role]),
      );

      let revoked = 0;
      for (const link of activeLinks) {
        const currentRole = memberRoleByUserId.get(link.userId);
        if (!currentRole || currentRole === USER_ROLES.EMPLOYEE) {
          const reason = !currentRole
            ? 'daily reconciliation: user no longer an organization member'
            : 'daily reconciliation: user role is EMPLOYEE';
          try {
            await this.revokeSeatForOrganizationMember(
              organizationId,
              link.userId,
              'system',
              reason,
            );
            revoked += 1;
          } catch (err: unknown) {
            this.logger.warn(
              `Seat reconciliation failed for user ${link.userId} in org ${organizationId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
      return revoked;
    });
  }

  private async revokeSeatForOrganizationMember(
    organizationId: string,
    targetUserId: string,
    actorUserId: string,
    reason: string,
  ): Promise<void> {
    try {
      await runBypassingTenantContext(async () => {
        const [account, link] = await Promise.all([
          this.prisma.incruitinAccount.findUnique({
            where: { organizationId },
          }),
          this.prisma.incruitinUserLink.findUnique({
            where: {
              organizationId_userId: { organizationId, userId: targetUserId },
            },
          }),
        ]);
        if (!account || !link || link.status === 'REMOVED') {
          return;
        }

        if (link.role === 'owner') {
          this.logger.warn(
            `Cannot auto-remove Incruitin Owner (${targetUserId}) on ${reason} in org ${organizationId}; HR must transfer ownership in Incruitin`,
          );
          await this.recordAuditEvent(
            organizationId,
            actorUserId,
            'hiring.owner_transfer_required',
            'incruitin_user_link',
            link.id,
            `User ${targetUserId} is the Incruitin Owner and could not be auto-removed (${reason}); transfer ownership in Incruitin first`,
            { targetUserId, reason },
          );
          return;
        }

        await this.incruitinClient.removeUser(
          account.incruitinAccountId,
          link.incruitinUserId,
        );
        await this.prisma.incruitinUserLink.update({
          where: { id: link.id },
          data: { status: 'REMOVED' },
        });
        await this.recordAuditEvent(
          organizationId,
          actorUserId,
          'hiring.access_revoked',
          'incruitin_user_link',
          link.id,
          `Auto-revoked Incruitin Hiring access for user ${targetUserId} (${reason})`,
          { targetUserId, reason },
        );
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed auto-revoking Incruitin seat for user ${targetUserId}: ${msg}`,
      );
      await runBypassingTenantContext(() =>
        this.recordAuditEvent(
          organizationId,
          actorUserId,
          'hiring.access_revoke_failed',
          'incruitin_user_link',
          targetUserId,
          `Failed auto-revoking Incruitin seat for user ${targetUserId} (${reason}): ${msg}; will retry via outbox`,
          { targetUserId, reason, error: msg },
        ),
      );
      throw err;
    }
  }

  private async recordAuditEvent(
    organizationId: string,
    actorUserId: string,
    action: string,
    targetType: string,
    targetId: string,
    description: string,
    changes?: Record<string, unknown>,
  ): Promise<void> {
    await this.prisma.auditEvent
      .create({
        data: {
          organizationId,
          actorUserId,
          action,
          targetType,
          targetId,
          description,
          ...(changes ? { changes: changes as any } : {}),
        },
      })
      .catch((err: unknown) =>
        this.logger.error(
          `Failed recording audit event ${action} for org ${organizationId}: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }
}
