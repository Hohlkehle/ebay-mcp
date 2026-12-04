import { z } from 'zod';
import { defineTool } from '@/tool-registry/defineTool.js';
import type { ToolEntry } from '@/tool-registry/registry.js';
import { convertToTimestamp } from '@/shared/dateConverter.js';
import { maskToken } from '@/auth/credentialSession.js';
import { getErrorMessage } from '@/shared/errors.js';
import { Data, Effect } from 'effect';

type TokenManagementToolOperation = 'convertDateToTimestamp' | 'refreshAccessToken';

/** Tagged failure raised inside token-management tool handlers. */
class TokenManagementToolError extends Data.TaggedError('TokenManagementToolError')<{
  /** Tool operation that failed. */
  readonly operation: TokenManagementToolOperation;
  /** Human-readable failure message returned at the MCP boundary. */
  readonly message: string;
  /** Lower-level OAuth or date parsing cause. */
  readonly cause?: unknown;
}> {}

const tokenToolError = (
  operation: TokenManagementToolOperation,
  message: string,
  error?: unknown,
): TokenManagementToolError =>
  new TokenManagementToolError({
    operation,
    message: error === undefined ? message : `${message}: ${getErrorMessage(error, String(error))}`,
    ...(error === undefined ? {} : { cause: error }),
  });

const getTokenStatusInputSchema = z.object({});

const convertDateToTimestampInputSchema = z.object({
  dateInput: z
    .union([z.string(), z.number()])
    .describe('Date to convert as an ISO date string, Unix timestamp, or relative time'),
});

const refreshAccessTokenInputSchema = z.object({});

/**
 * Token status and re-read helpers.
 *
 * Credentials are owned by the shared account database: tools that entered or
 * erased tokens (OAuth URL, code exchange, raw token input, clear, display)
 * were removed on purpose, and authorization (consent + refresh) happens in
 * ebay_messaging. What remains reads metadata or re-reads the stored token.
 */
export const tokenManagementEntries: ToolEntry[] = [
  defineTool({
    name: 'ebay_get_token_status',
    description:
      'Check the OAuth token status. In account-database mode this reports the selected account’s token metadata (validity, re-authorization state, access-token expiry, and which cache served it) and never returns token material. Falls back to the .env credential summary when the account database is not configured.',
    inputSchema: getTokenStatusInputSchema.shape,
    handler: async (api) => {
      const config = api.getConfig();
      if (config.tokenProvider !== undefined && config.accountSlug !== undefined) {
        const status = await config.tokenProvider.getStatus(config.accountSlug);
        return {
          account: config.accountSlug,
          ...status,
          message: status.needsReauth
            ? 'This account needs re-authorization in ebay_messaging.'
            : 'Access token is available from the shared account database.',
        };
      }

      const tokenInfo = api.getTokenInfo();
      let currentTokenType = 'none';
      if (tokenInfo.hasUserToken) {
        currentTokenType = 'user_token (10,000-50,000 req/day)';
      } else if (tokenInfo.hasAppAccessToken) {
        currentTokenType = 'app_access_token (1,000 req/day)';
      }

      return {
        hasUserToken: tokenInfo.hasUserToken,
        hasAppAccessToken: tokenInfo.hasAppAccessToken,
        authenticated: api.isAuthenticated(),
        currentTokenType,
        message: api.hasUserTokens()
          ? 'Using user access token with automatic refresh'
          : 'Using app access token from client credentials flow (lower rate limits).',
      };
    },
  }),
  defineTool({
    name: 'ebay_convert_date_to_timestamp',
    description:
      'Convert a date string or number to Unix timestamp (milliseconds). Supports ISO 8601 dates, Unix timestamps (seconds or milliseconds), and relative time (e.g., "in 2 hours", "in 7200 seconds").',
    inputSchema: convertDateToTimestampInputSchema.shape,
    handler: (_api, args) => {
      const { dateInput } = args;

      return Effect.runPromise(
        Effect.gen(function* () {
          const timestamp = yield* convertToTimestamp(dateInput).pipe(
            Effect.mapError((error) =>
              tokenToolError('convertDateToTimestamp', 'Failed to convert date', error),
            ),
          );

          return {
            success: true,
            timestamp,
            input: dateInput,
            formattedDate: new Date(timestamp).toISOString(),
            message: `Successfully converted to timestamp: ${timestamp}ms (${new Date(timestamp).toISOString()})`,
          };
        }),
      );
    },
  }),
  defineTool({
    name: 'ebay_refresh_access_token',
    description:
      'Re-read the access token for the selected account after dropping the local cache. In account-database mode this does NOT mint a token: ebay_messaging owns refreshing, so the call returns the token currently stored in the shared database, or a "no valid token" error when none has been refreshed yet.',
    inputSchema: refreshAccessTokenInputSchema.shape,
    outputSchema: {
      type: 'object',
      properties: {},
      description: 'Success response',
    },
    handler: async (api) => {
      const config = api.getConfig();

      if (config.tokenProvider !== undefined && config.accountSlug !== undefined) {
        const provider = config.tokenProvider;
        const slug = config.accountSlug;
        await provider.invalidate(slug);
        await provider.getAccessToken(slug);
        const status = await provider.getStatus(slug);
        return {
          success: true,
          account: slug,
          message: 'Access token re-read from the shared account database',
          accessTokenExpiry: status.accessExpiresAt,
          source: status.source,
        };
      }

      const authClient = api.getAuthClient().getOAuthClient();
      if (!api.hasUserTokens()) {
        throw tokenToolError(
          'refreshAccessToken',
          'No user tokens available. Add EBAY_USER_REFRESH_TOKEN to your .env file or configure the account database (DB_HOST/DB_NAME).',
        );
      }

      return Effect.runPromise(
        Effect.gen(function* () {
          yield* authClient
            .refreshUserToken()
            .pipe(
              Effect.mapError((error) =>
                tokenToolError('refreshAccessToken', 'Failed to refresh access token', error),
              ),
            );

          return yield* Effect.sync(() => {
            const internalTokens = authClient.getUserTokens();

            return {
              success: true,
              message: 'Access token refreshed successfully',
              accessToken: internalTokens?.userAccessToken
                ? maskToken(internalTokens.userAccessToken)
                : null,
              accessTokenExpiry: internalTokens?.userAccessTokenExpiry
                ? {
                    timestamp: internalTokens.userAccessTokenExpiry,
                    date: new Date(internalTokens.userAccessTokenExpiry).toISOString(),
                    expiresInSeconds: Math.floor(
                      (internalTokens.userAccessTokenExpiry - Date.now()) / 1000,
                    ),
                  }
                : null,
              tokenInfo: api.getTokenInfo(),
            };
          });
        }),
      );
    },
  }),
];
