import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretCodec } from '@/accounts/crypto.js';
import type { AccountStore, DbAccountRow } from '@/accounts/db.js';
import type { CachedAccessToken, TokenCache } from '@/accounts/redisCache.js';
import { DbTokenProvider } from '@/accounts/tokenProvider.js';
import { AccountAuthError, type TokenRow } from '@/accounts/types.js';

const KEY_B64 = randomBytes(32).toString('base64');
const ACCOUNT_ID = 7;
const NOW = 1_700_000_000_000;

/** In-memory AccountStore double. */
class FakeStore implements AccountStore {
  rows = new Map<number, TokenRow>();
  saves: Array<{ accountId: number; accessToken: string; expiresAt: Date; refresh?: string }> = [];
  reauthMarked: number[] = [];

  async listAccountsWithPlatforms(): Promise<DbAccountRow[]> {
    return [];
  }
  async listTokenRows(): Promise<TokenRow[]> {
    return [...this.rows.values()];
  }
  async getTokenRow(accountId: number): Promise<TokenRow | null> {
    return this.rows.get(accountId) ?? null;
  }
  async saveAccessToken(accountId: number, accessToken: string, expiresAt: Date): Promise<void> {
    this.saves.push({ accountId, accessToken, expiresAt });
    const row = this.rows.get(accountId)!;
    this.rows.set(accountId, {
      ...row,
      accessToken,
      expiresAt,
      reauthFailed: false,
    });
  }
  async saveAccessTokenAndRefreshToken(
    accountId: number,
    accessToken: string,
    expiresAt: Date,
    refreshToken: string,
  ): Promise<void> {
    this.saves.push({ accountId, accessToken, expiresAt, refresh: refreshToken });
    const row = this.rows.get(accountId)!;
    this.rows.set(accountId, { ...row, accessToken, expiresAt, refreshToken, reauthFailed: false });
  }
  async markReauthFailed(accountId: number): Promise<void> {
    this.reauthMarked.push(accountId);
    const row = this.rows.get(accountId)!;
    this.rows.set(accountId, { ...row, accessToken: null, expiresAt: null, reauthFailed: true });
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

const setNow = (ms: number): void => {
  vi.spyOn(Date, 'now').mockReturnValue(ms);
};

const buildProvider = (store: FakeStore, cache: FakeCache, fetchImpl = vi.fn()) => {
  const codec = new SecretCodec(KEY_B64);
  const provider = new DbTokenProvider({
    store,
    cache,
    codec,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    environment: 'production',
    slugById: new Map([[ACCOUNT_ID, 'depotop-de']]),
  });
  return { provider, codec, fetchImpl };
};

const tokenResponse = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('DbTokenProvider', () => {
  let store: FakeStore;
  let cache: FakeCache;
  let codec: SecretCodec;

  beforeEach(() => {
    vi.restoreAllMocks();
    setNow(NOW);
    store = new FakeStore();
    cache = new FakeCache();
    codec = new SecretCodec(KEY_B64);
  });

  const seedRow = (overrides: Partial<TokenRow> = {}): void => {
    store.rows.set(ACCOUNT_ID, {
      accountId: ACCOUNT_ID,
      refreshToken: codec.encrypt('refresh-token'),
      reauthFailed: false,
      accessToken: null,
      expiresAt: null,
      ...overrides,
    });
  };

  it('mints a token via refresh and caches it in memory, Redis, and the DB mirror', async () => {
    seedRow();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(tokenResponse({ access_token: 'fresh-token', expires_in: 7200 }));
    const { provider } = buildProvider(store, cache);

    await expect(provider.getAccessToken('depotop-de')).resolves.toBe('fresh-token');

    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0]!;
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('refresh-token');
    // eBay answers invalid_scope when refresh carries a scope parameter.
    expect(body.has('scope')).toBe(false);

    expect(cache.values.get('depotop-de')?.accessToken).toBe('fresh-token');
    expect(store.saves[0]).toMatchObject({ accountId: ACCOUNT_ID, accessToken: 'fresh-token' });
  });

  it('serves the second call from memory without another refresh', async () => {
    seedRow();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(tokenResponse({ access_token: 'fresh-token', expires_in: 7200 }));
    const { provider } = buildProvider(store, cache);

    await provider.getAccessToken('depotop-de');
    await provider.getAccessToken('depotop-de');

    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('falls back to the Redis copy before refreshing', async () => {
    seedRow();
    cache.values.set('depotop-de', { accessToken: 'redis-token', expiresAtMs: NOW + 3_600_000 });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const { provider } = buildProvider(store, cache);

    await expect(provider.getAccessToken('depotop-de')).resolves.toBe('redis-token');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to the DB mirror and re-warms Redis', async () => {
    seedRow({ accessToken: 'db-token', expiresAt: new Date(NOW + 3_600_000) });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const { provider } = buildProvider(store, cache);

    await expect(provider.getAccessToken('depotop-de')).resolves.toBe('db-token');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(cache.values.get('depotop-de')?.accessToken).toBe('db-token');
  });

  it('stops trusting a token inside the 60 s safety margin', async () => {
    seedRow();
    cache.values.set('depotop-de', { accessToken: 'almost-expired', expiresAtMs: NOW + 30_000 });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(tokenResponse({ access_token: 'new-token', expires_in: 7200 }));
    const { provider } = buildProvider(store, cache);

    await expect(provider.getAccessToken('depotop-de')).resolves.toBe('new-token');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('shares one in-flight refresh between concurrent calls', async () => {
    seedRow();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(tokenResponse({ access_token: 'shared-token', expires_in: 7200 }));
    const { provider } = buildProvider(store, cache);

    const results = await Promise.all([
      provider.getAccessToken('depotop-de'),
      provider.getAccessToken('depotop-de'),
      provider.getAccessToken('depotop-de'),
    ]);

    expect(results).toEqual(['shared-token', 'shared-token', 'shared-token']);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('marks the account for re-authorization on invalid_grant', async () => {
    seedRow();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      tokenResponse({ error: 'invalid_grant', error_description: 'refresh token is invalid' }, 400),
    );
    const { provider } = buildProvider(store, cache);

    const failure = await provider.getAccessToken('depotop-de').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AccountAuthError);
    expect((failure as AccountAuthError).kind).toBe('reauth');
    expect((failure as AccountAuthError).status).toBe(409);
    expect(store.reauthMarked).toEqual([ACCOUNT_ID]);
    expect(store.rows.get(ACCOUNT_ID)?.reauthFailed).toBe(true);
  });

  it('treats an undecryptable refresh token as needing re-authorization', async () => {
    store.rows.set(ACCOUNT_ID, {
      accountId: ACCOUNT_ID,
      refreshToken: 'v1:bad:bad:bad',
      reauthFailed: false,
      accessToken: null,
      expiresAt: null,
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const { provider } = buildProvider(store, cache);

    const failure = await provider.getAccessToken('depotop-de').catch((error: unknown) => error);

    expect((failure as AccountAuthError).kind).toBe('reauth');
    expect(store.reauthMarked).toEqual([ACCOUNT_ID]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('persists a rotated refresh token when eBay returns one', async () => {
    seedRow();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      tokenResponse({
        access_token: 'fresh-token',
        refresh_token: 'rotated-refresh',
        expires_in: 7200,
      }),
    );
    const { provider } = buildProvider(store, cache);

    await provider.getAccessToken('depotop-de');

    expect(store.saves[0]?.refresh).toBeDefined();
    expect(codec.decrypt(store.saves[0]!.refresh!)).toBe('rotated-refresh');
  });

  it('invalidates every layer on demand', async () => {
    seedRow();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(tokenResponse({ access_token: 'token-1', expires_in: 7200 }))
      .mockResolvedValueOnce(tokenResponse({ access_token: 'token-2', expires_in: 7200 }));
    const { provider } = buildProvider(store, cache);

    await provider.getAccessToken('depotop-de');
    await provider.invalidate('depotop-de');
    await expect(provider.getAccessToken('depotop-de')).resolves.toBe('token-2');
  });

  it('reports token metadata without token material', async () => {
    seedRow();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      tokenResponse({ access_token: 'fresh-token', expires_in: 7200 }),
    );
    const { provider } = buildProvider(store, cache);

    await provider.getAccessToken('depotop-de');
    const status = await provider.getStatus('depotop-de');

    expect(status).toEqual({
      slug: 'depotop-de',
      valid: true,
      needsReauth: false,
      accessExpiresAt: new Date(NOW + 7_200_000).toISOString(),
      source: 'memory',
    });
    expect(JSON.stringify(status)).not.toContain('fresh-token');
  });

  it('reports needsReauth for an account already flagged in the DB', async () => {
    seedRow({ reauthFailed: true });
    const { provider } = buildProvider(store, cache);

    const status = await provider.getStatus('depotop-de');
    expect(status.needsReauth).toBe(true);
    expect(status.valid).toBe(false);
  });

  it('rejects unknown account slugs', async () => {
    const { provider } = buildProvider(store, cache);

    const failure = await provider.getAccessToken('nope').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AccountAuthError);
    expect((failure as AccountAuthError).kind).toBe('unknownAccount');
    expect((failure as AccountAuthError).knownSlugs).toEqual(['depotop-de']);
  });
});

describe('DbTokenProvider — non-grant token errors', () => {
  it('reports an OAuth client failure as a token-endpoint error, not a re-auth', async () => {
    const { SecretCodec } = await import('@/accounts/crypto.js');
    const codec = new SecretCodec(KEY_B64);
    const store = new FakeStore();
    store.rows.set(ACCOUNT_ID, {
      accountId: ACCOUNT_ID,
      refreshToken: codec.encrypt('refresh-token'),
      reauthFailed: false,
      accessToken: null,
      expiresAt: null,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      tokenResponse(
        { error: 'invalid_client', error_description: 'client authentication failed' },
        401,
      ),
    );
    const provider = new DbTokenProvider({
      store,
      cache: new FakeCache(),
      codec,
      clientId: 'bad',
      clientSecret: 'bad',
      environment: 'production',
      slugById: new Map([[ACCOUNT_ID, 'depotop-de']]),
    });

    const failure = await provider.getAccessToken('depotop-de').catch((error: unknown) => error);

    expect((failure as AccountAuthError).kind).toBe('tokenEndpoint');
    expect((failure as AccountAuthError).status).toBe(502);
    // A client-auth failure must not flag the seller account for re-authorization.
    expect(store.reauthMarked).toEqual([]);
  });
});
