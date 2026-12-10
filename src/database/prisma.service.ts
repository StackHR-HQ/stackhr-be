import {
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { getTenantContext } from './tenant-context';
import { EnvKeyProvider } from '../common/crypto/env-key.provider';
import {
  ENCRYPTED_MODEL_FIELDS,
  FieldEncryptionService,
} from '../common/crypto/field-encryption.service';

if (!('toJSON' in BigInt.prototype)) {
  (BigInt.prototype as any).toJSON = function () {
    return Number(this);
  };
}

const TENANT_SCOPED_MODELS = [
  'Employee',
  'Member',
  'Invitation',
  'ApprovalRequest',
  'LeaveType',
  'LeavePolicy',
  'LeaveBalance',
  'LeaveRequest',
  'Expense',
  'Reimbursement',
  'SalaryAdvance',
  'CompensationRecord',
  'PayrollRun',
  'PayrollItem',
  'Payslip',
  'PensionRemittanceSchedule',
  'IdempotencyKey',
  'OutboxEvent',
  'DeadLetterEvent',
  'OrganizationDepositAccount',
  'CorporateCard',
  'Subscription',
  'BillingInvoice',
  'IncruitinAccount',
  'IncruitinUserLink',
  'OrganizationTaxConfig',
  'TaxRemittance',
];

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  public readonly tenantClient: any;

  constructor(@Optional() fieldEncryption?: FieldEncryptionService) {
    const connectionString = process.env.DATABASE_URL;

    if (!connectionString) {
      throw new Error('DATABASE_URL is required to start the application');
    }

    super({ adapter: new PrismaPg({ connectionString }) });

    const encryption =
      fieldEncryption ?? new FieldEncryptionService(new EnvKeyProvider());

    this.tenantClient = this.$extends({
      query: {
        $allModels: {
          async $allOperations({ model, operation, args, query }) {
            const tenant = getTenantContext();

            if (!tenant?.isBypassed) {
              const orgId = tenant?.organizationId;

              if (orgId && model && TENANT_SCOPED_MODELS.includes(model)) {
                if (
                  [
                    'findFirst',
                    'findMany',
                    'count',
                    'aggregate',
                    'groupBy',
                  ].includes(operation)
                ) {
                  (args as any).where = {
                    ...(args as any).where,
                    organizationId: orgId,
                  };
                }

                if (
                  ['update', 'updateMany', 'delete', 'deleteMany'].includes(
                    operation,
                  )
                ) {
                  (args as any).where = {
                    ...(args as any).where,
                    organizationId: orgId,
                  };
                }

                if (operation === 'create') {
                  (args as any).data = {
                    ...(args as any).data,
                    organizationId: (args as any).data?.organizationId ?? orgId,
                  };
                }

                if (
                  operation === 'createMany' ||
                  operation === 'createManyAndReturn'
                ) {
                  if (Array.isArray((args as any).data)) {
                    (args as any).data = (args as any).data.map(
                      (item: any) => ({
                        ...item,
                        organizationId: item.organizationId ?? orgId,
                      }),
                    );
                  }
                }
              }
            }

            // ADR-010: Encrypt sensitive string PII fields before write
            if (model && model in ENCRYPTED_MODEL_FIELDS) {
              if (
                operation === 'create' ||
                operation === 'createMany' ||
                operation === 'createManyAndReturn' ||
                operation === 'update' ||
                operation === 'updateMany' ||
                operation === 'updateManyAndReturn'
              ) {
                if ((args as any).data) {
                  (args as any).data = encryption.encryptWriteData(
                    model,
                    (args as any).data,
                  );
                }
              } else if (operation === 'upsert') {
                if ((args as any).create) {
                  (args as any).create = encryption.encryptWriteData(
                    model,
                    (args as any).create,
                  );
                }
                if ((args as any).update) {
                  (args as any).update = encryption.encryptWriteData(
                    model,
                    (args as any).update,
                  );
                }
              }
            }

            const result = await query(args);

            // ADR-010: Decrypt sensitive string PII fields on read/write results
            return encryption.decryptQueryResult(model, result);
          },
        },
      },
    });

    return new Proxy(this, {
      get(target: any, prop: string | symbol, receiver: any) {
        if (prop === '$transaction') {
          return target.tenantClient.$transaction.bind(target.tenantClient);
        }
        if (typeof prop === 'string' && prop in target.tenantClient) {
          const modelName = (target as PrismaService).capitalizeModelName(prop);
          if (
            TENANT_SCOPED_MODELS.includes(modelName) ||
            modelName in ENCRYPTED_MODEL_FIELDS
          ) {
            return target.tenantClient[prop];
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  public capitalizeModelName(name: string): string {
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
