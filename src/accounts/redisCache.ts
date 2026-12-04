import { Redis } from 'ioredis';

/** Access-token payload cached in Redis, matching ebay_messaging's shape. */
export interface CachedAccessToken {
  readonly accessToken: string;
  /** Unix ms when the token stops being usable. */
  readonly expiresAtMs: number;
}

/**
 * Fail-safe token cache shared with ebay_messaging.
 *
 * Keys are `ebay:tokens:<slug>` and values are the same
 * `{ accessToken, expiresAtMs }` JSON, so both applications reuse one token
 * instead of racing refreshes. Redis is an accelerator only: any error is
 * swallowed (logged once) and the caller falls back to the database mirror.
 */
export interface TokenCache {
  get(slug: string): Promise<CachedAccessToken | null>;
  set(slug: string, token: CachedAccessToken, ttlSeconds: number): Promise<void>;
  del(slug: string): Promise<void>;
  close(): Promise<void>;
}

/** Cache used when no Redis is configured; every operation is a no-op. */
export class NoopTokenCache implements TokenCache {
  async get(): Promise<CachedAccessToken | null> {
    return null;
  }
  async set(): Promise<void> {}
  async del(): Promise<void> {}
  async close(): Promise<void> {}
}

/** Redis configuration parsed from the same env names ebay_messaging uses. */
export interface RedisConfig {
  readonly host: string;
  readonly port: number;
  readonly password: string;
  readonly db: number;
}

interface CacheLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

/**
 * `ioredis`-backed {@link TokenCache}.
 *
 * Lazy-connect, `maxRetriesPerRequest: 1`, and an `error` handler that logs the
 * first failure only — a dead Redis must not take a tool call down.
 */
export class RedisTokenCache implements TokenCache {
  private readonly client: Redis;
  private cacheWarned = false;

  constructor(
    config: RedisConfig,
    private readonly logger: CacheLogger,
  ) {
    this.client = new Redis({
      host: config.host,
      port: config.port,
      password: config.password === '' ? undefined : config.password,
      db: config.db,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      retryStrategy: (times) => Math.min(times * 1000, 10_000),
    });
    this.client.on('error', (error: Error) => {
      if (!this.cacheWarned) {
        this.cacheWarned = true;
        this.logger.warn('Redis token cache unavailable; falling back to the database mirror', {
          error: error.message,
        });
      }
    });
  }

  private key(slug: string): string {
    return `ebay:tokens:${slug}`;
  }

  async get(slug: string): Promise<CachedAccessToken | null> {
    try {
      const raw = await this.client.get(this.key(slug));
      if (raw === null) {
        return null;
      }
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        typeof (parsed as CachedAccessToken).accessToken === 'string' &&
        typeof (parsed as CachedAccessToken).expiresAtMs === 'number'
      ) {
        return parsed as CachedAccessToken;
      }
      return null;
    } catch {
      return null;
    }
  }

  async set(slug: string, token: CachedAccessToken, ttlSeconds: number): Promise<void> {
    try {
      await this.client.set(this.key(slug), JSON.stringify(token), 'EX', ttlSeconds);
      this.cacheWarned = false;
    } catch {
      // Cache is best-effort; the DB mirror is the durable store.
    }
  }

  async del(slug: string): Promise<void> {
    try {
      await this.client.del(this.key(slug));
    } catch {
      // Ignore: an unreachable cache holds no authoritative state.
    }
  }

  async close(): Promise<void> {
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }
}
