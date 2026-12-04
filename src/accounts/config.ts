import { MySqlAccountStore } from '@/accounts/db.js';
import { AccountRegistry } from '@/accounts/registry.js';
import {
  getDbSettings,
  getDefaultAccountSlug,
  getProxyAuthConfig,
  getRedisSettings,
  isAccountDbMode,
} from '@/shared/environment.js';
import { serverLogger } from '@/shared/logger.js';
import process from 'node:process';

/**
 * Build the account registry from process environment variables.
 *
 * @returns The loaded registry, or `undefined` when not in DB mode (`.env` flow).
 * @throws {AccountAuthError} on fatal misconfiguration (`missingKey`, `dbUnavailable`).
 */
export const createAccountRegistryFromEnv = async (): Promise<AccountRegistry | undefined> => {
  if (!isAccountDbMode()) {
    return;
  }

  const { apiBaseUrl } = getProxyAuthConfig();
  const store = new MySqlAccountStore(getDbSettings());
  const registry = await AccountRegistry.load(
    {
      db: getDbSettings(),
      redis: getRedisSettings(),
      secretsMasterKey: process.env.SECRETS_MASTER_KEY ?? '',
      clientId: process.env.EBAY_CLIENT_ID ?? '',
      clientSecret: process.env.EBAY_CLIENT_SECRET ?? '',
      environment: process.env.EBAY_ENVIRONMENT === 'production' ? 'production' : 'sandbox',
      apiBaseUrl,
      defaultAccount: getDefaultAccountSlug(),
    },
    serverLogger,
    store,
  );

  if (registry.slugs().length === 0) {
    serverLogger.warn(
      'DB mode is enabled but no seller accounts exist in the account database; eBay tools will fail until one is connected.',
    );
  }
  if (getRedisSettings() === undefined) {
    serverLogger.info(
      'REDIS_HOST is not set: the shared ebay:tokens cache is disabled (memory + DB mirror only).',
    );
  }

  return registry;
};
