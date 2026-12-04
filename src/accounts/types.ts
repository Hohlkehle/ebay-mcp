/** Whether the build trusts a value from the shared ebay_messaging database. */
export type AccountAuthErrorKind =
  | 'reauth'
  | 'unknownAccount'
  | 'dbUnavailable'
  | 'missingKey'
  | 'ambiguousAccount'
  | 'config'
  | 'tokenEndpoint';

/** HTTP-like status returned to MCP clients for the failure kind. */
const STATUS_BY_KIND: Record<AccountAuthErrorKind, number> = {
  reauth: 409,
  unknownAccount: 404,
  dbUnavailable: 503,
  ambiguousAccount: 400,
  missingKey: 500,
  config: 500,
  tokenEndpoint: 502,
};

/**
 * Tagged failure raised by the account layer. Every message is safe to return
 * at the MCP boundary: it never contains token material, only the account slug.
 */
export class AccountAuthError extends Error {
  readonly kind: AccountAuthErrorKind;
  readonly slug: string | undefined;
  readonly knownSlugs: readonly string[] | undefined;

  constructor(
    kind: AccountAuthErrorKind,
    message: string,
    options: {
      /** Account slug the failure belongs to, when it concerns one account. */
      slug?: string;
      /** Slugs the caller may choose from, for `unknownAccount` / `ambiguousAccount`. */
      knownSlugs?: readonly string[];
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AccountAuthError';
    this.kind = kind;
    this.slug = options.slug;
    this.knownSlugs = options.knownSlugs;
  }

  /** HTTP-like status used by the MCP failure formatter. */
  get status(): number {
    return STATUS_BY_KIND[this.kind];
  }
}

/** One seller account as exposed to MCP clients (`ebay_list_accounts`). */
export interface AccountInfo {
  readonly slug: string;
  readonly label: string | null;
  readonly status: string;
  /** Regional eBay site, e.g. `ebay.fr`. */
  readonly domain: string;
  /** Normalized eBay marketplace code, e.g. `EBAY_FR` / `EBAY_GB`. */
  readonly marketplaceId: string;
  /** Value for `Content-Language`, e.g. `fr-FR`. */
  readonly contentLanguage: string;
  /** A decryptable refresh token exists and the account is not marked for re-auth. */
  readonly connected: boolean;
  readonly needsReauth: boolean;
}

/** Token metadata for `ebay_account_status`; never carries token material. */
export interface AccountTokenStatus {
  readonly slug: string;
  readonly valid: boolean;
  readonly needsReauth: boolean;
  /** ISO-8601 UTC expiry of the access token, when one is known. */
  readonly accessExpiresAt: string | null;
  readonly source: 'memory' | 'redis' | 'db' | null;
}

/** A row of `ebay_tokens` joined with nothing; raw DB shape. */
export interface TokenRow {
  readonly accountId: number;
  /** Encrypted `v1:` envelope. */
  readonly refreshToken: string;
  readonly reauthFailed: boolean;
  readonly accessToken: string | null;
  readonly expiresAt: Date | null;
}
