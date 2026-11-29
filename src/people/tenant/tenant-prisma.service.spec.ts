import { TenantPrismaService } from './tenant-prisma.service';
import type { PrismaService } from '../../database/prisma.service';

describe('TenantPrismaService', () => {
  it('skips SET LOCAL ROLE stackhr_app when pg_roles reports it absent', async () => {
    const client = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([{ exists: false }]),
    };
    const prismaMock = {
      $transaction: jest.fn((fn: (tx: typeof client) => Promise<unknown>) =>
        fn(client),
      ),
    } as unknown as PrismaService;

    const service = new TenantPrismaService(prismaMock);
    const result = await service.run('org-1', () => Promise.resolve('ok'));

    expect(result).toBe('ok');
    expect(client.$executeRaw).toHaveBeenCalledTimes(1);
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(client.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('uses SAVEPOINT and rolls back if SET LOCAL ROLE fails', async () => {
    const client = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $executeRawUnsafe: jest
        .fn()
        .mockImplementation((sql: string) =>
          sql.startsWith('SET LOCAL ROLE')
            ? Promise.reject(new Error('role does not exist'))
            : Promise.resolve(1),
        ),
      $queryRaw: jest.fn().mockResolvedValue([{ exists: true }]),
    };
    const prismaMock = {
      $transaction: jest.fn((fn: (tx: typeof client) => Promise<unknown>) =>
        fn(client),
      ),
    } as unknown as PrismaService;

    const service = new TenantPrismaService(prismaMock);
    const result = await service.run('org-1', () => Promise.resolve('ok'));

    expect(result).toBe('ok');
    expect(client.$executeRawUnsafe).toHaveBeenCalledWith(
      'SAVEPOINT stackhr_app_role_sp',
    );
    expect(client.$executeRawUnsafe).toHaveBeenCalledWith(
      'ROLLBACK TO SAVEPOINT stackhr_app_role_sp',
    );
  });
});
