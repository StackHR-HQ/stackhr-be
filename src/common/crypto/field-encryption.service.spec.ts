import { randomBytes } from 'node:crypto';
import { EnvKeyProvider, parseKeyMaterial } from './env-key.provider';
import { FieldEncryptionService } from './field-encryption.service';
import type { EncryptionKey, KeyProvider } from './key-provider.interface';

class StaticKeyProvider implements KeyProvider {
  private readonly map = new Map<string, EncryptionKey>();
  private active: EncryptionKey;

  constructor(active: EncryptionKey, previous: EncryptionKey[] = []) {
    this.active = active;
    this.map.set(active.id, active);
    for (const k of previous) {
      this.map.set(k.id, k);
    }
  }

  getActiveKey(): EncryptionKey {
    return this.active;
  }

  getKeyById(keyId: string): EncryptionKey | undefined {
    return this.map.get(keyId);
  }
}

describe('FieldEncryptionService (ADR-010)', () => {
  const keyV1: EncryptionKey = { id: 'v1', key: randomBytes(32) };
  const keyV2: EncryptionKey = { id: 'v2', key: randomBytes(32) };

  it('encrypts and decrypts round-trip with unique random IVs per call', () => {
    const service = new FieldEncryptionService(new StaticKeyProvider(keyV1));

    const cipher1 = service.encrypt('0123456789');
    const cipher2 = service.encrypt('0123456789');

    expect(cipher1).not.toBe('0123456789');
    expect(cipher1).not.toBe(cipher2);
    expect(service.isEncrypted(cipher1)).toBe(true);
    expect(service.decrypt(cipher1)).toBe('0123456789');
    expect(service.decrypt(cipher2)).toBe('0123456789');
  });

  it('is idempotent when encrypt() is called on an already-encrypted value', () => {
    const service = new FieldEncryptionService(new StaticKeyProvider(keyV1));
    const cipher = service.encrypt('TIN-12345678-0001');
    expect(service.encrypt(cipher)).toBe(cipher);
    expect(service.decrypt(cipher)).toBe('TIN-12345678-0001');
  });

  it('returns legacy plaintext values unchanged on decrypt() for zero-downtime rollout', () => {
    const service = new FieldEncryptionService(new StaticKeyProvider(keyV1));
    expect(service.decrypt('0123456789')).toBe('0123456789');
    expect(service.decrypt('PEN100234567890')).toBe('PEN100234567890');
  });

  it('detects ciphertext tampering via GCM auth tag verification', () => {
    const service = new FieldEncryptionService(new StaticKeyProvider(keyV1));
    const cipher = service.encrypt('0123456789');
    const parts = cipher.split(':');
    // Flip a character in the ciphertext payload
    const last = parts[4];
    parts[4] = (last[0] === 'A' ? 'B' : 'A') + last.slice(1);
    const tampered = parts.join(':');

    expect(() => service.decrypt(tampered)).toThrow();
  });

  it('supports zero-downtime key rotation across key IDs', () => {
    const oldService = new FieldEncryptionService(new StaticKeyProvider(keyV1));
    const oldCipher = oldService.encrypt('9876543210');

    const rotatedService = new FieldEncryptionService(
      new StaticKeyProvider(keyV2, [keyV1]),
    );
    expect(rotatedService.decrypt(oldCipher)).toBe('9876543210');

    const newCipher = rotatedService.encrypt('9876543210');
    expect(newCipher.startsWith('enc:v2:')).toBe(true);
    expect(rotatedService.decrypt(newCipher)).toBe('9876543210');
  });

  it('encrypts Prisma write payloads and decrypts nested included results without mutating input', () => {
    const service = new FieldEncryptionService(new StaticKeyProvider(keyV1));

    const writeInput = {
      fullName: 'Ada Obi',
      accountNumber: '0123456789',
      tin: { set: 'TIN-998877' },
      pensionRsaNumber: 'PEN100001',
    };

    const encryptedWrite = service.encryptWriteData(
      'Employee',
      writeInput,
    ) as Record<string, unknown>;

    // Caller object must not be mutated
    expect(writeInput.accountNumber).toBe('0123456789');
    expect(service.isEncrypted(encryptedWrite.accountNumber as string)).toBe(
      true,
    );
    expect(
      service.isEncrypted((encryptedWrite.tin as { set: string }).set),
    ).toBe(true);
    expect(service.isEncrypted(encryptedWrite.pensionRsaNumber as string)).toBe(
      true,
    );
    expect(encryptedWrite.fullName).toBe('Ada Obi');

    // Nested relation decryption (e.g. Payslip with included employee & organization)
    const nestedRow = {
      id: 'payslip-1',
      employee: {
        id: 'emp-1',
        accountNumber: encryptedWrite.accountNumber,
        tin: (encryptedWrite.tin as { set: string }).set,
        pensionRsaNumber: encryptedWrite.pensionRsaNumber,
      },
      organization: {
        id: 'org-1',
        taxId: service.encrypt('RC-123456'),
      },
    };

    service.decryptQueryResult('Payslip', nestedRow);
    expect(nestedRow.employee.accountNumber).toBe('0123456789');
    expect(nestedRow.employee.tin).toBe('TIN-998877');
    expect(nestedRow.employee.pensionRsaNumber).toBe('PEN100001');
    expect(nestedRow.organization.taxId).toBe('RC-123456');
  });
});

describe('EnvKeyProvider & parseKeyMaterial', () => {
  const originalEnv = process.env.NODE_ENV;
  const originalFieldKey = process.env.FIELD_ENCRYPTION_KEY;
  const originalEncKey = process.env.ENCRYPTION_KEY;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    if (originalFieldKey === undefined) delete process.env.FIELD_ENCRYPTION_KEY;
    else process.env.FIELD_ENCRYPTION_KEY = originalFieldKey;
    if (originalEncKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalEncKey;
  });

  it('parses 64-char hex, 32-byte base64, and >=32-char UTF-8 secrets', () => {
    const raw = randomBytes(32);
    expect(parseKeyMaterial(raw.toString('hex'))).toEqual(raw);
    expect(parseKeyMaterial(raw.toString('base64'))).toEqual(raw);
    expect(parseKeyMaterial('a'.repeat(32)).length).toBe(32);
  });

  it('rejects short/weak keys', () => {
    expect(() => parseKeyMaterial('too-short')).toThrow();
  });

  it('throws on startup in production when no encryption key is configured', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.FIELD_ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;

    expect(() => new EnvKeyProvider()).toThrow(
      /FIELD_ENCRYPTION_KEY.*required in production/,
    );
  });
});
