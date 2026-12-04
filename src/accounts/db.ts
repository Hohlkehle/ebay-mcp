import { createPool, type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import type { TokenRow } from '@/accounts/types.js';

/** Database configuration for the shared ebay_messaging MariaDB. */
export interface DbConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

/** One seller account joined with its platform, as stored in the DB. */
export interface DbAccountRow {
  readonly id: number;
  readonly slug: string;
  readonly label: string | null;
  readonly status: string;
  readonly domain: string;
  readonly marketplace: string;
  readonly lang: string;
}

/**
 * Read/write access to the shared account tables.
 *
 * Only the existing ebay_messaging schema is touched: `accounts` and
 * `platforms` are read-only, and `ebay_tokens` gets exactly three kinds of
 * update (access-token mirror, re-auth flag, rotated refresh token). The
 * schema is never created or migrated from here.
 *
 * Every connection is pinned to UTC (`SET time_zone = '+00:00'`), as the shared
 * database server runs in a non-UTC zone and expiry math compares timestamps.
 */
export interface AccountStore {
  listAccountsWithPlatforms(): Promise<DbAccountRow[]>;
  listTokenRows(): Promise<TokenRow[]>;
  /** One account's token row, or null when the account has never been connected. */
  getTokenRow(accountId: number): Promise<TokenRow | null>;
  /** Mirror a freshly minted access token and clear the re-auth flag. */
  saveAccessToken(accountId: number, accessToken: string, expiresAt: Date): Promise<void>;
  /** Persist a rotated refresh token alongside the new access token. */
  saveAccessTokenAndRefreshToken(
    accountId: number,
    accessToken: string,
    expiresAt: Date,
    refreshToken: string,
  ): Promise<void>;
  /** Record that eBay refused the refresh token. */
  markReauthFailed(accountId: number): Promise<void>;
  close(): Promise<void>;
}

interface TokenRowPacket extends RowDataPacket {
  account_id: number;
  refresh_token: string;
  reauth_failed: number | boolean;
  access_token: string | null;
  expires_at: Date | string | null;
}

interface AccountRowPacket extends RowDataPacket {
  id: number;
  slug: string;
  label: string | null;
  status: string;
  domain: string;
  marketplace: string;
  lang: string;
}

const toTokenRow = (packet: TokenRowPacket): TokenRow => ({
  accountId: packet.account_id,
  refreshToken: packet.refresh_token,
  reauthFailed: Boolean(packet.reauth_failed),
  accessToken: packet.access_token,
  // mysql2 with `timezone: 'Z'` returns Date; a string can still appear if the
  // driver config changes, so normalize rather than trust the declared type.
  expiresAt:
    packet.expires_at === null
      ? null
      : packet.expires_at instanceof Date
        ? packet.expires_at
        : new Date(`${packet.expires_at}Z`),
});

/**
 * MySQL-backed {@link AccountStore}.
 *
 * @example
 * ```ts
 * const store = new MySqlAccountStore(getDbConfig());
 * const accounts = await store.listAccountsWithPlatforms();
 * ```
 */
export class MySqlAccountStore implements AccountStore {
  private readonly pool: Pool;

  constructor(config: DbConfig) {
    this.pool = createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      connectionLimit: 5,
      waitForConnections: true,
      // MariaDB on the shared host runs in a non-UTC zone; stringify dates in UTC.
      dateStrings: false,
      timezone: 'Z',
    });

    this.pool.on('connection', (connection: PoolConnection) => {
      // Pin every session to UTC so TIMESTAMP comparisons match our math.
      connection.query("SET time_zone = '+00:00'");
    });
  }

  async listAccountsWithPlatforms(): Promise<DbAccountRow[]> {
    const [rows] = await this.pool.query<AccountRowPacket[]>(
      `SELECT a.id, a.slug, a.label, a.status, p.domain, p.marketplace, p.lang
         FROM accounts a
         JOIN platforms p ON p.id = a.platform_id
        ORDER BY a.slug`,
    );
    return rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      label: row.label,
      status: row.status,
      domain: row.domain,
      marketplace: row.marketplace,
      lang: row.lang,
    }));
  }

  async listTokenRows(): Promise<TokenRow[]> {
    const [rows] = await this.pool.query<TokenRowPacket[]>(
      `SELECT account_id, refresh_token, reauth_failed, access_token, expires_at
         FROM ebay_tokens`,
    );
    return rows.map(toTokenRow);
  }

  async getTokenRow(accountId: number): Promise<TokenRow | null> {
    const [rows] = await this.pool.query<TokenRowPacket[]>(
      `SELECT account_id, refresh_token, reauth_failed, access_token, expires_at
         FROM ebay_tokens
        WHERE account_id = ?
        LIMIT 1`,
      [accountId],
    );
    const [row] = rows;
    return row === undefined ? null : toTokenRow(row);
  }

  async saveAccessToken(accountId: number, accessToken: string, expiresAt: Date): Promise<void> {
    await this.pool.execute(
      `UPDATE ebay_tokens
          SET access_token = ?, expires_at = ?, reauth_failed = 0, updated_at = NOW()
        WHERE account_id = ?`,
      [accessToken, expiresAt, accountId],
    );
  }

  async saveAccessTokenAndRefreshToken(
    accountId: number,
    accessToken: string,
    expiresAt: Date,
    refreshToken: string,
  ): Promise<void> {
    await this.pool.execute(
      `UPDATE ebay_tokens
          SET access_token = ?, expires_at = ?, refresh_token = ?, reauth_failed = 0, updated_at = NOW()
        WHERE account_id = ?`,
      [accessToken, expiresAt, refreshToken, accountId],
    );
  }

  async markReauthFailed(accountId: number): Promise<void> {
    await this.pool.execute(
      `UPDATE ebay_tokens
          SET access_token = NULL, expires_at = NULL, reauth_failed = 1, updated_at = NOW()
        WHERE account_id = ?`,
      [accountId],
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
