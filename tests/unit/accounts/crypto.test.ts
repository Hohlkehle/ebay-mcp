import { createCipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SecretCodec } from '@/accounts/crypto.js';
import {
  contentLanguageFor,
  localeForContentLanguage,
  normalizeMarketplaceId,
  tradingSiteIdFor,
} from '@/accounts/marketplace.js';
import { AccountAuthError } from '@/accounts/types.js';

const KEY = randomBytes(32);
const KEY_B64 = KEY.toString('base64');

/** Build a `v1:` envelope exactly the way ebay_messaging's CryptoService does. */
const envelope = (plaintext: string, key: Buffer): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
};

describe('SecretCodec', () => {
  it('decrypts an ebay_messaging-format envelope', () => {
    const plaintext = 'v^1.1#i^1#p^3#r^1#I^3#f^0#t^Ul4xMF8xOkFBQUFBQUFBQUFBPT0';
    const codec = new SecretCodec(KEY_B64);

    expect(codec.decrypt(envelope(plaintext, KEY))).toBe(plaintext);
  });

  it('round-trips through encrypt/decrypt', () => {
    const codec = new SecretCodec(KEY_B64);
    const encrypted = codec.encrypt('refresh-token-value');

    expect(encrypted.startsWith('v1:')).toBe(true);
    expect(codec.decrypt(encrypted)).toBe('refresh-token-value');
    // Fresh IV every time.
    expect(codec.encrypt('refresh-token-value')).not.toBe(encrypted);
  });

  it('rejects a wrong key without leaking the envelope', () => {
    const codec = new SecretCodec(KEY_B64);
    const foreign = envelope('secret-refresh', randomBytes(32));

    try {
      codec.decrypt(foreign, 'depotop-de');
      expect.unreachable('decrypt should have failed');
    } catch (error) {
      expect(error).toBeInstanceOf(AccountAuthError);
      const authError = error as AccountAuthError;
      expect(authError.kind).toBe('reauth');
      expect(authError.slug).toBe('depotop-de');
      expect(authError.message).not.toContain(foreign);
      expect(authError.message).not.toContain('secret-refresh');
    }
  });

  it('rejects malformed envelopes and unknown versions', () => {
    const codec = new SecretCodec(KEY_B64);

    expect(() => codec.decrypt('not-an-envelope')).toThrow(AccountAuthError);
    expect(() => codec.decrypt('v2:a:b:c')).toThrow(AccountAuthError);
    expect(() => codec.decrypt(`v1:${'a'.repeat(16)}:short:${'b'.repeat(8)}`)).toThrow(
      AccountAuthError,
    );
  });

  it('canDecrypt reports without throwing', () => {
    const codec = new SecretCodec(KEY_B64);

    expect(codec.canDecrypt(envelope('x', KEY))).toBe(true);
    expect(codec.canDecrypt(envelope('x', randomBytes(32)))).toBe(false);
    expect(codec.canDecrypt('garbage')).toBe(false);
  });

  it('requires a 32-byte base64 master key', () => {
    expect(() => new SecretCodec(undefined)).toThrow(AccountAuthError);
    expect(() => new SecretCodec('')).toThrow(AccountAuthError);
    expect(() => new SecretCodec(randomBytes(16).toString('base64'))).toThrow(AccountAuthError);
    expect(() => new SecretCodec(KEY_B64)).not.toThrow();
  });
});

describe('marketplace normalization', () => {
  it('maps EBAY_UK to eBay’s EBAY_GB marketplace code', () => {
    expect(normalizeMarketplaceId('EBAY_UK')).toBe('EBAY_GB');
    expect(normalizeMarketplaceId('ebay_uk')).toBe('EBAY_GB');
    expect(normalizeMarketplaceId('EBAY_DE')).toBe('EBAY_DE');
    expect(normalizeMarketplaceId(null)).toBe('EBAY_US');
  });

  it('derives Content-Language from the platform language', () => {
    expect(contentLanguageFor('fr')).toBe('fr-FR');
    expect(contentLanguageFor('de')).toBe('de-DE');
    expect(contentLanguageFor('it')).toBe('it-IT');
    expect(contentLanguageFor('en')).toBe('en-GB');
    expect(contentLanguageFor(undefined)).toBe('en-US');
  });

  it('derives Trading API site ids from the normalized marketplace', () => {
    expect(tradingSiteIdFor('EBAY_FR')).toBe('71');
    expect(tradingSiteIdFor('EBAY_DE')).toBe('77');
    expect(tradingSiteIdFor('EBAY_IT')).toBe('101');
    expect(tradingSiteIdFor('EBAY_GB')).toBe('3');
    expect(tradingSiteIdFor('EBAY_UNKNOWN')).toBe('0');
  });

  it('derives eBay locales from Content-Language', () => {
    expect(localeForContentLanguage('fr-FR')).toBe('fr_FR');
    expect(localeForContentLanguage('en-GB')).toBe('en_GB');
  });
});
