import { z } from 'zod';
import type { AccountRegistry } from '@/accounts/registry.js';
import { AccountAuthError } from '@/accounts/types.js';
import type { ToolDefinition } from '@/tool-registry/types.js';

/** Formats a tool result as a plain JSON document (protocol boundary runs later). */
const jsonDocument = (value: unknown) => value;

/** Mutable default account for one MCP session / process. */
export interface AccountSession {
  getDefaultSlug(): string | undefined;
  setDefaultSlug(slug: string | undefined): void;
}

/** A registry-backed tool that does not operate on a single account API client. */
export interface RegistryTool {
  readonly definition: ToolDefinition;
  readonly handler: (
    context: { registry: AccountRegistry; session: AccountSession },
    args: Record<string, unknown>,
  ) => unknown;
}

const accountOnlySchema = z.object({
  account: z
    .string()
    .optional()
    .describe('Account slug; defaults to the session account (see ebay_use_account).'),
});

const useAccountSchema = z.object({
  account: z.string().min(1).describe('Account slug to use as the session default.'),
});

/**
 * Account-discovery tools. These are registered by the MCP runtime itself (not
 * by `defineTool`) because they need the account registry and the session
 * default rather than a per-account eBay API facade.
 */
export const accountTools: RegistryTool[] = [
  {
    definition: {
      name: 'ebay_list_accounts',
      title: 'List seller accounts',
      description:
        'List the eBay seller accounts available in the shared account database, with their marketplace, connection state, and whether they need re-authorization. Use the returned slug as the "account" argument of other tools, or pass it to ebay_use_account to make it the default.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    handler: ({ registry, session }) => {
      const accounts = registry.list();
      const slugs = accounts.map((account) => account.slug);
      return jsonDocument({
        accounts,
        defaultAccount: session.getDefaultSlug() ?? null,
        knownSlugs: slugs,
      });
    },
  },
  {
    definition: {
      name: 'ebay_account_status',
      title: 'Seller account token status',
      description:
        'Show token metadata for one seller account (validity, re-authorization state, access-token expiry, and which cache served it). Never returns token material.',
      inputSchema: accountOnlySchema.shape,
      annotations: { readOnlyHint: true },
    },
    handler: async ({ registry, session }, args) => {
      const slug =
        typeof args.account === 'string' && args.account !== '' ? args.account : undefined;
      // The session default (ebay_use_account) wins over the env default; both
      // are just "no explicit account named on this call".
      const target = registry.resolveDefaultSlug(slug ?? session.getDefaultSlug());
      const status = await registry.statusOf(target);
      return jsonDocument(status);
    },
  },
  {
    definition: {
      name: 'ebay_use_account',
      title: 'Select default seller account',
      description:
        'Set the default seller account for this session so subsequent tool calls may omit the "account" argument. Passing "account" on a call still overrides it for that call.',
      inputSchema: useAccountSchema.shape,
      annotations: { readOnlyHint: false },
    },
    handler: ({ registry, session }, args) => {
      const slug = String(args.account);
      if (!registry.has(slug)) {
        throw new AccountAuthError('unknownAccount', `Unknown account "${slug}".`, {
          slug,
          knownSlugs: registry.slugs(),
        });
      }
      session.setDefaultSlug(slug);
      return jsonDocument({ defaultAccount: slug });
    },
  },
];
