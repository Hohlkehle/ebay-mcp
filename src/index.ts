#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { validateEnvironmentConfig } from '@/shared/environment.js';
import {
  createAccountSession,
  createEbayMcpRuntime,
  type EbayMcpRuntime,
} from '@/server/runtime.js';
import { createAccountRegistryFromEnv } from '@/accounts/config.js';
import { runDiagnostics } from '@/cli/diagnostics.js';
import { runSetup } from '@/cli/setup.js';
import { runSkillsWizard } from '@/cli/skills.js';
import { getErrorMessage } from '@/shared/errors.js';
import { serverLogger, getLogPaths, isFileLoggingEnabled } from '@/shared/logger.js';
import { getCachedUpdateNotice } from '@/shared/version.js';
import { Effect, Either } from 'effect';
import process from 'node:process';

const args = process.argv.slice(2);

const runCliCommand = async (label: string, command: () => Promise<void>): Promise<void> => {
  const commandOutcome = await Effect.runPromise(
    Effect.either(
      Effect.tryPromise({
        try: command,
        catch: (error) => error,
      }),
    ),
  );

  if (Either.isLeft(commandOutcome)) {
    serverLogger.error(`${label} failed`, {
      error: getErrorMessage(commandOutcome.left, String(commandOutcome.left)),
    });
    process.exit(1);
  }

  process.exit(0);
};

if (args.includes('setup')) {
  await runCliCommand('Setup', runSetup);
}

if (args.includes('skills')) {
  await runCliCommand('Skills install', runSkillsWizard);
}

if (args.includes('diagnose')) {
  const exportReport = args.includes('--export') || args.includes('-e');
  await runCliCommand('Diagnostics', () => runDiagnostics(exportReport));
}

/**
 * eBay API MCP Server
 * Provides access to eBay APIs through Model Context Protocol
 */
class EbayMcpServer {
  private runtime: EbayMcpRuntime | undefined;

  constructor() {
    this.setupErrorHandling();
  }

  /**
   * Build the runtime: DB mode when the account database is configured, the
   * single-account `.env` flow otherwise.
   */
  private async build(): Promise<void> {
    const registry = await createAccountRegistryFromEnv();
    this.runtime = createEbayMcpRuntime(
      registry === undefined
        ? { logToolExecution: true }
        : {
            logToolExecution: true,
            accounts: { registry, session: createAccountSession() },
          },
    );
  }

  /**
   * Initialize the API (load tokens from storage; no-op per account in DB mode)
   */
  private async initialize(): Promise<void> {
    await this.runtime?.initializeApi();
  }

  private setupErrorHandling(): void {
    process.on('SIGINT', async () => {
      serverLogger.info('Received SIGINT, shutting down...');
      await this.runtime?.server.close();
      process.exit(0);
    });
  }

  async run(): Promise<void> {
    serverLogger.info('Starting eBay API MCP Server');

    // stdout is reserved for the MCP protocol, so a TTY update box (used by the
    // CLIs) can't run here — surface any newer version as a stderr log line.
    const updateNotice = getCachedUpdateNotice();
    if (updateNotice) {
      serverLogger.info(updateNotice);
    }

    // Validate environment configuration
    const validation = validateEnvironmentConfig();

    // Log informational notices (e.g. proxy auth mode)
    validation.infos.forEach((notice) => {
      serverLogger.info(notice);
    });

    // Log warnings
    if (validation.warnings.length > 0) {
      validation.warnings.forEach((warning) => {
        serverLogger.warn(warning);
      });
    }

    // Log errors and exit if configuration is invalid
    if (!validation.isValid) {
      validation.errors.forEach((error) => {
        serverLogger.error(error);
      });
      serverLogger.error('Please fix the configuration errors and restart the server.');
      process.exit(1);
    }

    serverLogger.info('Initializing API client');
    await this.build();
    await this.initialize();
    if (this.runtime === undefined) {
      throw new Error('MCP runtime was not created');
    }

    // Log log file locations if file logging is enabled
    if (isFileLoggingEnabled()) {
      const paths = getLogPaths();
      serverLogger.info('File logging enabled', {
        logDir: paths.logDir,
        errorLog: paths.errorLog,
        combinedLog: paths.combinedLog,
      });
    }

    const transport = new StdioServerTransport();
    await this.runtime.server.connect(transport);
    serverLogger.info('eBay API MCP Server running on stdio');
  }
}

// Start the server
const server = new EbayMcpServer();
const started = await Effect.runPromise(
  Effect.either(
    Effect.tryPromise({
      try: () => server.run(),
      catch: (error) => error,
    }),
  ),
);

if (Either.isLeft(started)) {
  const error = started.left;
  serverLogger.error('Fatal error running server', {
    error: getErrorMessage(error, String(error)),
    stack: error instanceof Error ? error.stack : undefined,
  });
  process.exit(1);
}
