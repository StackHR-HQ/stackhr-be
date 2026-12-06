import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { KEY_PROVIDER, type KeyProvider } from './key-provider.interface';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const ENVELOPE_PREFIX = 'enc';

/**
 * String PII columns encrypted transparently at rest (ADR-010).
 * Keys match Prisma model names (PascalCase).
 */
export const ENCRYPTED_MODEL_FIELDS: Readonly<
  Record<string, readonly string[]>
> = {
  Employee: ['accountNumber', 'tin', 'pensionRsaNumber'],
  Organization: ['taxId'],
  OrganizationDepositAccount: ['accountNumber'],
};

/**
 * Maps common Prisma relation property names to their target model name
 * so nested `include` / `select` results are decrypted recursively too.
 */
const RELATION_TO_MODEL: Readonly<Record<string, string>> = {
  employee: 'Employee',
  employees: 'Employee',
  manager: 'Employee',
  directReports: 'Employee',
  organization: 'Organization',
  organizations: 'Organization',
  depositAccount: 'OrganizationDepositAccount',
  organizationDepositAccount: 'OrganizationDepositAccount',
};

@Injectable()
export class FieldEncryptionService {
  constructor(
    @Inject(KEY_PROVIDER) private readonly keyProvider: KeyProvider,
  ) {}

  /** Returns true if the value already matches `enc:<keyId>:<iv>:<tag>:<ciphertext>`. */
  isEncrypted(value: string): boolean {
    if (!value.startsWith(`${ENVELOPE_PREFIX}:`)) {
      return false;
    }
    const parts = value.split(':');
    return (
      parts.length === 5 &&
      parts[0] === ENVELOPE_PREFIX &&
      parts[1].length > 0 &&
      parts[2].length > 0 &&
      parts[3].length > 0
    );
  }

  /**
   * Encrypts a plaintext string using AES-256-GCM.
   * Idempotent: already-encrypted envelopes are returned untouched.
   */
  encrypt(plaintext: string): string {
    if (this.isEncrypted(plaintext)) {
      return plaintext;
    }

    const { id, key } = this.keyProvider.getActiveKey();
    const iv = randomBytes(IV_LENGTH_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return [
      ENVELOPE_PREFIX,
      id,
      iv.toString('base64url'),
      authTag.toString('base64url'),
      encrypted.toString('base64url'),
    ].join(':');
  }

  /**
   * Decrypts an `enc:<keyId>:<iv>:<tag>:<ciphertext>` envelope.
   * Backwards-compatible: legacy plaintext values not starting with `enc:` are
   * returned as-is so existing rows remain readable during zero-downtime rollout.
   */
  decrypt(value: string): string {
    if (!this.isEncrypted(value)) {
      return value;
    }

    const [, keyId, ivB64, tagB64, cipherB64] = value.split(':');
    const keyEntry = this.keyProvider.getKeyById(keyId);
    if (!keyEntry) {
      throw new Error(`Unknown field encryption key ID: "${keyId}"`);
    }

    const iv = Buffer.from(ivB64, 'base64url');
    const authTag = Buffer.from(tagB64, 'base64url');
    const ciphertext = Buffer.from(cipherB64, 'base64url');

    const decipher = createDecipheriv(ALGORITHM, keyEntry.key, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    decipher.setAuthTag(authTag);

    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  }

  encryptNullable(value: string | null | undefined): string | null | undefined {
    if (value === null || value === undefined || value === '') {
      return value;
    }
    return this.encrypt(value);
  }

  decryptNullable(value: string | null | undefined): string | null | undefined {
    if (value === null || value === undefined || value === '') {
      return value;
    }
    return this.decrypt(value);
  }

  /**
   * Encrypts sensitive string fields in a Prisma write payload (`data`, `create`, `update`).
   * Returns a shallowly cloned payload with encrypted values (does not mutate caller's object).
   */
  encryptWriteData(model: string, data: unknown): unknown {
    const fields = ENCRYPTED_MODEL_FIELDS[model];
    if (!fields || !data || typeof data !== 'object') {
      return data;
    }

    if (Array.isArray(data)) {
      return data.map((item) => this.encryptWriteData(model, item));
    }

    const record = data as Record<string, unknown>;
    let cloned: Record<string, unknown> | null = null;

    for (const field of fields) {
      if (!(field in record)) continue;
      const val = record[field];

      if (typeof val === 'string' && val.length > 0) {
        if (!cloned) cloned = { ...record };
        cloned[field] = this.encrypt(val);
      } else if (
        val &&
        typeof val === 'object' &&
        'set' in (val as Record<string, unknown>)
      ) {
        const setVal = (val as Record<string, unknown>).set;
        if (typeof setVal === 'string' && setVal.length > 0) {
          if (!cloned) cloned = { ...record };
          cloned[field] = {
            ...(val as Record<string, unknown>),
            set: this.encrypt(setVal),
          };
        }
      }
    }

    return cloned ?? data;
  }

  /**
   * Recursively decrypts sensitive string fields in a Prisma query result
   * (single object, array of objects, and nested included relations).
   */
  decryptQueryResult(model: string | undefined, result: unknown): unknown {
    if (!result || typeof result !== 'object') {
      return result;
    }

    if (Array.isArray(result)) {
      for (const item of result) {
        this.decryptQueryResult(model, item);
      }
      return result;
    }

    const record = result as Record<string, unknown>;
    const fields = model ? ENCRYPTED_MODEL_FIELDS[model] : undefined;

    if (fields) {
      for (const field of fields) {
        const val = record[field];
        if (typeof val === 'string' && this.isEncrypted(val)) {
          record[field] = this.decrypt(val);
        }
      }
    }

    // Also decrypt nested included relations (e.g. Payslip -> employee, Member -> organization)
    for (const [key, val] of Object.entries(record)) {
      if (!val || typeof val !== 'object' || val instanceof Date) continue;
      const nestedModel = RELATION_TO_MODEL[key];
      if (nestedModel) {
        this.decryptQueryResult(nestedModel, val);
      }
    }

    return result;
  }
}

