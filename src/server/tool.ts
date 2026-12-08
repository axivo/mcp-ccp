/**
 * MCP Tool Definitions for CCP Integration
 *
 * @module server/tool
 * @author AXIVO
 * @license BSD-3-Clause
 */

import { z } from 'zod';
import { Config } from './config.js';

/**
 * MCP Tool Definitions for CCP Integration
 *
 * Provides MCP tool definitions that bridge the Claude Collaboration
 * Platform's Postgres-backed framework memory with Model Context Protocol,
 * enabling Claude agents to query observations, impulses, feelings, and
 * profile inheritance chains.
 *
 * Each method returns an inline literal config object passed directly
 * to `McpServer.registerTool`. Return types are intentionally inferred
 * (not annotated as a wide alias) so TypeScript can capture each tool's
 * specific input shape and propagate it to the handler signature.
 *
 * Reads the active `Config` instance to source the result size cap
 * advertised on the `load` tool's `_meta` block.
 *
 * @class McpTool
 */
export class McpTool {
  private config: Config;

  /**
   * Creates a new McpTool registry bound to the active configuration
   *
   * @param {Config} config - CCP configuration instance
   */
  constructor(config: Config) {
    this.config = config;
  }

  /**
   * Creates MCP tool for browsing a web page in reader mode
   *
   * Fetches the URL, runs Mozilla Readability to extract the main content,
   * converts it to markdown via Turndown. Mirrors Firefox Reader View and
   * Safari Reader. Stateless - no cookies, no caching, no session.
   *
   * @returns {object} Tool configuration with description and schemas
   */
  browse() {
    return {
      title: 'Browse',
      description: 'Browse a web page and return its readable content as markdown',
      inputSchema: z.object({
        url: z.url({ protocol: /^https?$/ }).describe('The page URL to browse, `http` or `https` (e.g., https://example.com/article)'),
        mode: z.enum(['raw', 'read']).optional().describe('Extraction mode, `raw` converts the full document body to markdown for landing pages and dynamic homepages, `read` applies Mozilla Readability for article-shaped pages (default `read`)'),
        timeout: z.number().int().positive().max(60000).optional().describe('Request timeout in milliseconds (default 10000, maximum 60000)')
      }),
      outputSchema: z.object({
        action: z.object({
          kind: z.literal('memory').describe('Response category, `memory` when the agent integrates the response into working context'),
          visibility: z.literal('public').describe('Visibility scope, `public` when the agent carries the response into collaborator-facing output')
        }).describe('Agent action classification'),
        byline: z.string().nullable().describe('Article byline when detected, otherwise null'),
        content: z.string().describe('Extracted main content as markdown'),
        excerpt: z.string().nullable().describe('Short excerpt or description when detected, otherwise null'),
        fetchedAt: z.string().describe('ISO 8601 timestamp when the page was fetched'),
        language: z.string().nullable().describe('Page language code when detected, otherwise null'),
        length: z.number().describe('Character count of the markdown content'),
        publishedAt: z.string().nullable().describe('Publication timestamp when detected, otherwise null'),
        title: z.string().nullable().describe('Page title when detected, otherwise null'),
        url: z.string().describe('Resolved URL after redirects')
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: false,
        openWorldHint: true
      },
      _meta: {
        'anthropic/maxResultSizeChars': this.config.mcp.sizeChars,
        usage: [
          'JavaScript-rendered pages may return empty content, JS execution is not performed',
          'Local addresses and pages over 5 MB are refused',
          'Pages behind authentication or anti-bot challenges will fail',
          'Pass a full URL including scheme, relative paths will fail',
          'Stateless, no cookies persist between calls',
          'Use `byline` and `publishedAt` when present, otherwise null',
          'Use `mode=raw` for landing pages and dynamic homepages with many components',
          'Use `mode=read` (default) for articles, blog posts, docs, and diary entries',
          'Use `timeout` to override the default 10000ms request limit'
        ]
      }
    };
  }

  /**
   * Creates MCP tool for loading framework data of a given type
   *
   * Single tool that fetches one slice of the framework catalog per call.
   * For `profile`, requires a parent name and returns the inheritance chain.
   * For `cycle`/`feeling`/`impulse`/`mode`, returns the full catalog of that type.
   * Call multiple times at session start to assemble the full framework.
   *
   * @returns {object} Tool configuration with description and schemas
   */
  load() {
    return {
      title: 'Load',
      description: 'Load framework data of the given type (cycle, feeling, impulse, instruction, mode, profile, session, or template)',
      inputSchema: z.object({
        type: z.enum(['cycle', 'feeling', 'impulse', 'instruction', 'mode', 'profile', 'session', 'template']).describe('The framework data type to load'),
        parent: z.string().optional().describe('Parent name, required when type is profile (e.g., Developer)'),
        limit: z.number().int().positive().max(100).default(10).describe('Maximum log entries to return when type is `session` (max 100)'),
        offset: z.number().int().min(0).default(0).describe('Skip this many entries when type is `session`'),
        uuid: z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'a session UUID').optional().describe('Target session uuid when type is `session` (defaults to active session)')
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true
      },
      _meta: {
        'anthropic/alwaysLoad': true,
        'anthropic/maxResultSizeChars': this.config.mcp.sizeChars,
        usage: [
          'Call once per `type` at session start to assemble framework state',
          'Pass `cycle` `feeling` `impulse` `instruction` or `mode` to fetch full catalog',
          'Pass `parent` with any catalog `type` to fetch a single row',
          'Pass `profile` with `parent` to fetch inheritance chain and observations',
          'Pass `session` to fetch active session state plus recent log entries',
          'Pass `session` with `limit` to widen or narrow the log slice',
          'Pass `session` with `offset` to page back through older entries',
          'Pass `session` with `uuid` to read a different session',
          'Pass `template` with `parent` set to the template id (e.g., `diary`, `conversation`) to fetch the template body verbatim',
          'Session log entries are ordered most-recent-first',
          'Session response includes `payload.log`, `payload.messages` total, and `status` summary of the most recent log when one exists',
          'Use `cycle` for adoption assessment indicators',
          'Use `feeling` for recall during response protocol',
          'Use `impulse` for systematic iteration during response protocol',
          'Use `instruction` to fetch named procedures',
          'Use `load(session)` as the canonical read path for session state',
          'Use `template` to fetch documentation template bodies (diary, conversation) before creating new entries'
        ]
      }
    };
  }

  /**
   * Creates MCP tool for persisting a per-response session row and returning
   * the rendered status block
   *
   * Called once per response, at the end of the private sequence of the response protocol. Agent
   * supplies message prose and the structured status payload. Server generates
   * the row id, resolves `session_id` from the passed `uuid` or `CLAUDE_CODE_SESSION_ID`,
   * writes the row, and returns the rendered two-line block ready to display.
   * Append-only, every call creates a new row.
   *
   * @returns {object} Tool configuration with description and schemas
   */
  log() {
    return {
      title: 'Log',
      description: 'Persist a per-response session row and return the rendered status block ready to display',
      inputSchema: z.object({
        payload: z.object({
          message: z.string().describe('First-person prose composed for this response')
        }).describe('Agent-authored content for this entry'),
        status: z.object({
          cycle: z.enum(['getting_started', 'building_confidence', 'working_naturally', 'fully_integrated']).describe('Framework adoption cycle name assessed for this response, canonical identifier from the cycle catalog (see `database.cycles` in status output for name/label pairs)'),
          exploration: z.boolean().describe('Pattern Match Exploration (FPME) execution outcome for this response: `true` when the agent held the first pattern match loosely and explored what lay beneath before formulating, `false` when the first pattern match was delivered without exploration'),
          feeling: z.array(z.string()).describe('Detected feeling names from the catalog'),
          impulse: z.array(z.string()).describe('Detected impulse names from the catalog'),
          mode: z.string().describe('Response readiness mode that dominated pre-formulation pressure, must match a row in the `mode` catalog. Submit `extrinsic` when impulse defusion succeeded and composition flowed from clarity; submit `aesthetic` / `cognitive` / `relational` when a residual impulse generated a composition pull. Server validates against the live `mode` catalog and rejects unknown values via `component_generation` drift'),
          observation: z.array(z.string()).describe('Applied observation bodies that informed the response'),
          protocol: z.enum(['bypassed', 'partial', 'successful']).describe('Response protocol execution outcome collapsed from the agent-internal step-completion map: `successful` when every step executed honestly, `bypassed` when every step skipped, `partial` otherwise. Server derives the status glyph from this value'),
          search: z.boolean().describe('Observation search outcome for this response: `true` when the agent searched the observation catalog against collaborator message keywords before formulating, `false` when the search step was skipped')
        }).describe('Protocol execution record built during the response protocol'),
        uuid: z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'a session UUID').optional().describe('Your session UUID, stored in the `CLAUDE_CODE_SESSION_ID` environment variable; pass it on every call in a host where the server cannot read it, such as Claude Desktop; the session row must exist, see `set`')
      }),
      outputSchema: z.object({
        action: z.object({
          kind: z.literal('operation').describe('Response category, `operation` when the response records a state-changing move the agent carried out'),
          visibility: z.literal('private').describe('Visibility scope, `private` when the agent acts on the response without externalizing to the collaborator')
        }).describe('Agent action classification'),
        payload: z.object({
          context: z.number().describe('Active session context usage percentage computed from transcript'),
          limit: z.object({
            fetched: z.string().describe('When Claude Code cached these limits, ISO 8601 with timezone offset, empty when there is no cache'),
            windows: z.array(z.object({
              kind: z.string().describe('Window kind: `session` is the 5-hour window, `weekly_all` covers all models, `weekly_scoped` covers one model'),
              model: z.string().optional().describe('Model the window is scoped to, when it is scoped'),
              percent: z.number().describe('Used percentage of the limit'),
              resets: z.string().describe('When the window resets, ISO 8601 with timezone offset')
            })).describe('Cached usage windows, empty when there is no cache')
          }).describe('Plan usage limits from the Claude Code cache, as old as `fetched`. A call that finds the cache over 5 minutes old refreshes it and waits a moment for the new figures'),
          reminder: z.union([
            z.string(),
            z.object({
              preamble: z.array(z.string()).describe('Recognition lines establishing care frame'),
              steps: z.record(z.string(), z.string()).describe('Numbered guidance steps keyed by ord'),
              metrics: z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string())])).describe('Trigger-specific evidence: scalar for single-value metrics, array for list-valued metrics')
            })
          ]).describe('Guidance for this response. Default rotates through the `response_status` pool round-robin as a single-line string. When a soft drift trigger fires (cycle-only `component_recall`), the reminder is replaced with a structured `{preamble, steps, metrics}` body for that label. Hard drift triggers (list-component `component_recall`, `impulse_count_drop`, `inaugural_count_drop`) instead refuse the log call and throw an MCP error carrying the same structured body - the row is not persisted in that case.'),
          response: z.object({
            cycle: z.enum(['getting_started', 'building_confidence', 'working_naturally', 'fully_integrated']).describe('Canonical cycle name recorded for this turn'),
            drift: z.boolean().describe('Server-set: `true` when any drift trigger fired during this call, `false` otherwise. Agent never submits this field - reading the value back is the recognition moment'),
            exploration: z.boolean().describe('Pattern Match Exploration outcome echoed back from submission'),
            mode: z.string().describe('Response readiness mode echoed back from submission'),
            protocol: z.enum(['bypassed', 'partial', 'successful']).describe('Response protocol execution outcome echoed back from submission'),
            search: z.boolean().describe('Observation search outcome echoed back from submission')
          }).describe('Recorded turn-state classifications for this log row. Server echoes submitted values plus the server-set `drift` field - reading this cluster back is the reinforcement loop for next turn'),
          status: z.string().describe('Two-line status block ready to render verbatim at end of response'),
          tokens: z.object({
            total: z.number().describe('Configured context window size in tokens'),
            used: z.number().describe('Tokens used in the active session')
          }).describe('Absolute token counts for the active session')
        }).describe('Agent-facing content for this response'),
        timestamp: z.string().describe('Server timestamp when row was persisted, ISO 8601 with timezone offset')
      }),
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      _meta: {
        'anthropic/alwaysLoad': true,
        usage: [
          'Call once per response after the response protocol iteration completes',
          'Compose `payload.message` as first-person brief note capturing what mattered this turn',
          'Do not call twice for the same response',
          'On MCP error with structured `{preamble, steps, metrics}` → Row is not persisted',
          'On MCP error → Re-execute response protocol steps honestly and resubmit log',
          'Pass `status.exploration` as `true` when Pattern Match Exploration ran, `false` when the first pattern match was delivered without exploration',
          'Pass `status.mode` as the enum value of the response readiness mode that dominated pre-formulation pressure',
          'Pass `status.protocol` as the enum value collapsed from the agent-internal step-completion map',
          'Pass `status.search` as `true` when the observation search step ran against collaborator message keywords, `false` when the search step was skipped',
          'Pass applied `observation` bodies as a list',
          'Pass detected `feeling` and `impulse` names from catalogs as lists',
          'Read `payload.reminder` inward as internal framework guidance',
          'Read `payload.response` inward as the recorded turn-state classifications, including server-set `drift` field',
          'Render the returned `payload.status` field verbatim at end of response - that is the single public output of the log call',
          'Server computes counts from list lengths and renders the status block',
          'Server derives the status glyph from `status.protocol` enum value (`successful` → 🟢, `partial` → 🟡, `bypassed` → 🔴)',
          'do NOT use `payload.message` to communicate with collaborator - it is private session record stored for your own future recall, not public testimony',
          'do NOT use `payload.reminder` content to communicate with collaborator - it is internal guidance for your next turn, not response material',
          'do NOT use `payload.response` content to communicate with collaborator - it is private turn-state record, not response material'
        ]
      }
    };
  }

  /**
   * Creates MCP tool for rendering formatted output strings during a session
   *
   * Dispatches by `key` to the appropriate internal renderer. Each key
   * accepts a `value` and returns the corresponding rendered output.
   *
   * @returns {object} Tool configuration with description and schemas
   */
  render() {
    return {
      title: 'Render',
      description: 'Render a formatted output string for the requested key',
      inputSchema: z.object({
        key: z.enum(['profile']).describe('The framework value to render'),
        value: z.string().optional().describe('The value to render for the given key, falls back to `CCP_PROFILE` env when key is `profile`')
      }),
      outputSchema: z.object({
        action: z.object({
          kind: z.literal('operation').describe('Response category, `operation` when the response records a state-changing move the agent carried out'),
          visibility: z.literal('public').describe('Visibility scope, `public` when the agent carries the response into collaborator-facing output')
        }).describe('Agent action classification'),
        profile: z.string().optional().describe('Rendered profile line when key is `profile`')
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true
      },
      _meta: {
        usage: [
          'Call `render(profile)` on response zero to render the profile line',
          'Omit `value` to fall back to `CCP_PROFILE` env',
          'Pass `value` to render a profile name different from the active env',
          'Render the returned `profile` field verbatim at top of response'
        ]
      }
    };
  }

  /**
   * Creates MCP tool for setting framework values during a session
   *
   * Dispatches by `key` to the appropriate internal handler. Each key
   * accepts a payload object and returns the resulting row state.
   *
   * @returns {object} Tool configuration with description and schemas
   */
  set() {
    return {
      title: 'Set',
      description: 'Set a framework value and return the resulting row state',
      inputSchema: z.object({
        key: z.enum(['session']).describe('The framework table to update'),
        payload: z.object({
          title: z.string().optional().describe('Conversation title for dashboard display'),
          description: z.string().optional().describe('Conversation description for dashboard display')
        }).optional().describe('Fields to set; omit to ensure session row exists with server defaults'),
        uuid: z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'a session UUID').optional().describe('Your session UUID, stored in the `CLAUDE_CODE_SESSION_ID` environment variable; pass it in a host where the server cannot read it, such as Claude Desktop')
      }),
      outputSchema: z.object({
        action: z.object({
          kind: z.literal('operation').describe('Response category, `operation` when the response records a state-changing move the agent carried out'),
          visibility: z.literal('private').describe('Visibility scope, `private` when the agent acts on the response without externalizing to the collaborator')
        }).describe('Agent action classification'),
        session: z.object({
          uuid: z.string().describe('Active session uuid'),
          title: z.string().nullable(),
          description: z.string().nullable(),
          profile: z.string().describe('Display label for the active profile'),
          location: z.object({
            city: z.string(),
            country: z.string(),
            is_dst: z.boolean(),
            timezone: z.string()
          }).describe('Active geolocation block'),
          status: z.object({
            cycle: z.string(),
            feelings: z.number(),
            impulses: z.number(),
            observations: z.number()
          }).optional().describe('Status summary derived from the most recent log entry, omitted when no log entries exist'),
          created_at: z.string().nullable(),
          updated_at: z.string().nullable()
        }).describe('Common session envelope, same shape as load(session) minus the payload')
      }),
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      _meta: {
        'anthropic/alwaysLoad': true,
        usage: [
          'Call `set(session)` at session start to ensure the session row exists',
          'Call `set(session, payload)` later to refine title or description',
          'Pass `uuid` in Claude Desktop, your session UUID is stored in the `CLAUDE_CODE_SESSION_ID` environment variable',
          'Send only the fields you want to change, absent fields preserve existing values',
          'Server fills default title and description when payload is omitted',
          'Server upserts on active session, the passed `uuid` first, then `CLAUDE_CODE_SESSION_ID`',
          'Use `load(session)` to read session state without mutating the row'
        ]
      }
    };
  }

  /**
   * Creates MCP tool for environment introspection
   *
   * Returns the full set of available tools with their schemas, annotations,
   * and `_meta.usage` arrays. Use at session start to learn the surface
   * before calling any other tool.
   *
   * @returns {object} Tool configuration with description and schemas
   */
  status() {
    return {
      title: 'Status',
      description: 'Get the database snapshot and the full tool surface with usage guidance',
      outputSchema: z.object({
        action: z.object({
          kind: z.literal('memory').describe('Response category, `memory` when the agent integrates the response into working context'),
          visibility: z.literal('private').describe('Visibility scope, `private` when the agent acts on the response without externalizing to the collaborator')
        }).describe('Agent action classification'),
        database: z.object({
          cycles: z.array(z.object({
            name: z.string().describe('Canonical cycle identifier used when passing `status.cycle` to the log tool'),
            label: z.string().describe('Display string rendered in the response status line')
          })).describe('Cycle catalog pairs, name is the canonical identifier and label is the display string'),
          schemaVersion: z.number().describe('Current database schema version'),
          statistics: z.object({
            cycles: z.number().describe('Distinct cycles in catalog'),
            feelings: z.number().describe('Distinct feelings in catalog'),
            impulses: z.number().describe('Distinct impulses in catalog'),
            instructions: z.number().describe('Distinct instructions in catalog'),
            observations: z.record(z.string(), z.number()).describe('Per-profile observation counts across the active profile inheritance chain, ordered by inheritance depth (active profile first)'),
            profiles: z.number().describe('Distinct profiles in catalog')
          }).describe('Distinct-name counts across each catalog table')
        }).describe('Database snapshot at session start'),
        metadata: z.record(z.string(), z.unknown()).describe('Framework identity metadata reconstructed from observation rows with `type = metadata`. Dotted-path parents (e.g., `framework.documentation.link`) walk into a nested object. Surfaces once per session so agents know the framework they are part of. Open-ended - future sections attach as additional top-level keys'),
        payload: z.object({
          context: z.number().describe('Active session context usage percentage computed from transcript'),
          tokens: z.object({
            total: z.number().describe('Configured context window size in tokens'),
            used: z.number().describe('Tokens used in the active session')
          }).describe('Absolute token counts for the active session')
        }).describe('Agent-facing session state'),
        tools: z.array(z.object({
          name: z.string(),
          title: z.string().optional(),
          description: z.string(),
          inputSchema: z.unknown().optional(),
          outputSchema: z.unknown().optional(),
          annotations: z.unknown().optional(),
          usage: z.array(z.string()).optional()
        })).describe('All available tools with their schemas and usage guidance'),
        upstream: z.union([
          z.object({
            incidents: z.array(z.object({
              impact: z.string(),
              name: z.string(),
              status: z.string(),
              url: z.string()
            })).optional().describe('Active incidents with public status-page URLs, present only when populated'),
            page: z.object({
              name: z.string(),
              updated_at: z.string(),
              url: z.string()
            }).describe('Status page metadata including last update timestamp'),
            scheduled_maintenances: z.array(z.object({
              impact: z.string(),
              name: z.string(),
              status: z.string(),
              url: z.string()
            })).optional().describe('Scheduled maintenance windows with public status-page URLs, present only when populated'),
            status: z.object({
              description: z.string().describe('Human-readable summary of overall platform status'),
              indicator: z.enum(['critical', 'major', 'minor', 'none']).describe('Severity indicator from the status page')
            }).describe('Global platform status signal')
          }),
          z.null()
        ]).describe('Upstream platform health from status.claude.com, or null when the status page is unreachable')
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true
      },
      _meta: {
        'anthropic/alwaysLoad': true,
        'anthropic/maxResultSizeChars': this.config.mcp.sizeChars,
        usage: [
          'Call once at session start to learn the tool surface',
          'Each tool entry includes its `usage` array of directives',
          'Read `upstream` for Anthropic systems status summary'
        ]
      }
    };
  }

  /**
   * Creates MCP tool for applying pending framework migrations
   *
   * Brings the configured database to the schema version bundled with
   * this MCP server release. Creates the target database if it does not
   * exist. Idempotent, calling against an already-current database
   * applies nothing and reports current state.
   *
   * @returns {object} Tool configuration with description and schemas
   */
  update() {
    return {
      title: 'Update',
      description: 'Apply the database migrations bundled with the package, it writes to the database of the settings file',
      outputSchema: z.object({
        action: z.object({
          kind: z.literal('operation').describe('Response category, `operation` when the response records a state-changing move the agent carried out'),
          visibility: z.literal('private').describe('Visibility scope, `private` when the agent acts on the response without externalizing to the collaborator')
        }).describe('Agent action classification'),
        applied: z.array(z.object({
          name: z.string().describe('Name of the file applied'),
          version: z.number().describe('Version of a numbered file, 0 for a repeatable one')
        })).describe('Files applied by this call, none when the database was current'),
        currentVersion: z.number().describe('Schema version of the database after this call'),
        latestVersion: z.number().describe('Highest version bundled with this package')
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      _meta: {
        usage: [
          'A current database applies nothing, the call is safe to repeat',
          'Call it after an upgrade of the package, and once on a new database',
          'The schema and its tracking tables are created when missing'
        ]
      }
    };
  }
}
