export const KEY_PROVIDER = Symbol('KEY_PROVIDER');

export interface EncryptionKey {
  /** Short key identifier embedded in ciphertext envelopes (e.g. "v1") for rotation. */
  id: string;
  /** 32-byte raw AES-256 key material. */
  key: Buffer;
}

/**
 * ADR-010 KeyProvider abstraction.
 * Keeps key retrieval decoupled from encryption logic so swapping from env vars
 * to AWS KMS / GCP KMS / HashiCorp Vault requires only a new provider.
 */
export interface KeyProvider {
  getActiveKey(): EncryptionKey;
  getKeyById(keyId: string): EncryptionKey | undefined;
}

