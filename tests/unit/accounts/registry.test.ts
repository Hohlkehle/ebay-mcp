import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountStore, DbAccountRow } from '@/accounts/db.js';
import { SecretCodec } from '@/accounts/crypto.js';
import type { TokenCache } from '@/accounts/redisCache.js';
import { AccountRegistry } from '@/accounts/registry.js';
import { AccountAuthError, type TokenRow } from '@/accounts/types.js';

const KEY_B64 = randomBytes(32).toString('base64');
const codec = new SecretCodec(KEY_B64);

const accountRows: DbAccountRow[] = [
  {
    id: 1,
    slug: 'depotop',
    label: 'Depotop (FR)',
    status: 'ACTIVE',
    domain: 'ebay.fr',
    marketplace: 'EBAY_FR',
    lang: 'fr',
  },
  {
    id: 2,
    slug: 'depotop-fr',
    label: 'Depotop FR',
    status: 'ACTIVE',
    domain: 'ebay.fr',
    marketplace: 'EBAY_FR',
    lang: 'fr',
  },
  {
    id: 3,
    slug: 'depotop-de',
    label: 'Depotop DE',
    status: 'ACTIVE',
    domain: 'ebay.de',
    marketplace: 'EBAY_DE',
    lang: 'de',
  },
  {
    id: 4,
    slug: 'depotop-uk',
    label: 'Depotop UK',
    status: 'ACTIVE',
    domain: 'ebay.co.uk',
    marketplace: 'EBAY_UK',
    lang: 'en',
  },
];

class FakeStore implements AccountStore {
  rows: DbAccountRow[];
  tokens: TokenRow[];

  constructor(rows = accountRows, tokens: TokenRow[] = []) {
    this.rows = rows;
    this.tokens = tokens;
  }
  async listAccountsWithPlatforms(): Promise<DbAccountRow[]> {
    return this.rows;
  }
  async listTokenRows(): Promise<TokenRow[]> {
    return this.tokens;
  }
  async getTokenRow(accountId: number): Promise<TokenRow | null> {
    return this.tokens.find((token) => token.accountId === accountId) ?? null;
  }
  async saveAccessToken(): Promise<void> {}
  async saveAccessTokenAndRefreshToken(): Promise<void> {}
  async markReauthFailed(): Promise<void> {}
  async close(): Promise<void> {}
}

const noopCache: TokenCache = {
  get: async () => null,
  set: async () => {},
  del: async () => {},
  close: async () => {},
};

const envFor = (defaultAccount?: string) => ({
  db: { host: 'localhost', port: 3306, user: 'u', password: 'p', database: 'ebay_messaging' },
  secretsMasterKey: KEY_B64,
  clientId: 'client-id',
  clientSecret: 'client-secret',
  environment: 'production' as const,
  defaultAccount,
});

const logger = { info: vi.fn(), warn: vi.fn() };

describe('AccountRegistry', () => {
  beforeEach(() => vi.clearAllMocks());

  it('derives per-account marketplace, language, and Trading site id from the platform', async () => {
    const registry = await AccountRegistry.load(envFor(), logger, new FakeStore(), noopCache);

    const de = registry.get('depotop-de');
    expect(de.marketplaceId).toBe('EBAY_DE');
    expect(de.contentLanguage).toBe('de-DE');

    const uk = registry.get('depotop-uk');
    expect(uk.marketplaceId).toBe('EBAY_GB');
    expect(uk.contentLanguage).toBe('en-GB');

    const fr = registry.get('depotop');
    expect(fr.marketplaceId).toBe('EBAY_FR');
    expect(fr.contentLanguage).toBe('fr-FR');
  });

  it('keeps two accounts on the same platform distinct by slug', async () => {
    const registry = await AccountRegistry.load(envFor(), logger, new FakeStore(), noopCache);

    expect(registry.slugs()).toEqual(['depotop', 'depotop-fr', 'depotop-de', 'depotop-uk']);
    const depotop = registry.apiFor('depotop');
    const depotopFr = registry.apiFor('depotop-fr');

    expect(depotop).not.toBe(depotopFr);
    expect(depotop.getConfig().accountSlug).toBe('depotop');
    expect(depotopFr.getConfig().accountSlug).toBe('depotop-fr');
  });

  it('builds one API facade per slug and reuses it', async () => {
    const registry = await AccountRegistry.load(envFor(), logger, new FakeStore(), noopCache);

    expect(registry.apiFor('depotop-de')).toBe(registry.apiFor('depotop-de'));
  });

  it('reports connection state from the token row', async () => {
    const tokens: TokenRow[] = [
      {
        accountId: 1,
        refreshToken: codec.encrypt('refresh-1'),
        reauthFailed: false,
        accessToken: null,
        expiresAt: null,
      },
      {
        accountId: 3,
        refreshToken: codec.encrypt('refresh-3'),
        reauthFailed: true,
        accessToken: null,
        expiresAt: null,
      },
    ];
    const registry = await AccountRegistry.load(
      envFor(),
      logger,
      new FakeStore(accountRows, tokens),
      noopCache,
    );

    expect(registry.get('depotop').connected).toBe(true);
    expect(registry.get('depotop').needsReauth).toBe(false);
    expect(registry.get('depotop-de').needsReauth).toBe(true);
    // No token row at all: not connected, awaiting the first authorization.
    expect(registry.get('depotop-fr').connected).toBe(false);
  });

  it('refuses to guess among several accounts', async () => {
    const registry = await AccountRegistry.load(envFor(), logger, new FakeStore(), noopCache);

    const failure = (() => {
      try {
        registry.resolveDefaultSlug();
      } catch (error) {
        return error;
      }
    })();

    expect(failure).toBeInstanceOf(AccountAuthError);
    expect((failure as AccountAuthError).kind).toBe('ambiguousAccount');
    expect((failure as AccountAuthError).status).toBe(400);
    expect((failure as AccountAuthError).knownSlugs).toHaveLength(4);
  });

  it('prefers explicit, then env default, then the sole account', async () => {
    const sole = await AccountRegistry.load(
      envFor(),
      logger,
      new FakeStore([accountRows[2]!], []),
      noopCache,
    );
    expect(sole.resolveDefaultSlug()).toBe('depotop-de');

    const withDefault = await AccountRegistry.load(
      envFor('depotop-uk'),
      logger,
      new FakeStore(),
      noopCache,
    );
    expect(withDefault.resolveDefaultSlug()).toBe('depotop-uk');
    expect(withDefault.resolveDefaultSlug('depotop-de')).toBe('depotop-de');
  });

  it('rejects unknown account slugs with the known list', async () => {
    const registry = await AccountRegistry.load(envFor(), logger, new FakeStore(), noopCache);

    const failure = (() => {
      try {
        registry.resolveDefaultSlug('nope');
      } catch (error) {
        return error;
      }
    })();

    expect((failure as AccountAuthError).kind).toBe('unknownAccount');
    expect((failure as AccountAuthError).status).toBe(404);
    expect((failure as AccountAuthError).knownSlugs).toContain('depotop-de');
  });

  it('fails loudly when the DB is unreachable', async () => {
    const broken: AccountStore = {
      ...new FakeStore(),
      listAccountsWithPlatforms: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    };

    await expect(AccountRegistry.load(envFor(), logger, broken, noopCache)).rejects.toMatchObject({
      kind: 'dbUnavailable',
    });
  });

  it('requires the master key before touching the DB', async () => {
    const store = new FakeStore();
    const listSpy = vi.spyOn(store, 'listAccountsWithPlatforms');

    await expect(
      AccountRegistry.load({ ...envFor(), secretsMasterKey: '' }, logger, store, noopCache),
    ).rejects.toMatchObject({ kind: 'missingKey' });
    expect(listSpy).not.toHaveBeenCalled();
  });
});
