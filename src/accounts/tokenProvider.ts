import type { AccountStore } from '@/accounts/db.js';
import type { CachedAccessToken, TokenCache } from '@/accounts/redisCache.js';
import { AccountAuthError, type AccountTokenStatus } from '@/accounts/types.js';

/** eBay access tokens live 7200 s; stop trusting one this early. */
const ACCESS_TTL_SAFETY_MARGIN_MS = 60_000;
/** Redis cache TTL for the access token — well under the true 7200 s. */
const CACHE_TTL_SECONDS = 3600;

export interface DbTokenProviderOptions {
  readonly store: AccountStore;
  readonly cache: TokenCache;
  /** Account slugs by numeric account id, as loaded by the registry. */
  readonly slugById: ReadonlyMap<number, string>;
}

interface MemoryEntry {
  readonly token: string;
  readonly expiresAtMs: number;
}

/**
 * Serves the access tokens ebay_messaging already minted.
 *
 * This provider mints nothing and refreshes nothing: it only reads
 * `ebay_tokens.access_token` (plus the shared Redis copy) and reports a
 * re-authorization failure when the stored token is missing or expired.
 * Authorization is owned by ebay_messaging; the MCP server is a consumer.
 *
 * Cascade (first usable wins): in-memory → Redis `ebay:tokens:<slug>` → the
 * `ebay_tokens` mirror.
 *
 * @example
 * ```ts
 * const token = await provider.getAccessToken('depotop-de');
 * ```
 */
export class DbTokenProvider {
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly accountIdBySlug: Map<string, number>;

  constructor(private readonly options: DbTokenProviderOptions) {
    this.accountIdBySlug = new Map(
      [...options.slugById.entries()].map(([accountId, slug]) => [slug, accountId]),
    );
  }

  /** The stored access token for `slug`, or a `reauth` failure when none is usable. */
  async getAccessToken(slug: string): Promise<string> {
    const accountId = this.accountId(slug);

    const inMemory = this.memory.get(slug);
    if (inMemory !== undefined && this.isUsable(inMemory.expiresAtMs)) {
      return inMemory.token;
    }

    const cached = await this.options.cache.get(slug);
    if (cached !== null && this.isUsable(cached.expiresAtMs)) {
      this.remember(slug, cached);
      return cached.accessToken;
    }

    const row = await this.readRow(accountId, slug);
    if (
      row?.accessToken != null &&
      row.expiresAt !== null &&
      this.isUsable(row.expiresAt.getTime())
    ) {
      const mirror: CachedAccessToken = {
        accessToken: row.accessToken,
        expiresAtMs: row.expiresAt.getTime(),
      };
      this.remember(slug, mirror);
      await this.options.cache.set(slug, mirror, CACHE_TTL_SECONDS);
      return mirror.accessToken;
    }

    throw new AccountAuthError(
      'reauth',
      `Account "${slug}" has no valid access token in the shared database. ebay_messaging refreshes tokens; retry once it has done so.`,
      { slug },
    );
  }

  /** Drop the cached copies so the next call re-reads the database. */
  async invalidate(slug: string): Promise<void> {
    this.memory.delete(slug);
    await this.options.cache.del(slug);
  }

  /** Token metadata for `slug`; never contains token material. */
  async getStatus(slug: string): Promise<AccountTokenStatus> {
    const accountId = this.accountId(slug);

    const inMemory = this.memory.get(slug);
    if (inMemory !== undefined && this.isUsable(inMemory.expiresAtMs)) {
      return {
        slug,
        valid: true,
        needsReauth: false,
        accessExpiresAt: new Date(inMemory.expiresAtMs).toISOString(),
        source: 'memory',
      };
    }

    const cached = await this.options.cache.get(slug);
    if (cached !== null && this.isUsable(cached.expiresAtMs)) {
      return {
        slug,
        valid: true,
        needsReauth: false,
        accessExpiresAt: new Date(cached.expiresAtMs).toISOString(),
        source: 'redis',
      };
    }

    const row = await this.readRow(accountId, slug);
    if (
      row?.accessToken != null &&
      row.expiresAt !== null &&
      this.isUsable(row.expiresAt.getTime())
    ) {
      return {
        slug,
        valid: true,
        needsReauth: false,
        accessExpiresAt: row.expiresAt.toISOString(),
        source: 'db',
      };
    }
    return {
      slug,
      valid: false,
      needsReauth: true,
      accessExpiresAt: null,
      source: null,
    };
  }

  private accountId(slug: string): number {
    const accountId = this.accountIdBySlug.get(slug);
    if (accountId === undefined) {
      throw new AccountAuthError('unknownAccount', `Unknown account "${slug}".`, {
        slug,
        knownSlugs: [...this.accountIdBySlug.keys()],
      });
    }
    return accountId;
  }

  /** Read a token row, mapping a database failure to `dbUnavailable`. */
  private async readRow(accountId: number, slug: string) {
    try {
      return await this.options.store.getTokenRow(accountId);
    } catch (error) {
      throw new AccountAuthError(
        'dbUnavailable',
        `Cannot read the token row for "${slug}": ${error instanceof Error ? error.message : String(error)}`,
        { slug, cause: error },
      );
    }
  }

  private isUsable(expiresAtMs: number): boolean {
    return expiresAtMs - ACCESS_TTL_SAFETY_MARGIN_MS > Date.now();
  }

  private remember(slug: string, entry: CachedAccessToken): void {
    this.memory.set(slug, { token: entry.accessToken, expiresAtMs: entry.expiresAtMs });
  }
}
