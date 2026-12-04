import type { AccountStore, DbAccountRow, DbConfig } from '@/accounts/db.js';
import { SecretCodec } from '@/accounts/crypto.js';
import {
  contentLanguageFor,
  localeForContentLanguage,
  normalizeMarketplaceId,
  tradingSiteIdFor,
} from '@/accounts/marketplace.js';
import {
  NoopTokenCache,
  RedisTokenCache,
  type RedisConfig,
  type TokenCache,
} from '@/accounts/redisCache.js';
import { DbTokenProvider } from '@/accounts/tokenProvider.js';
import {
  AccountAuthError,
  type AccountInfo,
  type AccountTokenStatus,
  type TokenRow,
} from '@/accounts/types.js';
import { EbaySellerApi } from '@/ebay-apis/ebaySellerApi.js';
import type { EbayConfig } from '@/shared/ebay.js';
import type { EbayEnvironment } from '@/shared/environment.js';
import { LocaleEnum } from '@/shared/ebayEnums.js';

/** Everything the registry needs from the process environment. */
export interface RegistryEnvironment {
  readonly db: DbConfig;
  readonly redis?: RedisConfig;
  readonly secretsMasterKey: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly environment: EbayEnvironment;
  readonly apiBaseUrl?: string;
  /** Default account slug when a call names none. */
  readonly defaultAccount?: string;
}

interface Logger {
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
}

/** An account plus its derived eBay configuration, as held in memory. */
interface LoadedAccount {
  readonly info: AccountInfo;
  readonly row: DbAccountRow;
  readonly config: EbayConfig;
}

const toLocaleEnum = (contentLanguage: string): LocaleEnum => {
  const locale = localeForContentLanguage(contentLanguage);
  const known = Object.values(LocaleEnum) as string[];
  return known.includes(locale) ? (locale as LocaleEnum) : LocaleEnum.en_US;
};

/**
 * In-memory registry of seller accounts, loaded once from the shared DB.
 *
 * Produces one {@link EbayConfig} per account (marketplace, content language,
 * Trading site id derived from the account's platform) and one lazily built
 * {@link EbaySellerApi} per account, so a tool call routes by account slug
 * instead of by process-global environment.
 *
 * @example
 * ```ts
 * const registry = await AccountRegistry.load(env, logger);
 * const api = registry.apiFor('depotop-de');
 * ```
 */
export class AccountRegistry {
  private readonly byslug = new Map<string, LoadedAccount>();
  private readonly apiCache = new Map<string, EbaySellerApi>();
  private readonly tokenRows = new Map<number, TokenRow>();

  private constructor(
    readonly tokenProvider: DbTokenProvider,
    accounts: readonly LoadedAccount[],
    private readonly env: RegistryEnvironment,
    private readonly logger: Logger,
  ) {
    for (const account of accounts) {
      this.byslug.set(account.info.slug, account);
    }
  }

  /**
   * Load accounts, platforms, and token rows from the DB.
   *
   * @param env - DB/Redis credentials and shared eBay app settings.
   * @param logger - Startup logger for the loaded-account summary.
   * @throws {AccountAuthError} `missingKey` / `dbUnavailable` on fatal misconfiguration.
   */
  static async load(
    env: RegistryEnvironment,
    logger: Logger,
    store: AccountStore,
    cache?: TokenCache,
  ): Promise<AccountRegistry> {
    const codec = new SecretCodec(env.secretsMasterKey);

    let rows: DbAccountRow[];
    let tokens: TokenRow[];
    try {
      [rows, tokens] = await Promise.all([
        store.listAccountsWithPlatforms(),
        store.listTokenRows(),
      ]);
    } catch (error) {
      throw new AccountAuthError(
        'dbUnavailable',
        `Cannot read seller accounts from the account database: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    const tokenByAccountId = new Map(tokens.map((token) => [token.accountId, token]));

    const accounts = rows.map((row) =>
      AccountRegistry.buildAccount(env, codec, row, tokenByAccountId.get(row.id)),
    );

    const tokenCache =
      cache ?? (env.redis ? new RedisTokenCache(env.redis, logger) : new NoopTokenCache());
    const slugById = new Map(rows.map((row) => [row.id, row.slug]));
    const tokenProvider = new DbTokenProvider({
      store,
      cache: tokenCache,
      codec,
      clientId: env.clientId,
      clientSecret: env.clientSecret,
      environment: env.environment,
      apiBaseUrl: env.apiBaseUrl,
      slugById,
    });

    const registry = new AccountRegistry(tokenProvider, accounts, env, logger);
    for (const token of tokens) {
      registry.tokenRows.set(token.accountId, token);
    }

    logger.info(`Account DB mode: ${accounts.length} account(s) loaded`, {
      accounts: accounts.map((account) => ({
        slug: account.info.slug,
        marketplaceId: account.info.marketplaceId,
        connected: account.info.connected,
        needsReauth: account.info.needsReauth,
      })),
      cache: env.redis ? 'redis' : 'memory+db',
    });

    return registry;
  }

  private static buildAccount(
    env: RegistryEnvironment,
    codec: SecretCodec,
    row: DbAccountRow,
    token: TokenRow | undefined,
  ): LoadedAccount {
    const marketplaceId = normalizeMarketplaceId(row.marketplace);
    const contentLanguage = contentLanguageFor(row.lang);
    const decryptable = token !== undefined && codec.canDecrypt(token.refreshToken);
    const needsReauth = token === undefined ? false : token.reauthFailed || !decryptable;

    return {
      row,
      info: {
        slug: row.slug,
        label: row.label,
        status: row.status,
        domain: row.domain,
        marketplaceId,
        contentLanguage,
        connected: token !== undefined && decryptable && !token.reauthFailed,
        needsReauth,
      },
      config: {
        clientId: env.clientId,
        clientSecret: env.clientSecret,
        environment: env.environment,
        apiBaseUrl: env.apiBaseUrl,
        marketplaceId,
        contentLanguage,
        locale: toLocaleEnum(contentLanguage),
        tradingSiteId: tradingSiteIdFor(marketplaceId),
        accountSlug: row.slug,
        tokenProvider: undefined,
      },
    };
  }

  /** Every account, sorted by slug. */
  list(): AccountInfo[] {
    return [...this.byslug.values()].map((account) => account.info);
  }

  /** One account, or a `unknownAccount` failure listing the known slugs. */
  get(slug: string): AccountInfo {
    const account = this.byslug.get(slug);
    if (account === undefined) {
      throw new AccountAuthError('unknownAccount', `Unknown account "${slug}".`, {
        slug,
        knownSlugs: this.slugs(),
      });
    }
    return account.info;
  }

  has(slug: string): boolean {
    return this.byslug.has(slug);
  }

  slugs(): string[] {
    return [...this.byslug.keys()];
  }

  /** Slug used when a call names no account. Never guesses among several. */
  resolveDefaultSlug(explicit?: string): string {
    if (explicit !== undefined && explicit !== '') {
      if (!this.has(explicit)) {
        throw new AccountAuthError('unknownAccount', `Unknown account "${explicit}".`, {
          slug: explicit,
          knownSlugs: this.slugs(),
        });
      }
      return explicit;
    }
    if (this.env.defaultAccount !== undefined && this.env.defaultAccount !== '') {
      // A stale env default must not silently pick a wrong account; fall back to
      // the ambiguity error and say why.
      if (this.has(this.env.defaultAccount)) {
        return this.env.defaultAccount;
      }
      throw new AccountAuthError(
        'unknownAccount',
        `EBAY_MCP_DEFAULT_ACCOUNT="${this.env.defaultAccount}" is not a known account.`,
        { slug: this.env.defaultAccount, knownSlugs: this.slugs() },
      );
    }
    if (this.byslug.size === 1) {
      return [...this.byslug.keys()][0]!;
    }
    throw new AccountAuthError(
      'ambiguousAccount',
      this.byslug.size === 0
        ? 'No seller accounts are configured in the account database.'
        : `Several seller accounts are available (${this.slugs().join(', ')}); pass "account" or call ebay_use_account first.`,
      { knownSlugs: this.slugs() },
    );
  }

  /** Access token for `slug` (mints/refreshes as needed). */
  async accessToken(slug: string): Promise<string> {
    this.get(slug);
    return this.tokenProvider.getAccessToken(slug);
  }

  /** Token metadata for `slug` (never token material). */
  async statusOf(slug: string): Promise<AccountTokenStatus> {
    this.get(slug);
    return this.tokenProvider.getStatus(slug);
  }

  /** Per-account eBay API facade, built on first use and cached. */
  apiFor(slug: string): EbaySellerApi {
    const account = this.byslug.get(slug);
    if (account === undefined) {
      throw new AccountAuthError('unknownAccount', `Unknown account "${slug}".`, {
        slug,
        knownSlugs: this.slugs(),
      });
    }
    const cached = this.apiCache.get(slug);
    if (cached !== undefined) {
      return cached;
    }
    const api = new EbaySellerApi({
      ...account.config,
      tokenProvider: this.tokenProvider,
    });
    this.apiCache.set(slug, api);
    return api;
  }
}
