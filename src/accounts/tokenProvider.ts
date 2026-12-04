import type { AccountStore } from '@/accounts/db.js';
import type { SecretCodec } from '@/accounts/crypto.js';
import type { CachedAccessToken, TokenCache } from '@/accounts/redisCache.js';
import { AccountAuthError, type AccountTokenStatus } from '@/accounts/types.js';
import { getBaseUrl } from '@/shared/environment.js';
import { getErrorMessage } from '@/shared/errors.js';
import type { EbayEnvironment } from '@/shared/environment.js';

/** eBay access tokens live 7200 s; stop trusting one this early. */
const ACCESS_TTL_SAFETY_MARGIN_MS = 60_000;
/** Redis cache TTL for the access token — well under the true 7200 s. */
const CACHE_TTL_SECONDS = 3600;

/** What the eBay token endpoint returns. */
export interface TokenEndpointResponse {
  readonly access_token: string;
  readonly expires_in: number;
  readonly refresh_token?: string;
  readonly error?: string;
  readonly error_description?: string;
}

/** Injected HTTP boundary, so tests never touch the network. */
export type TokenEndpoint = (
  body: URLSearchParams,
  signal?: AbortSignal,
) => Promise<{ status: number; data: TokenEndpointResponse | null }>;

export interface DbTokenProviderOptions {
  readonly store: AccountStore;
  readonly cache: TokenCache;
  readonly codec: SecretCodec;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly environment: EbayEnvironment;
  /** Base URL override for the token endpoint (`EBAY_MCP_API_BASE_URL`). */
  readonly apiBaseUrl?: string;
  /** Account slugs by numeric account id, as loaded by the registry. */
  readonly slugById: ReadonlyMap<number, string>;
  /** Name of the account on whose behalf a connection-credential client token is minted. */
  readonly logger?: { info(message: string): void; warn(message: string, meta?: unknown): void };
}

interface MemoryEntry {
  readonly token: string;
  readonly expiresAtMs: number;
}

/**
 * Issues eBay access tokens from credentials stored in the shared database.
 *
 * Cascade (first usable wins): in-memory → Redis `ebay:tokens:<slug>` → the
 * `ebay_tokens` mirror → a refresh round-trip. Every layer is refreshed from a
 * successful mint. A refresh that eBay rejects with `invalid_grant` is
 * persisted as `reauth_failed` and surfaces as `AccountAuthError('reauth')`.
 *
 * Concurrent requests for the same account share one in-flight refresh
 * (single-flight), so N parallel tool calls never mint N tokens.
 *
 * @example
 * ```ts
 * const token = await provider.getAccessToken('depotop-de');
 * ```
 */
export class DbTokenProvider {
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly inFlight = new Map<string, Promise<string>>();
  /** Accounts whose next call must refresh (a 401 means every cached copy is stale). */
  private readonly forceRefresh = new Set<string>();
  private readonly accountIdBySlug: Map<string, number>;

  constructor(private readonly options: DbTokenProviderOptions) {
    this.accountIdBySlug = new Map(
      [...options.slugById.entries()].map(([accountId, slug]) => [slug, accountId]),
    );
  }

  /** A valid access token for `slug`, minting a new one when necessary. */
  async getAccessToken(slug: string): Promise<string> {
    const accountId = this.accountId(slug);

    if (!this.forceRefresh.has(slug)) {
      const inMemory = this.memory.get(slug);
      if (inMemory !== undefined && this.isUsable(inMemory.expiresAtMs)) {
        return inMemory.token;
      }

      const cached = await this.options.cache.get(slug);
      if (cached !== null && this.isUsable(cached.expiresAtMs)) {
        this.remember(slug, cached);
        return cached.accessToken;
      }
    }

    const pending = this.inFlight.get(slug);
    if (pending !== undefined) {
      return pending;
    }

    const refresh = this.refreshWithMirrorFallback(slug, accountId).finally(() => {
      this.inFlight.delete(slug);
    });
    this.inFlight.set(slug, refresh);
    return refresh;
  }

  /**
   * Drop every cached copy of the account's access token (used on a 401 retry).
   * The next {@link getAccessToken} must mint a fresh token, so the DB mirror is
   * not trusted either — a 401 proves the mirrored copy is stale.
   */
  async invalidate(slug: string): Promise<void> {
    this.memory.delete(slug);
    this.forceRefresh.add(slug);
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

    const row = await this.options.store.getTokenRow(accountId);
    if (row === null) {
      return { slug, valid: false, needsReauth: true, accessExpiresAt: null, source: null };
    }
    if (
      row.accessToken !== null &&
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
      valid: !row.reauthFailed,
      needsReauth: row.reauthFailed,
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

  private isUsable(expiresAtMs: number): boolean {
    return expiresAtMs - ACCESS_TTL_SAFETY_MARGIN_MS > Date.now();
  }

  private remember(slug: string, entry: CachedAccessToken): void {
    this.memory.set(slug, { token: entry.accessToken, expiresAtMs: entry.expiresAtMs });
  }

  /**
   * Use the DB-mirrored access token when still valid; otherwise refresh.
   * A mirrored token is re-advertised into Redis so the shared cache heals.
   */
  private async refreshWithMirrorFallback(slug: string, accountId: number): Promise<string> {
    const row = await this.options.store.getTokenRow(accountId);

    if (this.forceRefresh.has(slug)) {
      // A 401 proved every cached token stale; skip the mirror and mint new.
      return this.refresh(slug, accountId);
    }

    if (
      row !== null &&
      row.accessToken !== null &&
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

    return this.refresh(slug, accountId);
  }

  /** Mint a new access token with the stored refresh token. */
  private async refresh(slug: string, accountId: number): Promise<string> {
    const row = await this.options.store.getTokenRow(accountId);
    if (row === null) {
      throw new AccountAuthError(
        'reauth',
        `Account "${slug}" has no eBay credentials yet; connect it in ebay_messaging first.`,
        { slug },
      );
    }

    let refreshToken: string;
    try {
      refreshToken = this.options.codec.decrypt(row.refreshToken, slug);
    } catch (error) {
      await this.options.store.markReauthFailed(accountId);
      throw error;
    }

    let response: { status: number; data: TokenEndpointResponse | null };
    try {
      // No `scope` parameter: eBay answers `invalid_scope` when the requested
      // set exceeds what the refresh token was granted.
      response = await this.postTokenEndpoint(
        new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
      );
    } catch (error) {
      throw new AccountAuthError(
        'dbUnavailable',
        `eBay token endpoint unreachable for "${slug}": ${getErrorMessage(error)}`,
        { slug, cause: error },
      );
    }

    const data = response.data;
    if (response.status === 200 && data !== null && typeof data.access_token === 'string') {
      await this.persist(slug, accountId, data, refreshToken);
      return data.access_token;
    }

    if (response.status === 400 && data?.error === 'invalid_grant') {
      await this.options.store.markReauthFailed(accountId);
      await this.invalidate(slug);
      throw new AccountAuthError(
        'reauth',
        `Account "${slug}" must be re-authorized in ebay_messaging: eBay refused the refresh token.`,
        { slug },
      );
    }

    const description = data?.error_description ?? data?.error ?? `HTTP ${response.status}`;
    throw new AccountAuthError(
      'tokenEndpoint',
      `eBay rejected the token refresh for "${slug}": ${description}. This is a server-side token endpoint error, not a revoked authorization; flip EBAY_ENVIRONMENT if the account lives in the other environment.`,
      { slug },
    );
  }

  private async persist(
    slug: string,
    accountId: number,
    data: TokenEndpointResponse,
    previousRefreshToken: string,
  ): Promise<void> {
    const expiresAtMs = Date.now() + data.expires_in * 1000;
    const entry: CachedAccessToken = { accessToken: data.access_token, expiresAtMs };

    this.forceRefresh.delete(slug);
    this.remember(slug, entry);
    const cacheTtl = Math.min(CACHE_TTL_SECONDS, Math.max(60, Math.floor(data.expires_in) - 120));
    await this.options.cache.set(slug, entry, cacheTtl);

    // eBay does not rotate refresh tokens; if one ever arrives, keep it
    // immediately even though the mirror write may still be in flight.
    if (typeof data.refresh_token === 'string' && data.refresh_token !== previousRefreshToken) {
      const envelope = this.options.codec.encrypt(data.refresh_token);
      await this.options.store.saveAccessTokenAndRefreshToken(
        accountId,
        data.access_token,
        new Date(expiresAtMs),
        envelope,
      );
      return;
    }
    await this.options.store.saveAccessToken(accountId, data.access_token, new Date(expiresAtMs));
  }

  private async postTokenEndpoint(body: URLSearchParams): Promise<{
    status: number;
    data: TokenEndpointResponse | null;
  }> {
    const tokenUrl = `${getBaseUrl(this.options.environment, this.options.apiBaseUrl)}/identity/v1/oauth2/token`;
    const basic = Buffer.from(`${this.options.clientId}:${this.options.clientSecret}`).toString(
      'base64',
    );

    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basic}`,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    let data: TokenEndpointResponse | null = null;
    try {
      data = (await response.json()) as TokenEndpointResponse;
    } catch {
      data = null;
    }
    return { status: response.status, data };
  }
}
