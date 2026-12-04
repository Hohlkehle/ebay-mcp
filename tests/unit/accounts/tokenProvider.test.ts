import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountStore, DbAccountRow } from '@/accounts/db.js';
import type { CachedAccessToken, TokenCache } from '@/accounts/redisCache.js';
import { DbTokenProvider } from '@/accounts/tokenProvider.js';
import { AccountAuthError, type TokenRow } from '@/accounts/types.js';

const ACCOUNT_ID = 7;
const NOW = 1_700_000_000_000;

/** In-memory read-only AccountStore double. */
class FakeStore implements AccountStore {
  rows = new Map<number, TokenRow>();
  failReads = false;

  async listAccountsWithPlatforms(): Promise<DbAccountRow[]> {
    return [];
  }
  async listTokenRows(): Promise<TokenRow[]> {
    return [...this.rows.values()];
  }
  async getTokenRow(accountId: number): Promise<TokenRow | null> {
    if (this.failReads) {
      throw new Error('connect ECONNREFUSED');
    }
    return this.rows.get(accountId) ?? null;
  }
  async close(): Promise<void> {}
}

/** In-memory Redis double. */
class FakeCache implements TokenCache {
  values = new Map<string, CachedAccessToken>();
  async get(slug: string): Promise<CachedAccessToken | null> {
    return this.values.get(slug) ?? null;
  }
  async set(slug: string, token: CachedAccessToken): Promise<void> {
    this.values.set(slug, token);
  }
  async del(slug: string): Promise<void> {
    this.values.delete(slug);
  }
  async close(): Promise<void> {}
}

describe('DbTokenProvider (read-only)', () => {
  let store: FakeStore;
  let cache: FakeCache;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    store = new FakeStore();
    cache = new FakeCache();
  });

  const provider = () =>
    new DbTokenProvider({
      store,
      cache,
      slugById: new Map([[ACCOUNT_ID, 'depotop-de']]),
    });

  const seed = (overrides: Partial<TokenRow> = {}): void => {
    store.rows.set(ACCOUNT_ID, {
      accountId: ACCOUNT_ID,
      refreshToken: 'v1:encrypted:refresh:envelope',
      reauthFailed: false,
      accessToken: null,
      expiresAt: null,
      ...overrides,
    });
  };

  it('returns the access token ebay_messaging stored in the DB', async () => {
    seed({ accessToken: 'stored-token', expiresAt: new Date(NOW + 3_600_000) });

    await expect(provider().getAccessToken('depotop-de')).resolves.toBe('stored-token');
  });

  it('never calls eBay or writes to the database', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    seed({ accessToken: 'stored-token', expiresAt: new Date(NOW + 3_600_000) });
    const getRowSpy = vi.spyOn(store, 'getTokenRow');

    await provider().getAccessToken('depotop-de');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(getRowSpy).toHaveBeenCalledOnce();
    // The store surface has no write method at all — that is the guarantee.
    expect('markReauthFailed' in store).toBe(false);
  });

  it('prefers Redis and then memory over the DB row', async () => {
    seed({ accessToken: 'db-token', expiresAt: new Date(NOW + 3_600_000) });
    cache.values.set('depotop-de', { accessToken: 'redis-token', expiresAtMs: NOW + 3_600_000 });
    const getRowSpy = vi.spyOn(store, 'getTokenRow');

    const instance = provider();
    await expect(instance.getAccessToken('depotop-de')).resolves.toBe('redis-token');
    await expect(instance.getAccessToken('depotop-de')).resolves.toBe('redis-token');
    expect(getRowSpy).not.toHaveBeenCalled();
  });

  it('re-warms Redis when the token came from the DB', async () => {
    seed({ accessToken: 'db-token', expiresAt: new Date(NOW + 3_600_000) });

    await provider().getAccessToken('depotop-de');

    expect(cache.values.get('depotop-de')).toEqual({
      accessToken: 'db-token',
      expiresAtMs: NOW + 3_600_000,
    });
  });

  it('stops trusting a token inside the 60 s safety margin', async () => {
    seed({ accessToken: 'almost-expired', expiresAt: new Date(NOW + 30_000) });

    const failure = await provider()
      .getAccessToken('depotop-de')
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AccountAuthError);
    expect((failure as AccountAuthError).kind).toBe('reauth');
    expect((failure as AccountAuthError).status).toBe(409);
    expect((failure as AccountAuthError).message).toContain('ebay_messaging');
  });

  it('fails with reauth when the account has no token row', async () => {
    const failure = await provider()
      .getAccessToken('depotop-de')
      .catch((error: unknown) => error);

    expect((failure as AccountAuthError).kind).toBe('reauth');
  });

  it('re-reads the DB after invalidate (401 retry)', async () => {
    seed({ accessToken: 'old-token', expiresAt: new Date(NOW + 3_600_000) });
    const instance = provider();

    await instance.getAccessToken('depotop-de');
    store.rows.set(ACCOUNT_ID, {
      ...store.rows.get(ACCOUNT_ID)!,
      accessToken: 'new-token',
    });
    await instance.invalidate('depotop-de');

    await expect(instance.getAccessToken('depotop-de')).resolves.toBe('new-token');
    expect(cache.values.has('depotop-de')).toBe(true);
  });

  it('maps a database failure to dbUnavailable', async () => {
    store.failReads = true;

    const failure = await provider()
      .getAccessToken('depotop-de')
      .catch((error: unknown) => error);

    expect((failure as AccountAuthError).kind).toBe('dbUnavailable');
    expect((failure as AccountAuthError).status).toBe(503);
  });

  it('reports token metadata without token material', async () => {
    seed({ accessToken: 'stored-token', expiresAt: new Date(NOW + 3_600_000) });

    const status = await provider().getStatus('depotop-de');

    expect(status).toEqual({
      slug: 'depotop-de',
      valid: true,
      needsReauth: false,
      accessExpiresAt: new Date(NOW + 3_600_000).toISOString(),
      source: 'db',
    });
    expect(JSON.stringify(status)).not.toContain('stored-token');
  });

  it('reports an expired DB token as needing re-authorization', async () => {
    seed({ accessToken: 'old', expiresAt: new Date(NOW - 1_000) });

    expect(await provider().getStatus('depotop-de')).toMatchObject({
      valid: false,
      needsReauth: true,
      source: null,
    });
  });

  it('rejects unknown account slugs', async () => {
    const failure = await provider()
      .getAccessToken('nope')
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AccountAuthError);
    expect((failure as AccountAuthError).kind).toBe('unknownAccount');
    expect((failure as AccountAuthError).knownSlugs).toEqual(['depotop-de']);
  });
});
