import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Implementation } from '@modelcontextprotocol/sdk/types.js';
import { EbaySellerApi } from '@/ebay-apis/ebaySellerApi.js';
import { getEbayConfig, mcpConfig } from '@/shared/environment.js';
import { resolveToolGatingMode } from '@/shared/toolFamilies.js';
import { isReadOnlyModeEnabled, isReadOnlyTool } from '@/server/readOnlyFilter.js';
import {
  createToolGatingController,
  DYNAMIC_MODE_INSTRUCTIONS,
  registerMetaTools,
  toolNamesInFamilies,
} from '@/server/toolGating.js';
import { buildUiToolResult, createUiBridge, type UiBridge } from '@/server/uiBridge.js';
import { getToolEntries, type ToolEntry } from '@/tool-registry/registry.js';
import { getEbayErrorDetails } from '@/shared/errors.js';
import { serverLogger, toolLogger } from '@/shared/logger.js';
import { Effect } from 'effect';
import { z } from 'zod';
import type { AccountRegistry } from '@/accounts/registry.js';
import { AccountAuthError } from '@/accounts/types.js';
import { accountTools, type AccountSession, type RegistryTool } from '@/accounts/accountTools.js';

type ToolArgs = Record<string, unknown>;

/** Set of inputs required to route a tool call in DB (multi-account) mode. */
export interface AccountRouting {
  readonly registry: AccountRegistry;
  readonly session: AccountSession;
}

/**
 * Optional dependencies and metadata for constructing the eBay MCP runtime.
 */
export interface EbayMcpRuntimeOptions {
  /** Optional prebuilt API facade, mainly for tests (and the single-account `.env` mode). */
  api?: EbaySellerApi;
  /** Optional MCP implementation metadata advertised during initialize. */
  serverConfig?: Implementation;
  /** Enables debug/error logs for each tool call when true. */
  logToolExecution?: boolean;
  /** DB-mode account routing; when present every tool accepts an `account` argument. */
  accounts?: AccountRouting;
}

/**
 * Initialized MCP server runtime and eBay API facade.
 */
export interface EbayMcpRuntime {
  /** eBay API facade shared by every registered tool handler (single-account mode). */
  api: EbaySellerApi;
  /** MCP server instance with eBay tools registered. */
  server: McpServer;
  /** Initializes credentials/token state before the server accepts real calls. */
  initializeApi(): Promise<void>;
}

/** `account` argument injected into every routed tool's wire schema. */
const accountArgumentSchema = z
  .string()
  .optional()
  .describe(
    'Seller account slug (see ebay_list_accounts). Defaults to the session account set by ebay_use_account.',
  );

/**
 * Adds the optional `account` argument to a tool's advertised schema without
 * touching the registry entry (the 379 tool definitions stay unchanged).
 */
const withAccountArgument = (entry: ToolEntry) => {
  if (Object.prototype.hasOwnProperty.call(entry.definition.inputSchema, 'account')) {
    return entry.definition.inputSchema;
  }
  return { ...entry.definition.inputSchema, account: accountArgumentSchema };
};

function formatToolSuccess(handlerOutput: unknown) {
  // JSON.stringify(undefined) returns undefined (not a string), which produces an
  // invalid MCP content block and triggers client -32602 on empty-body 201/204s.
  const successDocument =
    handlerOutput === undefined || handlerOutput === null ? { status: 'success' } : handlerOutput;

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(successDocument, null, 2),
      },
    ],
  };
}

function formatToolFailure(error: unknown) {
  if (error instanceof AccountAuthError) {
    const details: Record<string, unknown> = { kind: error.kind };
    if (error.slug !== undefined) {
      details.account = error.slug;
    }
    if (error.knownSlugs !== undefined) {
      details.knownAccounts = error.knownSlugs;
    }
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ error: error.message, status: error.status, details }, null, 2),
        },
      ],
      isError: true,
    };
  }

  const { message, status, errors } = getEbayErrorDetails(error);
  const failureDocument: Record<string, unknown> = { error: message };
  if (status !== undefined) {
    failureDocument.status = status;
  }
  if (errors !== undefined) {
    failureDocument.details = errors;
  }

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(failureDocument, null, 2),
      },
    ],
    isError: true,
  };
}

/**
 * Resolve the eBay API facade for one call, in DB mode.
 *
 * The explicit `account` argument wins, then the session default, then the
 * configured default / sole account; ambiguity is an error rather than a guess.
 */
const resolveCallApi = (routing: AccountRouting, args: ToolArgs): EbaySellerApi => {
  const explicit = typeof args.account === 'string' && args.account !== '' ? args.account : undefined;
  const slug = routing.registry.resolveDefaultSlug(explicit ?? routing.session.getDefaultSlug());
  return routing.registry.apiFor(slug);
};

/** Strip the routing-only `account` argument before the tool handler sees it. */
const withoutAccount = (args: ToolArgs): ToolArgs => {
  if (!Object.prototype.hasOwnProperty.call(args, 'account')) {
    return args;
  }
  const { account: _account, ...rest } = args;
  return rest;
};

function registerTool(
  server: McpServer,
  getApi: (args: ToolArgs) => EbaySellerApi,
  entry: ToolEntry,
  logToolExecution: boolean,
  ui: UiBridge,
  routing?: AccountRouting,
): RegisteredTool {
  const { definition, handler } = entry;

  // Registered plainly (no UI `_meta`) so every host gets a working text tool by
  // default; the capability gate later flips `_meta.ui` on for UI-capable clients.
  const registered = server.registerTool(
    definition.name,
    {
      description: definition.description,
      inputSchema: routing ? withAccountArgument(entry) : definition.inputSchema,
      annotations: definition.annotations,
    },
    async (rawArgs: ToolArgs) => {
      if (logToolExecution) {
        toolLogger.debug(`Executing tool: ${definition.name}`, { args: rawArgs });
      }

      return await Effect.runPromise(
        Effect.tryPromise({
          try: async () => {
            const api = getApi(rawArgs);
            const args = routing ? withoutAccount(rawArgs) : rawArgs;
            return handler(api, args);
          },
          catch: (error) => error,
        }).pipe(
          Effect.map((handlerOutput) => {
            if (logToolExecution) {
              toolLogger.debug(`Tool ${definition.name} completed successfully`);
            }

            if (entry.formatResult) {
              return entry.formatResult(handlerOutput, routing ? withoutAccount(rawArgs) : rawArgs);
            }

            return ui.shouldRender(entry)
              ? buildUiToolResult(entry.ui, handlerOutput)
              : formatToolSuccess(handlerOutput);
          }),
          Effect.catchAll((error) => {
            if (logToolExecution) {
              toolLogger.error(`Tool ${definition.name} failed`, {
                error: getEbayErrorDetails(error).message,
              });
            }

            return Effect.succeed(formatToolFailure(error));
          }),
        ),
      );
    },
  );

  ui.register(entry, registered);
  return registered;
}

/**
 * Register the account-discovery tools (DB mode only). They do not run against
 * a per-account API facade, so they keep their own small registration path.
 */
const registerAccountTools = (
  server: McpServer,
  routing: AccountRouting,
  logToolExecution: boolean,
): void => {
  for (const tool of accountTools) {
    server.registerTool(
      tool.definition.name,
      {
        description: tool.definition.description,
        inputSchema: tool.definition.inputSchema,
        annotations: tool.definition.annotations,
      },
      async (args: ToolArgs) => {
        if (logToolExecution) {
          toolLogger.debug(`Executing tool: ${tool.definition.name}`, { args });
        }
        return await Effect.runPromise(
          Effect.tryPromise({
            try: async () =>
              tool.handler(
                { registry: routing.registry, session: routing.session },
                args,
              ),
            catch: (error) => error,
          }).pipe(
            Effect.map((output) => formatToolSuccess(output)),
            Effect.catchAll((error) => Effect.succeed(formatToolFailure(error))),
          ),
        );
      },
    );
  }
};

/** In-memory session default account holder (stdio: process-wide; HTTP: per session). */
export const createAccountSession = (initial?: string): AccountSession => {
  let defaultSlug = initial;
  return {
    getDefaultSlug: () => defaultSlug,
    setDefaultSlug: (slug) => {
      defaultSlug = slug;
    },
  };
};

/**
 * Create an MCP server runtime and register all eBay tool handlers.
 *
 * @param options - Optional runtime dependencies and metadata overrides.
 * @returns Initialized runtime wrapper containing the MCP server and API facade.
 *
 * @example
 * ```ts
 * const runtime = createEbayMcpRuntime({ logToolExecution: true });
 * await runtime.initializeApi();
 * ```
 */
export const createEbayMcpRuntime = (options: EbayMcpRuntimeOptions = {}): EbayMcpRuntime => {
  // In DB mode the facade is resolved per call; the fallback instance keeps the
  // single-account `.env` flow and tests unchanged.
  const fallbackApi = options.api ?? new EbaySellerApi(getEbayConfig());
  const routing = options.accounts;
  const getApi = routing
    ? (args: ToolArgs) => resolveCallApi(routing, args)
    : () => fallbackApi;
  const serverInfo = options.serverConfig ?? mcpConfig;
  const mode = resolveToolGatingMode();

  // Instructions are set only in dynamic mode so the agent knows the catalogue is
  // hidden behind the discovery tools; default/static modes keep the handshake
  // byte-for-byte unchanged (a bare single-arg construction).
  const server =
    mode.kind === 'dynamic'
      ? new McpServer(serverInfo, { instructions: DYNAMIC_MODE_INSTRUCTIONS })
      : new McpServer(serverInfo);

  const ui = createUiBridge(server, import.meta.url);

  // Static mode registers only the named families; all and dynamic register the
  // full catalogue (dynamic then disables it below, before the transport connects).
  const allEntries = getToolEntries();
  let entries =
    mode.kind === 'static'
      ? (() => {
          const names = toolNamesInFamilies(mode.families);
          return allEntries.filter((entry) => names.has(entry.definition.name));
        })()
      : allEntries;

  // Optional second gate: drop any non-read-only tools after family selection so
  // EBAY_READ_ONLY composes with all / static / dynamic modes.
  if (isReadOnlyModeEnabled()) {
    entries = entries.filter((entry) => isReadOnlyTool(entry.definition));
    serverLogger.info(`EBAY_READ_ONLY: filtered to ${entries.length} read-only tools`);
  }

  // Account tools are always-on in DB mode and never gated by family selection:
  // without them the agent cannot discover a slug to call anything with.
  if (routing) {
    registerAccountTools(server, routing, options.logToolExecution ?? false);
  }

  const handles = new Map<string, RegisteredTool>();
  for (const entry of entries) {
    handles.set(
      entry.definition.name,
      registerTool(server, getApi, entry, options.logToolExecution ?? false, ui, routing),
    );
  }

  if (mode.kind === 'dynamic') {
    // Disable before `connect`: the SDK only emits `tools/listChanged` once the
    // transport is connected, so these flips are silent. The agent re-enables the
    // tools it needs via the meta-tools, which fire `listChanged` post-connect.
    for (const handle of handles.values()) {
      handle.disable();
    }
    registerMetaTools(server, createToolGatingController(handles));
    serverLogger.info(
      `Dynamic tool mode: ${handles.size} eBay tools hidden behind 3 discovery tools`,
    );
  } else if (mode.kind === 'static') {
    serverLogger.info(
      `Static tool mode: registered ${handles.size} tools from families: ${mode.families.join(', ')}`,
    );
  } else {
    serverLogger.info(`Registering ${handles.size} tools`);
  }

  // Install after registration so every UI-eligible tool is captured before the
  // gate can flip their metadata on a UI-capable client's `initialize`.
  ui.installCapabilityGate();

  return {
    api: fallbackApi,
    server,
    async initializeApi() {
      if (routing) {
        // Tokens load lazily per account; nothing to preload.
        return;
      }
      await Effect.runPromise(fallbackApi.initialize());
    },
  };
};

export type { RegistryTool };
export type { AccountSession };
