/**
 * CCP MCP Server implementation
 *
 * @module server/mcp
 * @author AXIVO
 * @license BSD-3-Clause
 */

import { McpServer, type RegisteredTool, type ServerContext } from '@modelcontextprotocol/server';
import { memorySkillFiles, type SkillCatalog, SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { z } from 'zod';
import { Database } from '../lib/database.js';
import { Skill } from '../lib/skill.js';
import { Client } from './client.js';
import { Config } from './config.js';
import { McpTool } from './tool.js';

/**
 * Input of a tool, inferred from its Zod input schema
 */
type Input<K extends ToolName> = z.output<ReturnType<McpTool[K]>['inputSchema']>;

/**
 * Names of the tools that take input
 */
type ToolName = Exclude<keyof McpTool, 'status' | 'update'>;

/**
 * CCP MCP Server implementation bridging the Claude Collaboration Platform
 * with Model Context Protocol
 *
 * Provides framework-memory and platform queries through MCP tools, managing
 * the Postgres client, request routing, and response formatting.
 *
 * @class Mcp
 */
export class Mcp {
  private client: Client;
  private config: Config;
  private skills: SkillCatalog | undefined;
  private tool: McpTool;
  private static readonly changes: Record<string, string> = {
    log: 'Your entry was not saved',
    set: 'Your change was not made',
    update: 'The schema was not updated'
  };
  private static readonly toolActions = {
    browse: { kind: 'memory', visibility: 'public' },
    load: { kind: 'memory', visibility: 'private' },
    log: { kind: 'operation', visibility: 'private' },
    render: { kind: 'operation', visibility: 'public' },
    set: { kind: 'operation', visibility: 'private' },
    status: { kind: 'memory', visibility: 'private' },
    update: { kind: 'operation', visibility: 'private' }
  } as const;

  /**
   * Creates a new Mcp instance with the given configuration
   *
   * Configuration is loaded by the entry point (transport-specific) and
   * passed in. This keeps the server transport-agnostic. Initializes the
   * Postgres client and tool definitions. Each `McpServer` is built later by
   * `createServer()`.
   *
   * @param {Config} config - Validated CCP configuration
   */
  constructor(config: Config) {
    this.config = config;
    this.client = new Client(this.config);
    this.tool = new McpTool(this.config);
  }

  /**
   * Returns the registered tools in a wire-friendly shape for the status tool
   *
   * Reads the handles returned by `registerTool`, so `status` always shows
   * what is registered. Schemas are converted through the Standard Schema
   * JSON interface, the same path the SDK uses for `tools/list`, and
   * `_meta.usage` is lifted to a top-level `usage` field.
   *
   * @private
   * @param {Record<string, RegisteredTool>} tools - Registered tools by name
   * @returns {object[]} Array of tool definitions
   */
  private getToolDefinitions(tools: Record<string, RegisteredTool>): Record<string, unknown>[] {
    return Object.keys(tools).sort().map((name) => {
      const tool = tools[name];
      const definition: Record<string, unknown> = { name, title: tool.title, description: tool.description };
      if (tool.inputSchema) {
        definition.inputSchema = tool.inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
      }
      if (tool.outputSchema) {
        definition.outputSchema = tool.outputSchema['~standard'].jsonSchema.output({ target: 'draft-2020-12' });
      }
      if (tool.annotations) {
        definition.annotations = tool.annotations;
      }
      if (Array.isArray(tool._meta?.usage)) {
        definition.usage = tool._meta.usage;
      }
      return definition;
    });
  }

  /**
   * Wraps a tool handler, so a database error says what happened
   *
   * A database that cannot be reached, or that refused a statement, is named
   * as such with its code, and a tool that writes says what did not happen.
   * Any other error is left as it is.
   *
   * @private
   * @param {string} name - Tool name
   * @param {Function} handler - Handler of the tool
   * @returns {Function} Handler with the same arguments
   */
  private guard<A extends unknown[], R>(name: string, handler: (...args: A) => R | Promise<R>): (...args: A) => Promise<R> {
    return async (...args: A): Promise<R> => {
      try {
        return await handler(...args);
      } catch (error) {
        const problem = Database.getProblem(error, this.client.getAddress(), Mcp.changes[name]);
        if (problem) {
          throw new Error(problem, { cause: error });
        }
        throw error;
      }
    };
  }

  /**
   * Handles the browse tool, fetches a URL and returns readable markdown
   *
   * @private
   * @param {Input<'browse'>} args - Tool arguments
   * @param {ServerContext} ctx - Request context
   * @returns {Promise<any>} Tool execution response
   * @throws {Error} When the fetch fails, times out, is cancelled or the page has no readable content
   */
  private async handleBrowse(args: Input<'browse'>, ctx: ServerContext) {
    const result = await this.client.browse(args, ctx.mcpReq.signal);
    return this.structured('browse', result);
  }

  /**
   * Handles the load tool, fetches framework data of the given type
   *
   * @private
   * @param {Input<'load'>} args - Tool arguments
   * @returns {Promise<any>} Tool execution response
   * @throws {Error} When a profile has no parent, the session uuid is invalid or the query fails
   */
  private async handleLoad(args: Input<'load'>) {
    const result = await this.client.load(args.type, args.parent, { limit: args.limit, offset: args.offset, uuid: args.uuid });
    return this.structured('load', result);
  }

  /**
   * Handles the log tool, persists a per-response session row
   *
   * @private
   * @param {Input<'log'>} args - Tool arguments
   * @returns {Promise<any>} Tool execution response
   * @throws {Error} When the session row is missing, a drift trigger refuses the log or the insert fails
   */
  private async handleLog(args: Input<'log'>) {
    const result = await this.client.log(args);
    return this.structured('log', result);
  }

  /**
   * Handles the render tool, renders a formatted output string for the requested key
   *
   * @private
   * @param {Input<'render'>} args - Tool arguments
   * @returns {Promise<any>} Tool execution response
   * @throws {Error} When no profile value or `CCP_PROFILE` is available
   */
  private async handleRender(args: Input<'render'>) {
    const result = await this.client.render(args);
    return this.structured('render', result);
  }

  /**
   * Handles the set tool, sets a framework value and returns resulting row state
   *
   * @private
   * @param {Input<'set'>} args - Tool arguments
   * @returns {Promise<any>} Tool execution response
   * @throws {Error} When no session uuid resolves or the upsert returns no row
   */
  private async handleSet(args: Input<'set'>) {
    const result = await this.client.set(args);
    return this.structured('set', result);
  }

  /**
   * Handles the status tool, returns the full tool surface with usage
   *
   * @private
   * @param {Record<string, RegisteredTool>} tools - Registered tools by name
   * @returns {Promise<any>} Tool execution response
   * @throws {Error} When `CCP_PROFILE` is missing or the database query fails
   */
  private async handleStatus(tools: Record<string, RegisteredTool>) {
    const { metadata, payload, upstream, ...database } = await this.client.status();
    return this.structured('status', { database, metadata, payload, tools: this.getToolDefinitions(tools), upstream });
  }

  /**
   * Handles the update tool, applies any pending migrations
   *
   * @private
   * @param {ServerContext} ctx - Request context
   * @returns {Promise<any>} Tool execution response
   * @throws {Error} When a migration fails, the database cannot be reached or the call is cancelled
   */
  private async handleUpdate(ctx: ServerContext) {
    const result = await this.client.update(ctx.mcpReq.signal);
    return this.structured('update', result);
  }

  /**
   * Registers every tool with the given McpServer registry
   *
   * Each call wires a tool definition from `McpTool` to its handler.
   * The SDK validates incoming arguments against the tool's `inputSchema`
   * and (when present) the tool's response against its `outputSchema`.
   *
   * @private
   * @param {McpServer} server - Server receiving the tool registrations
   * @returns {void}
   */
  private registerAll(server: McpServer): void {
    const tools: Record<string, RegisteredTool> = {};
    tools.browse = server.registerTool('browse', this.tool.browse(), this.guard('browse', this.handleBrowse.bind(this)));
    tools.load = server.registerTool('load', this.tool.load(), this.guard('load', this.handleLoad.bind(this)));
    tools.log = server.registerTool('log', this.tool.log(), this.guard('log', this.handleLog.bind(this)));
    tools.render = server.registerTool('render', this.tool.render(), this.guard('render', this.handleRender.bind(this)));
    tools.set = server.registerTool('set', this.tool.set(), this.guard('set', this.handleSet.bind(this)));
    tools.status = server.registerTool('status', this.tool.status(), this.guard('status', () => this.handleStatus(tools)));
    tools.update = server.registerTool('update', this.tool.update(), this.guard('update', this.handleUpdate.bind(this)));
  }

  /**
   * Builds an output payload for tool responses with structured content
   *
   * Prepends the tool's `action` classification from `toolActions` so agents
   * can branch on `action.kind` (memory vs operation) and `action.visibility`
   * (public vs private) when consuming responses, then JSON-encodes the merged
   * payload into both the text content envelope and the typed
   * `structuredContent` field.
   *
   * @private
   * @param {keyof typeof toolActions} toolName - Tool name used to resolve the action classification
   * @param {object} output - Structured output payload returned by the handler
   * @returns {object} CallToolResult with both text content and structuredContent
   */
  private structured<T extends object>(toolName: keyof typeof Mcp.toolActions, output: T): { content: { type: 'text'; text: string }[]; structuredContent: T & { action: typeof Mcp.toolActions[keyof typeof Mcp.toolActions] } } {
    const payload = { action: Mcp.toolActions[toolName], ...output };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload
    };
  }

  /**
   * Creates a fresh MCP server with every tool registered and the skills attached
   *
   * `serveStdio` may call its factory more than once per connection, so each
   * call builds a new `McpServer`. The Postgres client and the tool
   * definitions stay shared.
   *
   * @returns {McpServer} Server with every tool registered
   */
  createServer(): McpServer {
    const server = new McpServer({ name: 'ccp', version: this.client.getPackageInfo().version }, { capabilities: { tools: {} } });
    this.registerAll(server);
    this.skills?.attach(server);
    return server;
  }

  /**
   * Loads the skills the server carries, once, before the first connection
   *
   * The skills are the rows of type `skill` in the `observation` table. A
   * failure, or a table without one, leaves the server without skills and
   * with all its tools.
   *
   * @returns {Promise<void>}
   */
  async loadSkills(): Promise<void> {
    try {
      const files = Skill.getFiles(await this.client.getObservations('skill'));
      if (Object.keys(files).length > 0) {
        this.skills = await SkillsExtension.load(memorySkillFiles(files));
      }
    } catch (error) {
      console.error('Skills not loaded:', error instanceof Error ? error.message : error);
    }
  }
}
