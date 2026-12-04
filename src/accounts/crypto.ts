import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AccountAuthError } from '@/accounts/types.js';

const ALG = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const VERSION = 'v1';

/**
 * AES-256-GCM envelopes for refresh tokens, byte-compatible with the
 * ebay_messaging `CryptoService`.
 *
 * Envelope: `v1:<base64 iv>:<base64 tag>:<base64 ciphertext>`. Anything
 * encrypted by ebay_messaging must decrypt here, and vice versa, so the key
 * (`SECRETS_MASTER_KEY`, base64 of exactly 32 bytes) has to be the same one.
 *
 * Neither the key nor any plaintext or envelope is ever logged or embedded in
 * an error message.
 *
 * @example
 * ```ts
 * const crypto = new SecretCodec(process.env.SECRETS_MASTER_KEY);
 * const refreshToken = crypto.decrypt(row.refreshToken);
 * ```
 */
export class SecretCodec {
  private readonly key: Buffer;

  /**
   * @param rawKey `SECRETS_MASTER_KEY` value: base64 of 32 random bytes.
   * @throws {AccountAuthError} `missingKey` when absent or not 32 bytes.
   */
  constructor(rawKey: string | undefined) {
    if (rawKey === undefined || rawKey.trim() === '') {
      throw new AccountAuthError(
        'missingKey',
        'SECRETS_MASTER_KEY is required in DB mode. Generate one with: openssl rand -base64 32',
      );
    }
    const key = Buffer.from(rawKey, 'base64');
    if (key.length !== KEY_BYTES) {
      throw new AccountAuthError(
        'missingKey',
        `SECRETS_MASTER_KEY must decode to ${KEY_BYTES} bytes (base64 of 32 random bytes); got ${key.length}.`,
      );
    }
    this.key = key;
  }

  /** Encrypt a plaintext secret into a `v1:` envelope. */
  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALG, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return [
      VERSION,
      iv.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      ciphertext.toString('base64'),
    ].join(':');
  }

  /**
   * Decrypt an envelope written by ebay_messaging (or {@link encrypt}).
   *
   * @throws {AccountAuthError} `reauth` when the key does not match or the data
   *   is corrupt — the only recovery is re-authorizing the account.
   */
  decrypt(envelope: string, slug?: string): string {
    const fail = (reason: string): never => {
      throw new AccountAuthError(
        'reauth',
        `Stored refresh token cannot be decrypted (${reason}); the account must be re-authorized in ebay_messaging.`,
        { slug },
      );
    };

    const parts = (envelope ?? '').split(':');
    if (parts.length !== 4 || parts[0] !== VERSION) {
      return fail('unexpected envelope format or version');
    }
    const [, ivB64, tagB64, dataB64] = parts;
    const tag = Buffer.from(tagB64, 'base64');
    if (tag.length !== TAG_BYTES) {
      return fail('malformed auth tag');
    }

    try {
      const decipher = createDecipheriv(ALG, this.key, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(tag);
      return Buffer.concat([
        decipher.update(Buffer.from(dataB64, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      // Authentication failure means wrong key or tampered ciphertext. The
      // envelope is ciphertext but is still never echoed.
      return fail('wrong key or corrupt ciphertext');
    }
  }

  /** True when `envelope` decrypts cleanly under this key. Never throws. */
  canDecrypt(envelope: string): boolean {
    try {
      this.decrypt(envelope);
      return true;
    } catch {
      return false;
    }
  }
}
