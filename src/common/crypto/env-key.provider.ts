import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { EncryptionKey, KeyProvider } from './key-provider.interface';

const KEY_LENGTH_BYTES = 32;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Parses a raw key string into a 32-byte AES-256 key buffer:
 * - 64-char hex string -> 32 raw bytes
 * - base64 string decoding to 32 bytes -> 32 raw bytes
 * - UTF-8 secret (>= 32 chars) -> SHA-256 digest (32 bytes)
 */
export function parseKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (HEX_64_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  const fromBase64 = Buffer.from(trimmed, 'base64');
  if (
    fromBase64.length === KEY_LENGTH_BYTES &&
    fromBase64.toString('base64').replace(/=+$/, '') ===
      trimmed.replace(/=+$/, '')
  ) {
    return fromBase64;
  }

  if (trimmed.length >= KEY_LENGTH_BYTES) {
    return createHash('sha256').update(trimmed, 'utf8').digest();
  }

  throw new Error(
    'FIELD_ENCRYPTION_KEY / ENCRYPTION_KEY must be a 64-char hex key, 32-byte base64 key, or at least 32 characters long',
  );
}

@Injectable()
export class EnvKeyProvider implements KeyProvider {
  private readonly logger = new Logger(EnvKeyProvider.name);
  private readonly activeKey: EncryptionKey;
  private readonly keysById = new Map<string, EncryptionKey>();

  constructor() {
    const keyId = (process.env.FIELD_ENCRYPTION_KEY_ID || 'v1').trim();
    const rawKey = (
      process.env.FIELD_ENCRYPTION_KEY ||
      process.env.ENCRYPTION_KEY ||
      ''
    ).trim();

    if (!rawKey) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          'FIELD_ENCRYPTION_KEY (or ENCRYPTION_KEY) is required in production',
        );
      }

      if (process.env.NODE_ENV !== 'test') {
        this.logger.warn(
          'FIELD_ENCRYPTION_KEY / ENCRYPTION_KEY is not set; using ephemeral development fallback key',
        );
      }

      const devKey = createHash('sha256')
        .update('stackhr-local-dev-fallback-encryption-key')
        .digest();
      this.activeKey = { id: keyId, key: devKey };
    } else {
      this.activeKey = { id: keyId, key: parseKeyMaterial(rawKey) };
    }

    this.keysById.set(this.activeKey.id, this.activeKey);

    // Optional zero-downtime key rotation: "v0:<key>,v1:<key>"
    const previousRaw = process.env.FIELD_ENCRYPTION_PREVIOUS_KEYS?.trim();
    if (previousRaw) {
      for (const entry of previousRaw.split(',')) {
        const sepIdx = entry.indexOf(':');
        if (sepIdx <= 0) continue;
        const prevId = entry.slice(0, sepIdx).trim();
        const prevSecret = entry.slice(sepIdx + 1).trim();
        if (prevId && prevSecret && !this.keysById.has(prevId)) {
          this.keysById.set(prevId, {
            id: prevId,
            key: parseKeyMaterial(prevSecret),
          });
        }
      }
    }
  }

  getActiveKey(): EncryptionKey {
    return this.activeKey;
  }

  getKeyById(keyId: string): EncryptionKey | undefined {
    return this.keysById.get(keyId);
  }
}

