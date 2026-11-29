import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { runWithTenantContext } from '../../database/tenant-context';

export type TenantClient = Prisma.TransactionClient;

/**
 * Runs People queries scoped to an organization context.
 * Utilizes Postgres RLS where available, with automatic fallback to Nest TenantContext scoping.
 */
@Injectable()
export class TenantPrismaService {
  private hasAppRole: boolean | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private async supportsAppRole(client: TenantClient): Promise<boolean> {
    if (this.hasAppRole !== null) {
      return this.hasAppRole;
    }
    try {
      const rows = await client.$queryRaw<Array<{ exists: boolean }>>`
        SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = 'stackhr_app') AS exists
      `;
      this.hasAppRole = Boolean(rows[0]?.exists);
    } catch {
      this.hasAppRole = false;
    }
    return this.hasAppRole;
  }

  run<T>(
    organizationId: string,
    work: (client: TenantClient) => Promise<T>,
  ): Promise<T> {
    return runWithTenantContext({ organizationId }, () => {
      return this.prisma.$transaction(async (client) => {
        await client.$executeRaw`SELECT set_config('app.org_id', ${organizationId}, true)`;
        if (await this.supportsAppRole(client)) {
          await client.$executeRawUnsafe('SAVEPOINT stackhr_app_role_sp');
          try {
            await client.$executeRawUnsafe('SET LOCAL ROLE stackhr_app');
            await client.$executeRawUnsafe(
              'RELEASE SAVEPOINT stackhr_app_role_sp',
            );
          } catch {
            await client.$executeRawUnsafe(
              'ROLLBACK TO SAVEPOINT stackhr_app_role_sp',
            );
            this.hasAppRole = false;
          }
        }
        return work(client);
      });
    });
  }
}
