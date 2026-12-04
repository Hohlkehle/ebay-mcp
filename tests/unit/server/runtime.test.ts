import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { getToolDefinitions } from '@/tool-registry/index.js';
import { AccountAuthError } from '@/accounts/types.js';

const mcpMock = vi.hoisted(() => ({
  close: vi.fn(),
  connect: vi.fn(),
  constructor: vi.fn(),
  registerTool: vi.fn(() => ({ update: vi.fn() })),
  registerResource: vi.fn(),
  getClientCapabilities: vi.fn(() => ({})),
}));

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: vi.fn(function (this: unknown, config) {
    mcpMock.constructor(config);
    // Mirror the McpServer surface the UI bridge touches: `registerResource` for
    // `ui://` views and the underlying `.server` for the capability gate.
    return {
      close: mcpMock.close,
      connect: mcpMock.connect,
      registerTool: mcpMock.registerTool,
      registerResource: mcpMock.registerResource,
      server: {
        oninitialized: undefined,
        getClientCapabilities: mcpMock.getClientCapabilities,
      },
    };
  }),
}));

describe('MCP runtime', () => {
  beforeEach(() => {
    mcpMock.constructor.mockClear();
    mcpMock.registerTool.mockClear();
    mcpMock.close.mockClear();
    mcpMock.connect.mockClear();
    mcpMock.registerResource.mockClear();
    mcpMock.getClientCapabilities.mockClear();
  });

  it('registers the shared tool registry on server construction', async () => {
    const { createEbayMcpRuntime } = await import('@/server/runtime.js');
    const api = {
      initialize: vi.fn(() => Effect.succeed(undefined)),
    };

    const runtime = createEbayMcpRuntime({
      api: api as never,
      serverConfig: { name: 'test-mcp', version: '0.0.0' },
    });

    expect(runtime.api).toBe(api);
    expect(mcpMock.constructor).toHaveBeenCalledWith({ name: 'test-mcp', version: '0.0.0' });
    expect(mcpMock.registerTool).toHaveBeenCalledTimes(getToolDefinitions().length);

    await runtime.initializeApi();
    expect(api.initialize).toHaveBeenCalledOnce();
  });

  it('formats empty-body success as non-empty MCP text (issue #151)', async () => {
    // JSON.stringify(undefined) is not a string; MCP clients reject that content block.
    expect(JSON.stringify(undefined, null, 2)).toBeUndefined();

    const { createEbayMcpRuntime } = await import('@/server/runtime.js');
    const createInventoryLocation = vi.fn(() => Effect.succeed(undefined));
    const api = {
      initialize: vi.fn(() => Effect.succeed(undefined)),
      inventory: { createInventoryLocation },
    };

    createEbayMcpRuntime({
      api: api as never,
      serverConfig: { name: 'test-mcp', version: '0.0.0' },
    });

    const createLocationCall = [...mcpMock.registerTool.mock.calls]
      .reverse()
      .find(([name]) => name === 'ebay_create_inventory_location');
    expect(createLocationCall).toBeDefined();
    const handler = createLocationCall?.[2] as (args: Record<string, unknown>) => Promise<{
      content: Array<{ type: string; text: string }>;
    }>;

    const createLocationResult = await handler({
      merchantLocationKey: 'WH1',
      body: {
        location: {
          address: {
            addressLine1: '1 Main',
            city: 'San Jose',
            stateOrProvince: 'CA',
            postalCode: '95125',
            country: 'US',
          },
        },
      },
    });

    expect(createLocationResult.content).toHaveLength(1);
    expect(createLocationResult.content[0]?.type).toBe('text');
    expect(typeof createLocationResult.content[0]?.text).toBe('string');
    expect(createLocationResult).not.toMatchObject({ isError: true });
    expect(JSON.parse(createLocationResult.content[0]!.text)).toEqual({ status: 'success' });
  });

  it('preserves structured eBay details for a failed registered tool call', async () => {
    const { createEbayMcpRuntime } = await import('@/server/runtime.js');
    const { EbayApiError } = await import('@/ebay-client/request.js');
    const eBayErrors = [
      {
        errorId: 25_709,
        message: 'Invalid header',
        longMessage: 'Invalid value for header Accept-Language',
        parameters: [{ name: 'Accept-Language', value: '*' }],
      },
    ];
    const createInventoryLocation = vi.fn(() =>
      Effect.fail(
        new EbayApiError({
          method: 'POST',
          path: '/sell/inventory/v1/location/WH1',
          cause: { status: 400, data: { errors: eBayErrors } },
        }),
      ),
    );
    const api = {
      initialize: vi.fn(() => Effect.succeed(undefined)),
      inventory: { createInventoryLocation },
    };

    createEbayMcpRuntime({
      api: api as never,
      serverConfig: { name: 'test-mcp', version: '0.0.0' },
    });

    const createLocationCall = [...mcpMock.registerTool.mock.calls]
      .reverse()
      .find(([name]) => name === 'ebay_create_inventory_location');
    const handler = createLocationCall?.[2] as (args: Record<string, unknown>) => Promise<{
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    }>;
    const failedCallResult = await handler({ merchantLocationKey: 'WH1', body: {} });
    const parsedError = JSON.parse(failedCallResult.content[0]?.text ?? '{}');

    expect(failedCallResult.isError).toBe(true);
    expect(parsedError).toEqual({
      error: 'Invalid value for header Accept-Language',
      status: 400,
      details: eBayErrors,
    });
  });
});

describe('MCP runtime — DB account mode', () => {
  beforeEach(() => {
    mcpMock.constructor.mockClear();
    mcpMock.registerTool.mockClear();
    mcpMock.registerResource.mockClear();
  });

  /** Minimal registry double: one account, routing recorded by the fake api. */
  const buildRegistry = (accounts: string[], defaultSlug?: string) => {
    const order = vi.fn();
    const apiFor = vi.fn((slug: string) => {
      order(slug);
      return {
        getConfig: () => ({ accountSlug: slug }),
        inventory: {
          getInventoryItems: vi.fn(() => Effect.succeed({ items: [slug] })),
        },
      };
    });
    const registry = {
      list: () =>
        accounts.map((slug) => ({
          slug,
          label: slug,
          status: 'ACTIVE',
          domain: 'ebay.de',
          marketplaceId: 'EBAY_DE',
          contentLanguage: 'de-DE',
          connected: true,
          needsReauth: false,
        })),
      has: (slug: string) => accounts.includes(slug),
      slugs: () => [...accounts],
      get: (slug: string) => ({ slug }),
      resolveDefaultSlug: (explicit?: string) => {
        const chosen = explicit ?? defaultSlug;
        if (chosen === undefined) {
          if (accounts.length === 1) {
            return accounts[0]!;
          }
          throw new AccountAuthError('ambiguousAccount', 'pick one', { knownSlugs: accounts });
        }
        if (!accounts.includes(chosen)) {
          throw new AccountAuthError('unknownAccount', `unknown ${chosen}`, {
            slug: chosen,
            knownSlugs: accounts,
          });
        }
        return chosen;
      },
      apiFor,
      statusOf: async (slug: string) => ({
        slug,
        valid: true,
        needsReauth: false,
        accessExpiresAt: null,
        source: 'memory' as const,
      }),
    };
    return { registry: registry as never, apiFor, order };
  };

  it('registers the account discovery tools and injects the account argument', async () => {
    const { createEbayMcpRuntime, createAccountSession } = await import('@/server/runtime.js');
    const { registry } = buildRegistry(['depotop-de', 'depotop-fr']);

    createEbayMcpRuntime({
      api: { initialize: vi.fn(() => Effect.succeed(undefined)) } as never,
      serverConfig: { name: 'test-mcp', version: '0.0.0' },
      accounts: { registry, session: createAccountSession() },
    });

    const names = mcpMock.registerTool.mock.calls.map(([name]) => name);
    expect(names).toContain('ebay_list_accounts');
    expect(names).toContain('ebay_account_status');
    expect(names).toContain('ebay_use_account');

    const inventoryCall = mcpMock.registerTool.mock.calls.find(
      ([name]) => name === 'ebay_get_inventory_items',
    );
    const options = inventoryCall?.[1] as { inputSchema: Record<string, unknown> };
    expect(options.inputSchema).toHaveProperty('account');
  });

  it('routes each call to the API of the account named in the arguments', async () => {
    const { createEbayMcpRuntime, createAccountSession } = await import('@/server/runtime.js');
    const { registry, apiFor } = buildRegistry(['depotop-de', 'depotop-fr']);

    createEbayMcpRuntime({
      api: { initialize: vi.fn(() => Effect.succeed(undefined)) } as never,
      serverConfig: { name: 'test-mcp', version: '0.0.0' },
      accounts: { registry, session: createAccountSession() },
    });

    const handler = [...mcpMock.registerTool.mock.calls]
      .reverse()
      .find(([name]) => name === 'ebay_get_inventory_items')?.[2] as (
      args: Record<string, unknown>,
    ) => Promise<{ content: Array<{ text: string }> }>;

    const result = await handler({ account: 'depotop-fr', limit: 1 });
    expect(apiFor).toHaveBeenCalledWith('depotop-fr');
    expect(JSON.parse(result.content[0]!.text)).toEqual({ items: ['depotop-fr'] });
  });

  it('lets ebay_use_account set the session default for later calls', async () => {
    const { createEbayMcpRuntime, createAccountSession } = await import('@/server/runtime.js');
    const { registry, apiFor } = buildRegistry(['depotop-de', 'depotop-fr']);
    const session = createAccountSession();

    createEbayMcpRuntime({
      api: { initialize: vi.fn(() => Effect.succeed(undefined)) } as never,
      serverConfig: { name: 'test-mcp', version: '0.0.0' },
      accounts: { registry, session },
    });

    const handlerFor = (name: string) =>
      [...mcpMock.registerTool.mock.calls]
        .reverse()
        .find(([toolName]) => toolName === name)?.[2] as (
        args: Record<string, unknown>,
      ) => Promise<{ content: Array<{ text: string }> }>;

    await handlerFor('ebay_use_account')({ account: 'depotop-de' });
    expect(session.getDefaultSlug()).toBe('depotop-de');

    await handlerFor('ebay_get_inventory_items')({ limit: 1 });
    expect(apiFor).toHaveBeenLastCalledWith('depotop-de');
  });

  it('returns a typed failure when no account can be resolved', async () => {
    const { createEbayMcpRuntime, createAccountSession } = await import('@/server/runtime.js');
    const { registry } = buildRegistry(['depotop-de', 'depotop-fr']);

    createEbayMcpRuntime({
      api: { initialize: vi.fn(() => Effect.succeed(undefined)) } as never,
      serverConfig: { name: 'test-mcp', version: '0.0.0' },
      accounts: { registry, session: createAccountSession() },
    });

    const handler = [...mcpMock.registerTool.mock.calls]
      .reverse()
      .find(([name]) => name === 'ebay_get_inventory_items')?.[2] as (
      args: Record<string, unknown>,
    ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

    const failed = await handler({ limit: 1 });
    expect(failed.isError).toBe(true);
    expect(JSON.parse(failed.content[0]!.text)).toMatchObject({
      status: 400,
      details: { kind: 'ambiguousAccount', knownAccounts: ['depotop-de', 'depotop-fr'] },
    });
  });
});
