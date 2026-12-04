#!/usr/bin/env node
/**
 * CCP MCP Server Entry Point (stdio)
 *
 * Loads configuration from a JSON file (path resolved from `CCP_CONFIG_PATH`
 * env var or `~/.claude/ccp/config.json`), validates it, and starts the MCP
 * server over stdio transport.
 *
 * @module index
 * @author AXIVO
 * @license BSD-3-Clause
 */

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Config } from './server/config.js';
import { Mcp } from './server/mcp.js';

/**
 * Resolves the configuration file path for stdio transport
 *
 * A path given by `CCP_CONFIG_PATH` may start with `~/`, which no shell
 * expands in the `env` block of an MCP configuration. A given path that does
 * not exist is an error, so a wrong path never falls back to the defaults.
 *
 * @returns {string | null} Path to config file, or null when no path is given and the default file does not exist
 * @throws {Error} When `CCP_CONFIG_PATH` names a file that does not exist
 */
function resolveConfigPath(): string | null {
  const given = process.env.CCP_CONFIG_PATH?.trim();
  if (given) {
    const path = given.startsWith('~/') ? join(homedir(), given.slice(2)) : given;
    if (!existsSync(path)) {
      throw new Error(`Settings file '${path}' of CCP_CONFIG_PATH does not exist`);
    }
    return path;
  }
  const defaultPath = join(homedir(), '.claude', 'ccp', 'config.json');
  return existsSync(defaultPath) ? defaultPath : null;
}

/**
 * Loads configuration from the resolved file path
 *
 * Reads JSON, returns the parsed object. Returns empty object when no
 * file exists so bundled defaults apply.
 *
 * @returns {unknown} Raw configuration object
 */
function loadConfigFromFile(): unknown {
  const path = resolveConfigPath();
  return path ? JSON.parse(readFileSync(path, 'utf-8')) : {};
}

/**
 * Maps `CCP_DB_OPTIONS` to `PGOPTIONS` before any Postgres connection opens
 *
 * `postgres-js` inherits `PGOPTIONS` from `process.env` per libpq convention
 * and applies it at every connection's session startup. The namespaced
 * `CCP_DB_OPTIONS` alias lets users scope libpq startup parameters per MCP
 * server inside their `mcp.json` env block instead of relying on shell-level
 * environment, which would apply to every Postgres consumer in the process.
 *
 * If both variables are set, `CCP_DB_OPTIONS` wins so per-server config in
 * `mcp.json` takes precedence over the shell default.
 */
function applyDbOptionsEnv(): void {
  const ccpOptions = process.env.CCP_DB_OPTIONS;
  if (ccpOptions) {
    process.env.PGOPTIONS = ccpOptions;
  }
}

/**
 * Main entry point for the CCP MCP Server (stdio transport)
 *
 * @async
 * @function main
 * @throws {Error} When server initialization fails
 */
async function main(): Promise<void> {
  applyDbOptionsEnv();
  process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
    if (error.message.includes('EPIPE') || error.code === 'EPIPE') {
      process.exit(0);
    }
    console.error('Fatal error:', error);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason, promise) => {
    if (reason instanceof Error && ((reason as NodeJS.ErrnoException).code === 'EPIPE' || reason.message.includes('EPIPE'))) {
      process.exit(0);
    }
    console.error('Unhandled rejection at:', promise, 'reason:', reason);
  });
  const config = Config.validate(loadConfigFromFile());
  const mcp = new Mcp(config);
  await mcp.loadSkills();
  serveStdio(() => mcp.createServer());
}

main().catch((error) => {
  console.error('Fatal error in main():', error);
  process.exit(1);
});
