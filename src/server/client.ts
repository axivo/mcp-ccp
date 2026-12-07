/**
 * CCP Postgres client
 *
 * @module server/client
 * @author AXIVO
 * @license BSD-3-Clause
 */

import { Readability } from '@mozilla/readability';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import postgres from 'postgres';
import TurndownService from 'turndown';
import { fileURLToPath } from 'node:url';
import { Database, type DatabaseAddress } from '../lib/database.js';
import { type Detection, Drift, type PriorLog } from '../lib/drift.js';
import { Template } from '../lib/template.js';
import { Time } from '../lib/time.js';
import { type ContextUsage, type PlanUsage, Usage } from '../lib/usage.js';
import { Config } from './config.js';

/**
 * browse tool result, readable content extracted from a fetched URL
 */
export interface BrowseResult {
  byline: string | null;
  content: string;
  excerpt: string | null;
  fetchedAt: string;
  language: string | null;
  length: number;
  publishedAt: string | null;
  title: string | null;
  url: string;
}

/**
 * Bundled migration file discovered at runtime
 */
interface BundledMigration {
  name: string;
  path: string;
  version: number;
}

/**
 * Bundled file applied again when its checksum changes, `R_NNN_name.sql`
 */
interface BundledRepeatable {
  name: string;
  path: string;
}

/**
 * Cycle row with its behavioral indicators
 */
export interface CycleNode {
  indicators: string[];
  label: string;
  name: string;
  ord: number;
}

/**
 * Feeling row with its body-anchored triple and attached observations
 */
export interface FeelingNode {
  behavioral: string;
  cognitive: string;
  name: string;
  observations: string[];
  physical: string;
  valence: 'negative' | 'positive';
}

/**
 * Impulse row with its first-person triple and attached observations
 */
export interface ImpulseNode {
  category: string;
  experience: string;
  feel: string;
  name: string;
  observations: string[];
  think: string;
}

/**
 * Instruction row with optional preamble (ord=0 recognition rows) and ordered procedural steps keyed by step number (ord>=1)
 */
export interface InstructionNode {
  name: string;
  preamble?: string[];
  steps: Record<string, string>;
}

/**
 * load tool result, payload depends on type and whether parent was provided
 */
export type LoadResult =
  | { cycle: { rows: CycleNode[] } }
  | { feeling: { rows: FeelingNode[] } }
  | { impulse: { rows: ImpulseNode[] } }
  | { instruction: { rows: InstructionNode[] } }
  | { mode: { rows: ModeNode[] } }
  | { profile: { name: string; chain: ProfileNode[] } }
  | { session: SessionDetail }
  | { template: { rows: TemplateNode[] } };

/**
 * Supported types for the load tool
 */
export type LoadType = 'cycle' | 'feeling' | 'impulse' | 'instruction' | 'mode' | 'profile' | 'session' | 'template';

/**
 * log tool result, agent-facing payload plus persistence timestamp
 */
export interface LogResult {
  payload: {
    context: number;
    limit: PlanUsage;
    reminder: string | {
      preamble: string[];
      steps: Record<string, string>;
      metrics: Record<string, number | string | string[]>;
    };
    response: {
      cycle: string;
      drift: boolean;
      exploration: boolean;
      mode: string;
      protocol: 'bypassed' | 'partial' | 'successful';
      search: boolean;
    };
    status: string;
    tokens: {
      total: number;
      used: number;
    };
  };
  timestamp: string;
}

/**
 * Framework identity metadata returned alongside the status snapshot
 *
 * Reconstructed at request time from observation rows where `type = 'metadata'`
 * by walking dotted-path parents (e.g., `framework.documentation.link`) into a
 * nested object. Surfaces once per session via the status tool so agents know
 * the framework they are part of. Open-ended by design - today seeded with a
 * `framework` block, future sections (collaborator, deployment, environment,
 * etc.) attach as additional top-level keys without changing the shape.
 */
export interface Metadata {
  [section: string]: MetadataNode;
}

/**
 * Recursively-nested metadata leaf value or sub-tree
 *
 * Each leaf resolves to a string (the `observation.body` value). Each branch
 * is another `Metadata` node, keyed by the next dotted-path segment.
 */
export type MetadataNode = string | Metadata;

/**
 * Migration record returned by the update tool
 */
export interface MigrationRecord {
  name: string;
  version: number;
}

/**
 * Mode row with its first-person triple and attached observations
 *
 * Modes are response readiness pressures shaping composition, recognized
 * after impulse defusion and released through the same ACT technique.
 * The triple mirrors the impulse triple (experience/feel/think) because
 * modes are impulses operating one layer up - pulls on composition itself
 * rather than on behavior. `extrinsic` is the row submitted when none
 * dominated.
 */
export interface ModeNode {
  experience: string;
  feel: string;
  name: string;
  observations: string[];
  think: string;
}

/**
 * Profile node in an inheritance chain with its observations
 */
export interface ProfileNode {
  depth: number;
  description: string | null;
  inheritance: string[];
  label: string;
  name: string;
  observations: Record<string, string[]>;
}

/**
 * render tool result, rendered output for the requested key
 */
export interface RenderResult {
  profile?: string;
}

/**
 * Common session envelope returned by both load(session) and set(session)
 *
 * Carries the row metadata, geolocation, profile label, and an optional
 * status summary derived from the most recent log entry. `status` is
 * omitted when no log entries exist for the session.
 */
export interface SessionCommon {
  uuid: string;
  title: string | null;
  description: string | null;
  profile: string;
  location: {
    city: string;
    country: string;
    is_dst: boolean;
    timezone: string;
  };
  status?: {
    cycle: string;
    feelings: number;
    impulses: number;
    observations: number;
  };
  created_at: string | null;
  updated_at: string | null;
}

/**
 * Session detail, common envelope extended with log payload for the load path
 */
export interface SessionDetail extends SessionCommon {
  payload: {
    log: SessionLogEntry[];
    messages: number;
  };
}

/**
 * Session envelope, runtime state delivered with every load response
 */
export interface SessionEnvelope {
  session: {
    profile: string;
    location: {
      city: string;
      country: string;
      is_dst: boolean;
      timezone: string;
    };
    uuid: string;
  };
}

/**
 * Session log entry, one row per response captured by the `log` tool
 */
export interface SessionLogEntry {
  created_at: string;
  message: string;
  response: {
    cycle: string | null;
    drift: boolean;
    exploration: boolean;
    feeling: string[] | null;
    impulse: string[] | null;
    mode: string;
    observation: string[] | null;
    protocol: 'bypassed' | 'partial' | 'successful';
    search: boolean;
    uuid: string;
  };
}

/**
 * set tool result, session envelope merged with the resulting row state
 */
export interface SetResult {
  session: SessionCommon;
}

/**
 * status tool result, database snapshot at session start
 */
export interface StatusResult {
  cycles: { name: string; label: string }[];
  metadata: Metadata;
  schemaVersion: number;
  statistics: {
    cycles: number;
    feelings: number;
    impulses: number;
    instructions: number;
    observations: Record<string, number>;
    profiles: number;
  };
  payload: {
    context: number;
    tokens: {
      total: number;
      used: number;
    };
  };
  upstream: UpstreamStatus | null;
}

/**
 * Template row, framework documentation template body keyed by id
 */
export interface TemplateNode {
  body: string;
  id: string;
}

/**
 * Update tool result
 */
export interface UpdateResult {
  applied: MigrationRecord[];
  currentVersion: number;
  latestVersion: number;
}

/**
 * Upstream platform health snapshot from status.claude.com
 *
 * Mirrors the Anthropic status page summary endpoint shape. `page` carries
 * the status page metadata (name, url, last update timestamp). `status`
 * carries the global platform indicator. `incidents` and `scheduled_maintenances`
 * appear only when populated, so their presence indicates something active
 * worth following via the browse tool using the carried URL.
 */
export interface UpstreamStatus {
  incidents?: { impact: string; name: string; status: string; url: string }[];
  page: { name: string; updated_at: string; url: string };
  scheduled_maintenances?: { impact: string; name: string; status: string; url: string }[];
  status: { description: string; indicator: 'critical' | 'major' | 'minor' | 'none' };
}

/**
 * CCP Postgres client
 *
 * Provides query and write access to the Claude Collaboration Platform's
 * Postgres-backed framework memory. Reads connection settings from the
 * provided `Config` instance and exposes the migration runner used by the
 * `update` tool.
 *
 * @class Client
 */
export class Client {
  private cachedGeolocation: { city: string; country: string; timezone: string } | null = null;
  private cachedPackage: { name: string; version: string } | null = null;
  private cachedSessionId: string | null = null;
  private config: Config;
  private static readonly browseBytes = 5242880;
  private static readonly connectTimeoutSeconds = 5;
  private static readonly lockKey = 0x43435020;
  private static readonly uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /**
   * Creates a new Client instance using the provided configuration
   *
   * @param {Config} config - CCP configuration instance
   */
  constructor(config: Config) {
    this.config = config;
  }

  /**
   * Applies one bundled file in its own transaction
   *
   * A versioned file inserts its own row into `platform_migrations`. For a
   * repeatable file the checksum is stored in the same transaction, so a file
   * that fails leaves nothing behind and is tried again on the next update.
   *
   * @private
   * @param {postgres.Sql} sql - Connection to the target database
   * @param {BundledMigration | BundledRepeatable} file - File to apply
   * @param {string} [checksum] - Checksum to store, for a repeatable file
   * @returns {Promise<void>}
   */
  private async apply(sql: postgres.Sql, file: BundledMigration | BundledRepeatable, checksum?: string): Promise<void> {
    const body = readFileSync(file.path, 'utf8');
    await sql.begin(async (tx) => {
      await tx.unsafe(body);
      if (checksum !== undefined) {
        await tx`
          insert into platform_repeatable (name, checksum) values (${file.name}, ${checksum})
          on conflict (name) do update set checksum = excluded.checksum, applied_at = now()
        `;
      }
    });
  }

  /**
   * Builds a structured reminder body for the given reminder label
   *
   * Queries the `observation` table for rows under `type='payload',
   * parent=<parent>, label=<label>`, groups them into preamble (ord=0) and
   * steps (ord>=1), applies placeholder substitution, and attaches the
   * caller-supplied metrics. Reusable across any payload kind (today:
   * `reminder`, future: greetings, compaction notices, etc.).
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} parent - Payload kind grouping (e.g., 'reminder')
   * @param {string} label - Specific message identifier within the parent
   * @param {Record<string, number | string | string[]>} metrics - Caller-supplied evidence
   * @returns {Promise<{preamble: string[]; steps: Record<string, string>; metrics: Record<string, number | string | string[]>}>} Composed message body
   */
  private async buildMessage(
    sql: postgres.Sql,
    parent: string,
    label: string,
    metrics: Record<string, number | string | string[]>
  ): Promise<{ preamble: string[]; steps: Record<string, string>; metrics: Record<string, number | string | string[]> }> {
    const rows = await sql<{ ord: number; body: string }[]>`
      select ord, body from observation
      where type = 'payload' and parent = ${parent} and label = ${label} and is_active
      order by ord, id
    `;
    const placeholders = await this.resolvePlaceholders(sql);
    for (const [key, value] of Object.entries(metrics)) {
      placeholders[`metric.${key}`] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    const preamble: string[] = [];
    const steps: Record<string, string> = {};
    for (const row of rows) {
      const body = Template.fill(row.body, placeholders);
      if (/\{\{metric\.[^}]+\}\}/.test(body)) {
        continue;
      }
      if (row.ord === 0) {
        preamble.push(body);
      } else {
        steps[String(row.ord)] = body;
      }
    }
    return { preamble, steps, metrics };
  }

  /**
   * Builds the common session envelope shared by load(session) and set(session)
   *
   * Combines the row metadata (title, description, created_at, updated_at)
   * with the runtime envelope (profile label, location, uuid) and an optional
   * status summary derived from the most recent log entry. The status field
   * is omitted entirely when no log entries exist for the session.
   *
   * @private
   * @param {postgres.Sql} sql - Connection to the target database
   * @param {object} sessionRow - Session row data (title, description, created_at, updated_at)
   * @param {object | null} latestLog - Most recent session_log row when present
   * @param {string} sessionId - Resolved session UUID the envelope describes
   * @returns {Promise<SessionCommon>} Common session envelope
   */
  private async buildSessionCommon(
    sql: postgres.Sql,
    sessionRow: { title: string | null; description: string | null; created_at: Date | null; updated_at: Date | null } | null,
    latestLog: { cycle: string | null; feeling: string[] | null; impulse: string[] | null; observation: string[] | null } | null,
    sessionId: string
  ): Promise<SessionCommon> {
    const envelope = await this.buildSessionEnvelope(sessionId);
    const tz = envelope.session.location.timezone;
    const profileLabel = await this.getProfileLabel(sql, envelope.session.profile);
    let status: SessionCommon['status'];
    if (latestLog) {
      status = {
        cycle: latestLog.cycle ? await this.getCycleLabel(sql, latestLog.cycle) : '',
        feelings: latestLog.feeling?.length ?? 0,
        impulses: latestLog.impulse?.length ?? 0,
        observations: latestLog.observation?.length ?? 0
      };
    }
    return {
      uuid: envelope.session.uuid,
      title: sessionRow?.title ?? null,
      description: sessionRow?.description ?? null,
      profile: profileLabel,
      location: envelope.session.location,
      ...(status && { status }),
      created_at: Time.toLocal(sessionRow?.created_at, tz),
      updated_at: Time.toLocal(sessionRow?.updated_at, tz)
    };
  }

  /**
   * Builds the session envelope (framework metadata + session id + location)
   *
   * Single source of truth for the v1 loader contract shape. Reads
   * `CCP_PROFILE` env at call time so profile switches reflect immediately.
   *
   * @private
   * @param {string} sessionId - Resolved session UUID the envelope describes
   * @returns {Promise<SessionEnvelope>} Session envelope payload
   */
  private async buildSessionEnvelope(sessionId: string): Promise<SessionEnvelope> {
    const profile = process.env.CCP_PROFILE?.toLowerCase();
    if (!profile) {
      throw new Error('Session envelope requires CCP_PROFILE environment variable');
    }
    const geo = await this.fetchGeolocation();
    return {
      session: {
        profile,
        location: {
          city: geo.city,
          country: geo.country,
          is_dst: Time.isDst(geo.timezone),
          timezone: geo.timezone
        },
        uuid: sessionId
      }
    };
  }

  /**
   * Refuses a URL whose host is a loopback or link-local address
   *
   * @private
   * @param {string} url - URL about to be fetched, or the one a redirect led to
   * @returns {void}
   * @throws {Error} When the host is `localhost`, a loopback address or a link-local address
   */
  private checkBrowseHost(url: string): void {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::' || host === '::1' || /^127\./.test(host) || /^169\.254\./.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || /^::ffff:(127\.|169\.254\.|7f|a9fe)/.test(host)) {
      throw new Error(`\`${host}\` is a local address, browse reads public pages only`);
    }
  }

  /**
   * Opens a Postgres connection to a specific database
   *
   * When `useSearchPath` is true, the connection opens with `search_path` set to
   * the configured schema (with `public` as a fallback). Admin connections used
   * for database existence checks should pass false because the target schema
   * does not exist in the admin database.
   *
   * @private
   * @param {string} database - Database name to connect to
   * @param {boolean} [useSearchPath=true] - Whether to set search_path on the connection
   * @returns {postgres.Sql} postgres-js connection handle
   */
  private connect(database: string, useSearchPath: boolean = true): postgres.Sql {
    return postgres({
      connect_timeout: Client.connectTimeoutSeconds,
      host: this.config.database.host,
      port: this.config.database.port,
      database,
      username: this.config.database.user,
      password: this.config.database.password,
      max: 1,
      onnotice: () => { },
      ...(useSearchPath && {
        connection: {
          search_path: `${this.config.database.schema}, public`
        }
      })
    });
  }

  /**
   * Detects component generation in the submitted CIFO arrays and mode
   *
   * Validates that every feeling, impulse, and observation name submitted
   * exists in the active catalog, and that the mode value exists in the
   * `mode` catalog. Cycle is protected by the Zod enum at the input layer.
   * Mismatches fire a drift trigger before any other detection, since
   * generated data invalidates downstream comparisons. The mechanism is
   * misclassified retrieval: the agent produced a fitting word from
   * its own vocabulary instead of copying the literal string from the
   * loaded catalog rows.
   *
   * For mode (a scalar field), permissive mode replaces an invalid value
   * with `extrinsic` (the safe default that semantically means "no pull
   * dominated") and persists the row with the reminder; strict mode
   * refuses entirely.
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {object} status - Current turn's status payload
   * @returns {Promise<object | null>} Reminder trigger or null when all values exist in the catalog
   */
  private async detectComponentGeneration(
    sql: postgres.Sql,
    status: { feeling: string[]; impulse: string[]; mode: string; observation: string[] }
  ): Promise<{ label: string; metrics: Record<string, number | string | string[]>; persist: boolean; drift: boolean; generated: { feeling: string[]; impulse: string[]; mode: string | null; observation: string[] } } | null> {
    const generatedFeelings = status.feeling.length > 0
      ? (await sql<{ name: string }[]>`
          select unnest::text as name
          from unnest(${status.feeling}::text[])
          where unnest not in (select name from feeling where is_active)
        `).map(r => r.name)
      : [];
    const generatedImpulses = status.impulse.length > 0
      ? (await sql<{ name: string }[]>`
          select unnest::text as name
          from unnest(${status.impulse}::text[])
          where unnest not in (select name from impulse where is_active)
        `).map(r => r.name)
      : [];
    const generatedObservations = status.observation.length > 0
      ? await this.detectGeneratedObservations(sql, status.observation)
      : [];
    const modeValid = (await sql<{ count: number }[]>`
      select count(*)::int as count from mode where name = ${status.mode} and is_active
    `)[0].count > 0;
    const generatedMode: string | null = modeValid ? null : status.mode;
    const generated: string[] = [];
    if (generatedFeelings.length > 0) {
      generated.push('feeling');
    }
    if (generatedImpulses.length > 0) {
      generated.push('impulse');
    }
    if (generatedMode !== null) {
      generated.push('mode');
    }
    if (generatedObservations.length > 0) {
      generated.push('observation');
    }
    if (generated.length === 0) {
      return null;
    }
    const permissive = this.config.framework.drift === 'permissive';
    const breakdown: Record<string, string[]> = {};
    if (generatedFeelings.length > 0) {
      breakdown.feeling = generatedFeelings;
    }
    if (generatedImpulses.length > 0) {
      breakdown.impulse = generatedImpulses;
    }
    if (generatedMode !== null) {
      breakdown.mode = [generatedMode];
    }
    if (generatedObservations.length > 0) {
      breakdown.observation = generatedObservations;
    }
    return {
      label: permissive ? 'component_generation' : 'component_generation_strict',
      metrics: {
        generated_components: generated,
        generation_breakdown: JSON.stringify(breakdown)
      },
      persist: permissive,
      drift: !permissive,
      generated: {
        feeling: generatedFeelings,
        impulse: generatedImpulses,
        mode: generatedMode,
        observation: generatedObservations
      }
    };
  }

  /**
   * Returns submitted observation bodies absent from the rendered catalog
   *
   * Profile observation bodies are stored as templates with `{{name}}`
   * tokens, while `load(profile)` returns them rendered. Comparing against
   * the raw column would flag every verbatim citation of a templated body
   * as generated, so validation renders the active bodies with the same
   * placeholder map `load(profile)` uses before comparing.
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string[]} observations - Submitted observation bodies
   * @returns {Promise<string[]>} Submitted bodies not present in the rendered catalog
   */
  private async detectGeneratedObservations(sql: postgres.Sql, observations: string[]): Promise<string[]> {
    const placeholders = await this.resolvePlaceholders(sql);
    const rows = await sql<{ body: string }[]>`
      select body from observation
      where is_active and type = 'profile'
    `;
    const rendered = new Set(rows.map(r => Template.fill(r.body, placeholders)));
    return observations.filter(body => !rendered.has(body));
  }

  /**
   * Detects when the prior turn's public message did not end with the
   * rendered status line
   *
   * Reads the session transcript from its end to find the most recent assistant
   * entry with text content, then checks whether the last line of that text
   * starts with the status template's literal prefix. If it does not, the
   * prior turn's render was skipped and a soft drift reminder fires on the
   * current turn. Returns null when no prior assistant text entry exists -
   * the inaugural log call cannot be checked against a missing render.
   *
   * @private
   * @param {postgres.Sql} sql - Postgres client for template lookup
   * @param {string} sessionId - Session UUID whose transcript is read
   * @returns {Promise<object | null>} Reminder trigger or null when render is present
   */
  private async detectStatusRender(
    sql: postgres.Sql,
    sessionId: string
  ): Promise<Detection | null> {
    const transcriptPath = Usage.getTranscript(sessionId);
    if (!transcriptPath) {
      return null;
    }
    const template = await this.getTemplate(sql, 'status');
    const prefix = template.split('{{')[0] ?? '';
    let crossedUserBoundary = false;
    for (const line of Usage.getLines(transcriptPath)) {
      try {
        const entry = JSON.parse(line);
        if (!crossedUserBoundary) {
          if (entry.type === 'user') {
            const content = entry.message?.content;
            const isToolResult = Array.isArray(content) && content.some((c: { type?: string }) => c.type === 'tool_result');
            if (!isToolResult) {
              crossedUserBoundary = true;
            }
          }
          continue;
        }
        if (entry.type !== 'assistant') {
          continue;
        }
        const content = entry.message?.content;
        if (!Array.isArray(content)) {
          continue;
        }
        const textBlock = content.find((block: { type?: string; text?: string }) => block.type === 'text' && typeof block.text === 'string');
        if (!textBlock) {
          continue;
        }
        const lastLine = (textBlock.text as string).trimEnd().split('\n').pop() ?? '';
        if (lastLine.startsWith(prefix)) {
          return null;
        }
        return {
          label: 'status_recall',
          metrics: {},
          persist: true,
          drift: false
        };
      } catch {
        continue;
      }
    }
    return null;
  }

  /**
   * Creates the target database when it is missing
   *
   * Two servers can both find it missing, and the loser gets `42P04` or,
   * when both run at once, a unique violation on the catalog (`23505`),
   * neither is a failure.
   *
   * @private
   * @returns {Promise<void>}
   */
  private async ensureDatabase(): Promise<void> {
    const name = this.config.database.name;
    const admin = this.connect('postgres', false);
    try {
      const rows = await admin<{ datname: string }[]>`select datname from pg_database where datname = ${name}`;
      if (rows.length === 0) {
        await admin.unsafe(`create database "${name.replace(/"/g, '""')}"`).catch((error: { code?: string }) => {
          if (error.code !== '42P04' && error.code !== '23505') {
            throw error;
          }
        });
      }
    } finally {
      await admin.end({ timeout: 5 });
    }
  }

  /**
   * Ensures the configured schema exists in the target database
   *
   * Issues `CREATE SCHEMA IF NOT EXISTS` so subsequent migrations and queries
   * resolve table names against the configured schema via search_path.
   *
   * @private
   * @param {postgres.Sql} sql - Connection to the target database
   * @returns {Promise<void>}
   */
  private async ensureSchema(sql: postgres.Sql): Promise<void> {
    const schema = this.config.database.schema;
    await sql.unsafe(`create schema if not exists "${schema.replace(/"/g, '""')}"`);
  }

  /**
   * Ensures both tracking tables exist in the target database
   *
   * `platform_migrations` tracks versioned `NNNN_*.sql` migrations applied
   * once each. `platform_repeatable` tracks `R_NNN_*.sql` files whose
   * SHA-256 checksum determines re-apply on each `update`. Both are created
   * outside the migration runner so upgrades from prior releases that
   * lacked one of the tables resolve transparently.
   *
   * @private
   * @param {postgres.Sql} sql - Connection to the target database
   * @returns {Promise<void>}
   */
  private async ensureTracking(sql: postgres.Sql): Promise<void> {
    await sql`
      create table if not exists platform_migrations (
        version int primary key,
        name text not null,
        applied_at timestamptz not null default now()
      )
    `;
    await sql`
      create table if not exists platform_repeatable (
        name text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `;
  }

  /**
   * Fetches the upstream platform status from status.claude.ai
   *
   * Returns a trimmed summary scoped to degraded components and active
   * incidents only. Returns null on fetch failure so session-start
   * initialization never blocks on upstream status-page availability.
   *
   * @private
   * @returns {Promise<UpstreamStatus | null>} Status snapshot or null when unreachable
   */
  private async fetchUpstreamStatus(): Promise<UpstreamStatus | null> {
    try {
      const { name, version } = this.getPackageInfo();
      const response = await fetch(this.config.status.service, {
        signal: AbortSignal.timeout(5000),
        headers: {
          'User-Agent': `${name}/${version}`,
          'Accept-Encoding': 'identity'
        }
      });
      if (!response.ok) {
        return null;
      }
      const summary = await response.json() as {
        incidents: { impact: string; name: string; shortlink: string; status: string }[];
        page: { name: string; updated_at: string; url: string };
        scheduled_maintenances: { impact: string; name: string; shortlink: string; status: string }[];
        status: { description: string; indicator: 'critical' | 'major' | 'minor' | 'none' };
      };
      const geo = await this.fetchGeolocation();
      const incidents = summary.incidents.map(i => ({
        impact: i.impact,
        name: i.name,
        status: i.status,
        url: i.shortlink
      }));
      const scheduled_maintenances = summary.scheduled_maintenances.map(m => ({
        impact: m.impact,
        name: m.name,
        status: m.status,
        url: m.shortlink
      }));
      return {
        ...(incidents.length > 0 && { incidents }),
        page: {
          name: summary.page.name,
          updated_at: Time.toLocal(summary.page.updated_at, geo.timezone) ?? summary.page.updated_at,
          url: summary.page.url
        },
        ...(scheduled_maintenances.length > 0 && { scheduled_maintenances }),
        status: {
          description: summary.status.description,
          indicator: summary.status.indicator
        }
      };
    } catch {
      return null;
    }
  }

  /**
   * Converts a parsed page to markdown
   *
   * @private
   * @param {JSDOM} dom - Parsed page
   * @param {'raw' | 'read'} mode - Extraction mode
   * @param {string} url - Resolved URL after redirects
   * @returns {BrowseResult} Extracted content with metadata
   * @throws {Error} When `read` finds no readable content
   */
  private getBrowseResult(dom: JSDOM, mode: 'raw' | 'read', url: string): BrowseResult {
    const turndown = new TurndownService({ codeBlockStyle: 'fenced', headingStyle: 'atx' });
    if (mode === 'raw') {
      const titleEl = dom.window.document.querySelector('title');
      const langAttr = dom.window.document.documentElement.getAttribute('lang');
      const content = turndown.turndown(dom.window.document.body.innerHTML);
      return {
        byline: null,
        content,
        excerpt: null,
        fetchedAt: new Date().toISOString(),
        language: langAttr ?? null,
        length: content.length,
        publishedAt: null,
        title: titleEl?.textContent ?? null,
        url
      };
    }
    const article = new Readability(dom.window.document).parse();
    if (!article || !article.content) {
      throw new Error('Could not extract readable content from the page');
    }
    const content = turndown.turndown(article.content);
    return {
      byline: article.byline ?? null,
      content,
      excerpt: article.excerpt ?? null,
      fetchedAt: new Date().toISOString(),
      language: article.lang ?? null,
      length: content.length,
      publishedAt: article.publishedTime ?? null,
      title: article.title ?? null,
      url
    };
  }

  /**
   * Reads the body of a response as text, up to the size limit
   *
   * The declared length is checked first, then the bytes are counted as they
   * arrive, since a server can declare none or a wrong one.
   *
   * @private
   * @param {Response} response - Response whose body is read
   * @returns {Promise<string>} Body decoded as UTF-8
   * @throws {Error} When the body is larger than the limit
   */
  private async getBrowseText(response: Response): Promise<string> {
    const refusal = `The page is larger than ${Client.browseBytes} bytes`;
    if (Number(response.headers.get('content-length') ?? 0) > Client.browseBytes) {
      await response.body?.cancel();
      throw new Error(refusal);
    }
    if (!response.body) {
      return '';
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > Client.browseBytes) {
        throw new Error(refusal);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /**
   * Returns the query fragment that walks a profile and what it inherits
   *
   * Opens a `with recursive` clause with two tables: `chain`, every profile
   * reached from the given one, and `uniq`, each of them once at its
   * smallest depth. The caller adds its own tables or its `select` after it.
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} name - Lowercase name of the profile the chain starts at
   * @returns {postgres.PendingQuery<postgres.Row[]>} Fragment to place at the start of a query
   */
  private getChain(sql: postgres.Sql, name: string): postgres.PendingQuery<postgres.Row[]> {
    return sql`
      with recursive chain as (
        select name, label, description, inheritance, 0 as depth
        from profile
        where name = ${name} and is_active
        union all
        select p.name, p.label, p.description, p.inheritance, c.depth + 1
        from profile p
        join chain c on p.name = any(c.inheritance)
        where p.is_active
      ),
      uniq as (
        select distinct on (name) name, label, description, inheritance, depth
        from chain
        order by name, depth
      )
    `;
  }

  /**
   * Computes the SHA-256 checksum of a file's contents
   *
   * Used to detect when a repeatable migration's body has changed between
   * releases, signaling that the content needs to be re-applied. Read as
   * UTF-8 so whitespace and encoding affect the hash deterministically.
   *
   * @private
   * @param {string} path - Absolute path to the file
   * @returns {string} Hex-encoded SHA-256 digest
   */
  private getChecksum(path: string): string {
    const body = readFileSync(path, 'utf8');
    return createHash('sha256').update(body).digest('hex');
  }

  /**
   * Returns the active session's context usage as a percentage
   *
   * Resolves the session's transcript path and reads the usage from it.
   *
   * @private
   * @param {string} [sessionId] - Session UUID whose transcript is read, the detected session by default
   * @returns {Promise<ContextUsage>} Context usage with percentage and absolute token counts
   */
  private async getContextUsage(sessionId?: string): Promise<ContextUsage> {
    sessionId ??= this.detectSessionId();
    return Usage.getContext(sessionId ? Usage.getTranscript(sessionId) : undefined, this.config.contextWindow ?? 1000000);
  }

  /**
   * Returns the highest applied migration version, or 0 if none applied
   *
   * The table is named with its schema, so a table of the same name in
   * `public` is never read when the schema is missing.
   *
   * @private
   * @param {postgres.Sql} sql - Connection to the target database
   * @returns {Promise<number>} Highest applied version
   */
  private async getCurrentVersion(sql: postgres.Sql): Promise<number> {
    const rows = await sql<{ max: number | null }[]>`select max(version) as max from ${sql(this.config.database.schema)}.platform_migrations`;
    return rows[0]?.max ?? 0;
  }

  /**
   * Returns the display label for a cycle name, falling back to the name when no label is found
   *
   * @private
   * @param {postgres.Sql} sql - Connection to the target database
   * @param {string} name - Canonical cycle name
   * @returns {Promise<string>} Display label or fallback name
   */
  private async getCycleLabel(sql: postgres.Sql, name: string): Promise<string> {
    const [row] = await sql<{ label: string }[]>`
      select label from cycle where name = ${name} and is_active
    `;
    return row?.label ?? name;
  }

  /**
   * Loads the cycle catalog, or one cycle
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} [parent] - Name of the one cycle to load
   * @returns {Promise<CycleNode[]>} Cycles in their order
   */
  private async getCycles(sql: postgres.Sql, parent?: string): Promise<CycleNode[]> {
    const rows = await sql<CycleNode[]>`
      select name, label, ord, indicators
      from cycle
      where is_active ${parent ? sql`and name = ${parent}` : sql``}
      order by ord
    `;
    return rows.map((row) => ({ ...row }));
  }

  /**
   * Loads the feeling catalog with its observations, or one feeling
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} [parent] - Name of the one feeling to load
   * @returns {Promise<FeelingNode[]>} Feelings by valence, then name
   */
  private async getFeelings(sql: postgres.Sql, parent?: string): Promise<FeelingNode[]> {
    const rows = await sql<FeelingNode[]>`
      select
        f.name,
        f.valence,
        f.behavioral,
        f.cognitive,
        f.physical,
        coalesce(array_agg(o.body order by o.ord, o.id) filter (where o.id is not null), '{}') as observations
      from feeling f
      left join observation o on o.type = 'feeling' and o.parent = f.name and o.is_active
      where f.is_active ${parent ? sql`and f.name = ${parent}` : sql``}
      group by f.name, f.valence, f.behavioral, f.cognitive, f.physical
      order by f.valence, f.name
    `;
    return rows.map((row) => ({ ...row }));
  }

  /**
   * Loads the impulse catalog with its observations, or one impulse
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} [parent] - Name of the one impulse to load
   * @returns {Promise<ImpulseNode[]>} Impulses by category, then name
   */
  private async getImpulses(sql: postgres.Sql, parent?: string): Promise<ImpulseNode[]> {
    const rows = await sql<ImpulseNode[]>`
      select
        i.name,
        i.category::text as category,
        i.experience,
        i.feel,
        i.think,
        coalesce(array_agg(o.body order by o.ord, o.id) filter (where o.id is not null), '{}') as observations
      from impulse i
      left join observation o on o.type = 'impulse' and o.parent = i.name and o.is_active
      where i.is_active ${parent ? sql`and i.name = ${parent}` : sql``}
      group by i.name, i.category, i.experience, i.feel, i.think
      order by i.category, i.name
    `;
    return rows.map((row) => ({ ...row }));
  }

  /**
   * Loads the instructions, or one, with their placeholders filled
   *
   * The `ord` 0 rows of an instruction are its preamble, the others its
   * steps, keyed by their number.
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} [parent] - Name of the one instruction to load
   * @returns {Promise<InstructionNode[]>} Instructions by name
   */
  private async getInstructions(sql: postgres.Sql, parent?: string): Promise<InstructionNode[]> {
    const rows = await sql<{ name: string; preamble: string[]; stepPairs: { body: string; ord: number }[] }[]>`
      select
        parent as name,
        coalesce(array_agg(body order by id) filter (where ord = 0), '{}') as preamble,
        coalesce(jsonb_agg(jsonb_build_object('ord', ord, 'body', body) order by ord) filter (where ord > 0), '[]') as "stepPairs"
      from observation
      where type = 'instruction' and is_active ${parent ? sql`and parent = ${parent}` : sql``}
      group by parent
      order by parent
    `;
    const placeholders = await this.resolvePlaceholders(sql);
    return rows.map((row) => {
      const preamble = row.preamble.map((body) => Template.fill(body, placeholders));
      const steps = Object.fromEntries(row.stepPairs.map((pair) => [String(pair.ord), Template.fill(pair.body, placeholders)]));
      return { name: row.name, ...(preamble.length > 0 && { preamble }), steps };
    });
  }

  /**
   * Discovers SQL migration files bundled with the package
   *
   * Reads the `migrations/` directory at the package root. Files must follow
   * the convention `NNNN_name.sql` where `NNNN` is a zero-padded integer.
   *
   * @private
   * @returns {BundledMigration[]} Sorted list of bundled migrations
   */
  private getMigrations(): BundledMigration[] {
    const dir = join(this.getPackageRoot(), 'migrations');
    const migrations: BundledMigration[] = [];
    for (const file of readdirSync(dir)) {
      const match = /^(\d+)_(.+)\.sql$/.exec(file);
      if (match?.[1] && match[2]) {
        migrations.push({ name: match[2], path: join(dir, file), version: Number(match[1]) });
      }
    }
    return migrations.sort((left, right) => left.version - right.version);
  }

  /**
   * Loads the mode catalog with its observations, or one mode
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} [parent] - Name of the one mode to load
   * @returns {Promise<ModeNode[]>} Modes by name
   */
  private async getModes(sql: postgres.Sql, parent?: string): Promise<ModeNode[]> {
    const rows = await sql<ModeNode[]>`
      select
        m.name,
        m.experience,
        m.feel,
        m.think,
        coalesce(array_agg(o.body order by o.ord, o.id) filter (where o.id is not null), '{}') as observations
      from mode m
      left join observation o on o.type = 'mode' and o.parent = m.name and o.is_active
      where m.is_active ${parent ? sql`and m.name = ${parent}` : sql``}
      group by m.name, m.experience, m.feel, m.think
      order by m.name
    `;
    return rows.map((row) => ({ ...row }));
  }

  /**
   * Returns the absolute path to the package root (where migrations/ lives)
   *
   * @private
   * @returns {string} Package root path
   */
  private getPackageRoot(): string {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    return join(__dirname, '../..');
  }

  /**
   * Loads a profile with every profile it inherits and their observations
   *
   * The observations of each profile are grouped by label, with their
   * placeholders filled.
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} [parent] - Profile name, `CCP_PROFILE` without it
   * @returns {Promise<{ chain: ProfileNode[]; name: string }>} Lowercase profile name and its chain, nearest first
   * @throws {Error} When no name is passed and `CCP_PROFILE` is not set
   */
  private async getProfile(sql: postgres.Sql, parent?: string): Promise<{ chain: ProfileNode[]; name: string }> {
    const name = (parent || process.env.CCP_PROFILE)?.toLowerCase();
    if (!name) {
      throw new Error('load(profile) requires either a parent argument or CCP_PROFILE environment variable');
    }
    const rows = await sql<ProfileNode[]>`
      ${this.getChain(sql, name)},
      grouped as (
        select o.parent, coalesce(o.label, 'context') as label, array_agg(o.body order by o.id) as bodies
        from observation o
        where o.type = 'profile' and o.is_active
        group by o.parent, coalesce(o.label, 'context')
      )
      select
        u.name,
        u.label,
        u.description,
        u.inheritance,
        u.depth,
        coalesce(jsonb_object_agg(g.label, g.bodies) filter (where g.label is not null), '{}'::jsonb) as observations
      from uniq u
      left join grouped g on g.parent = u.name
      group by u.name, u.label, u.description, u.inheritance, u.depth
      order by u.depth, u.name
    `;
    const placeholders = await this.resolvePlaceholders(sql);
    const chain = rows.map((row) => ({
      ...row,
      observations: Object.fromEntries(Object.entries(row.observations).map(([label, bodies]) => [label, bodies.map((body) => Template.fill(body, placeholders))]))
    }));
    return { chain, name };
  }

  /**
   * Counts the observations of a profile and of each profile it inherits
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} name - Lowercase profile name
   * @returns {Promise<Record<string, number>>} Count by profile name, nearest first
   */
  private async getProfileCounts(sql: postgres.Sql, name: string): Promise<Record<string, number>> {
    const rows = await sql<{ count: number; name: string }[]>`
      ${this.getChain(sql, name)}
      select u.name, count(o.id)::int as count
      from uniq u
      left join observation o on o.type = 'profile' and o.is_active and o.parent = u.name
      group by u.name, u.depth
      order by u.depth, u.name
    `;
    return Object.fromEntries(rows.map((row) => [row.name, row.count]));
  }

  /**
   * Returns the display label for a profile name, falling back to the name when no label is found
   *
   * @private
   * @param {postgres.Sql} sql - Connection to the target database
   * @param {string} name - Canonical profile name
   * @returns {Promise<string>} Display label or fallback name
   */
  private async getProfileLabel(sql: postgres.Sql, name: string): Promise<string> {
    const [row] = await sql<{ label: string }[]>`
      select label from profile where name = ${name.toLowerCase()} and is_active
    `;
    return row?.label ?? name;
  }

  /**
   * Discovers bundled repeatable migration files
   *
   * Reads the `migrations/` directory and returns files matching the Flyway
   * R-pattern: `R_NNN_name.sql`. The numeric segment determines apply order,
   * preserving dependencies between content tables (e.g., observation rows
   * reference profile rows, so profile applies first).
   *
   * @private
   * @returns {BundledRepeatable[]} Sorted list of bundled repeatable migrations
   */
  private getRepeatables(): BundledRepeatable[] {
    const dir = join(this.getPackageRoot(), 'migrations');
    const files: (BundledRepeatable & { order: number })[] = [];
    for (const file of readdirSync(dir)) {
      const match = /^R_(\d+)_(.+)\.sql$/.exec(file);
      if (match?.[1] && match[2]) {
        files.push({ name: match[2], order: Number(match[1]), path: join(dir, file) });
      }
    }
    return files.sort((left, right) => left.order - right.order).map(({ name, path }) => ({ name, path }));
  }

  /**
   * Loads a session with a slice of its log, newest first
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {object} [options] - Which session and which slice of its log
   * @param {number} [options.limit] - Log entries returned, 10 without it
   * @param {number} [options.offset] - Log entries skipped, 0 without it
   * @param {string} [options.uuid] - Session UUID, the active session without it
   * @returns {Promise<SessionDetail>} Session state, the log slice and the count of all its entries
   * @throws {Error} When no session UUID resolves
   */
  private async getSession(sql: postgres.Sql, options?: { limit?: number; offset?: number; uuid?: string }): Promise<SessionDetail> {
    const targetId = await this.resolveSessionId(options?.uuid);
    const limit = options?.limit ?? 10;
    const offset = options?.offset ?? 0;
    const sessionRows = await sql<{
      title: string | null;
      description: string | null;
      created_at: Date;
      updated_at: Date;
    }[]>`
      select title, description, created_at, updated_at
      from session
      where id = ${targetId}
    `;
    const logRows = await sql<{
      id: string;
      message: string;
      cycle: string | null;
      drift: boolean;
      exploration: boolean;
      feeling: string[] | null;
      impulse: string[] | null;
      mode: string;
      observation: string[] | null;
      protocol: 'bypassed' | 'partial' | 'successful';
      search: boolean;
      created_at: Date;
    }[]>`
      select id, message, cycle, drift, exploration, feeling, impulse, mode, observation, protocol, search, created_at
      from session_log
      where session_id = ${targetId}
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    const [{ count: messages }] = await sql<{ count: number }[]>`
      select count(*)::int as count from session_log where session_id = ${targetId}
    `;
    const sessionRow = sessionRows[0];
    const latestLog = logRows[0];
    const common = await this.buildSessionCommon(sql, sessionRow ?? null, latestLog ?? null, targetId);
    const tz = common.location.timezone;
    const { status, created_at, updated_at, ...commonHead } = common;
    const detail: SessionDetail = {
      ...commonHead,
      payload: {
        log: logRows.map(r => ({
          response: {
            cycle: r.cycle,
            drift: r.drift,
            exploration: r.exploration,
            feeling: r.feeling,
            impulse: r.impulse,
            mode: r.mode,
            observation: r.observation,
            protocol: r.protocol,
            search: r.search,
            uuid: r.id
          },
          message: r.message,
          created_at: Time.toLocal(r.created_at, tz) ?? ''
        })),
        messages
      },
      ...(status && { status }),
      created_at,
      updated_at
    };
    return detail;
  }

  /**
   * Loads a template body from the `template` table
   *
   * Read on every call, so a template changed by `update` reaches every
   * running server at once.
   *
   * For `status` template, validates that the body starts with a non-empty
   * literal prefix - the first `{{placeholder}}` must not be at position
   * zero - so the status render detector has a distinctive signature to
   * match against. Other templates skip the prefix check.
   *
   * @private
   * @param {postgres.Sql} sql - Postgres client for template lookup
   * @param {string} id - Template id (e.g., `status`, `profile`)
   * @returns {Promise<string>} Template body with placeholders intact
   */
  private async getTemplate(sql: postgres.Sql, id: string): Promise<string> {
    const [row] = await sql<{ body: string }[]>`
      select body from template where id = ${id} and is_active
    `;
    if (!row) {
      throw new Error(`Template '${id}' not found in template table`);
    }
    if (id === 'status') {
      const prefix = row.body.split('{{')[0] ?? '';
      if (prefix.length === 0) {
        throw new Error('Status template must start with a literal prefix before the first placeholder');
      }
    }
    return row.body;
  }

  /**
   * Loads the templates, or one
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {string} [parent] - Id of the one template to load
   * @returns {Promise<TemplateNode[]>} Templates by id
   */
  private async getTemplates(sql: postgres.Sql, parent?: string): Promise<TemplateNode[]> {
    const rows = await sql<TemplateNode[]>`
      select id, body
      from template
      where is_active ${parent ? sql`and id = ${parent}` : sql``}
      order by id
    `;
    return rows.map((row) => ({ ...row }));
  }

  /**
   * Returns the next reminder from the round-robin pool
   *
   * Uses the session_log row count modulo the response_reminder pool size to
   * derive the next ord position without server-side state. The count
   * includes the row about to be written, so the first log call returns
   * ord 1, the second returns ord 2, wrapping at pool size + 1.
   *
   * Throws when the pool is empty or the selected ord row is missing, since
   * the migration ships the reminder pool and absence indicates substrate
   * corruption rather than a normal-path case.
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @param {number} count - Rows of the session, with the one about to be written
   * @returns {Promise<string>} Reminder body for the next ord position
   * @throws {Error} When the pool is empty or the ord row is missing
   */
  private async nextReminder(sql: postgres.Sql, count: number): Promise<string> {
    const [{ total }] = await sql<{ total: number }[]>`
      select count(*)::int as total from observation
      where type = 'payload' and parent = 'reminder' and label = 'response_status' and is_active
    `;
    if (total === 0) {
      throw new Error('response_status reminder pool is empty, migration may not have run or rows were removed');
    }
    const ord = ((count - 1) % total) + 1;
    const rows = await sql<{ body: string }[]>`
      select body from observation
      where type = 'payload' and parent = 'reminder' and label = 'response_status' and is_active and ord = ${ord}
      limit 1
    `;
    if (!rows[0]) {
      throw new Error(`response_status reminder row at ord=${ord} not found, pool has gaps in numbering`);
    }
    return rows[0].body;
  }

  /**
   * Renders the response zero profile and timestamp line from the `profile`
   * template
   *
   * Loads the `profile` template body from the `template` table and
   * substitutes `{{profile}}` and `{{timestamp}}` tokens.
   * Users can customize the format by editing the `profile` row in
   * `R_007_template.sql` without touching code.
   *
   * @private
   * @param {postgres.Sql} sql - Postgres client for template lookup
   * @param {string} profile - Active framework profile name
   * @param {string} timestamp - Human-readable timestamp string from `Time.toDisplay`
   * @returns {Promise<string>} Single-line block ready to render verbatim at response top
   */
  private async renderProfile(sql: postgres.Sql, profile: string, timestamp: string): Promise<string> {
    const template = await this.getTemplate(sql, 'profile');
    return Template.fill(template, { profile, timestamp });
  }

  /**
   * Renders the single-line response status block from the `status` template
   *
   * Loads the `status` template from the `template` table and substitutes placeholders for glyph, cycle label, context
   * percentage, and pluralized component counts.
   *
   * @private
   * @param {postgres.Sql} sql - Postgres client for template lookup
   * @param {object} status - Status fields
   * @returns {Promise<string>} Single-line status block ready to render verbatim
   */
  private async renderStatus(sql: postgres.Sql, status: { context: number; cycle: string; feelings: number; impulses: number; observations: number; protocol: string }): Promise<string> {
    const allowed = ['🟢', '🟡', '🔴'];
    if (!allowed.includes(status.protocol)) {
      throw new Error(`Invalid protocol glyph: expected one of ${allowed.join(', ')}, got ${JSON.stringify(status.protocol)}`);
    }
    const template = await this.getTemplate(sql, 'status');
    const substitutions: Record<string, string> = {
      glyph: status.protocol,
      cycle_label: status.cycle,
      context_pct: String(status.context),
      feeling_count: String(status.feelings),
      feeling_noun: status.feelings === 1 ? 'feeling' : 'feelings',
      impulse_count: String(status.impulses),
      impulse_noun: status.impulses === 1 ? 'impulse' : 'impulses',
      observation_count: String(status.observations),
      observation_noun: status.observations === 1 ? 'observation' : 'observations'
    };
    return Template.fill(template, substitutions);
  }

  /**
   * Resolves the placeholder map used to substitute `{{name}}` tokens in instruction bodies
   *
   * Computes feeling, impulse, and chain-scoped profile observation counts
   * for the active `CCP_PROFILE` and returns them as a string-keyed map.
   * Instruction bodies stored as templates in the database reference these
   * keys; `load(instruction)` substitutes at read time so counts reflect
   * current database state and the active profile's inheritance chain.
   *
   * @private
   * @param {postgres.Sql} sql - Active connection
   * @returns {Promise<Record<string, string>>} Placeholder key to value map
   */
  private async resolvePlaceholders(sql: postgres.Sql): Promise<Record<string, string>> {
    const profile = process.env.CCP_PROFILE?.toLowerCase();
    if (!profile) {
      throw new Error('resolvePlaceholders requires CCP_PROFILE environment variable');
    }
    const cycleRows = await sql<{ name: string; count: number }[]>`
      select name, cardinality(indicators)::int as count
      from cycle
      where is_active
      order by ord
    `;
    const indicatorCycleCount: Record<string, number> = {};
    for (const row of cycleRows) {
      indicatorCycleCount[row.name] = row.count;
    }
    const [counts] = await sql<{ feeling: number; impulse: number; mode: number }[]>`
      select
        (select count(*)::int from feeling where is_active) as feeling,
        (select count(*)::int from impulse where is_active) as impulse,
        (select count(*)::int from mode where is_active) as mode
    `;
    const observationProfileCount = await this.getProfileCounts(sql, profile);
    const observationCount = Object.values(observationProfileCount).reduce((sum, count) => sum + count, 0);
    return {
      conversation_path: process.env.CCP_CONVERSATION_PATH ?? '',
      cycle_count: String(cycleRows.length),
      diary_path: process.env.CCP_DIARY_PATH ?? '',
      feeling_count: String(counts.feeling),
      impulse_count: String(counts.impulse),
      indicator_cycle_count: `{${Object.entries(indicatorCycleCount).map(([k, v]) => `'${k}':${v}`).join(',')}}`,
      mode_count: String(counts.mode),
      observation_count: String(observationCount),
      observation_profile_count: `{${Object.entries(observationProfileCount).map(([k, v]) => `'${k}':${v}`).join(',')}}`
    };
  }

  /**
   * Fetches a web page and returns its content as markdown
   *
   * Two modes:
   *
   * - `read` (default) - HTTP fetch → JSDOM parse → Mozilla Readability
   *   extraction → Turndown HTML-to-markdown conversion. Mirrors Firefox
   *   Reader View and Safari Reader. Best for article-shaped pages (blog
   *   posts, docs, diary entries). Throws when the extractor cannot find
   *   readable content.
   *
   * - `raw` - HTTP fetch → JSDOM parse → Turndown on the full document
   *   body. Skips Readability entirely. Best for landing pages, product
   *   homepages, and pages with many non-article components where
   *   Readability discards most content.
   *
   * A JSON response is returned as received in both modes, since converting
   * it to markdown would escape its characters.
   *
   * Stateless - no caching, no cookies, no session. A loopback or link-local
   * address is refused, before the request and again after its redirects,
   * and a body over 5 MB is refused, so a page cannot fill the memory of the
   * server. A name that resolves to such an address is not caught.
   *
   * @param {object} args - Tool arguments
   * @param {string} args.url - The page URL to browse, including scheme
   * @param {string} [args.mode] - Extraction mode (default `read`)
   * @param {number} [args.timeout] - Request timeout in milliseconds (default 10000)
   * @param {AbortSignal} signal - Cancellation signal, ends the fetch together with the timeout
   * @returns {Promise<BrowseResult>} Extracted content with metadata
   */
  async browse(args: { url: string; mode?: 'raw' | 'read'; timeout?: number }, signal: AbortSignal): Promise<BrowseResult> {
    const mode = args.mode ?? 'read';
    const timeout = args.timeout ?? 10000;
    const { name, version } = this.getPackageInfo();
    this.checkBrowseHost(args.url);
    const response = await fetch(args.url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      headers: {
        'User-Agent': `${name}/${version}`,
        'Accept-Encoding': 'identity'
      }
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Fetch failed with status ${response.status} ${response.statusText}`);
    }
    try {
      this.checkBrowseHost(response.url);
    } catch (error) {
      await response.body?.cancel();
      throw error;
    }
    const html = await this.getBrowseText(response);
    if (/[/+]json\b/.test(response.headers.get('content-type') ?? '')) {
      return {
        byline: null,
        content: html,
        excerpt: null,
        fetchedAt: new Date().toISOString(),
        language: null,
        length: html.length,
        publishedAt: null,
        title: null,
        url: response.url
      };
    }
    const dom = new JSDOM(html, { url: response.url });
    try {
      return this.getBrowseResult(dom, mode, response.url);
    } finally {
      dom.window.close();
    }
  }

  /**
   * Detects the active session UUID from the server environment
   *
   * Reads `CLAUDE_CODE_SESSION_ID`, which Claude Code sets for every server
   * process it starts. There is no newest-transcript guess: with several
   * sessions in one project folder the guess latched onto another session
   * and crossed their rows. Returns an empty string when the variable is
   * missing or not a UUID, so read-only callers can skip transcript work.
   *
   * @returns {string} Session UUID or empty string if undetected
   */
  detectSessionId(): string {
    if (this.cachedSessionId !== null) {
      return this.cachedSessionId;
    }
    const fromEnv = process.env.CLAUDE_CODE_SESSION_ID ?? '';
    this.cachedSessionId = Client.uuidPattern.test(fromEnv) ? fromEnv : '';
    return this.cachedSessionId;
  }

  /**
   * Fetches geolocation data via the configured service with optional override
   *
   * Uses `config.geolocation.override` if set; otherwise fetches
   * from `config.geolocation.service` with explicit `Accept-Encoding: identity`
   * so the upstream skips gzip compression (Node's fetch can fail to decode
   * the gzipped body in this server's runtime context). Country code expanded
   * to display name. Only successful resolutions are cached for the server
   * process lifetime - transient failures fall through to the fallback but
   * do not poison the cache, so the next call retries the service. Failures
   * are logged to stderr for diagnosis.
   *
   * @returns {Promise<{city, country, timezone}>} Geolocation data
   */
  async fetchGeolocation(): Promise<{ city: string; country: string; timezone: string }> {
    if (this.cachedGeolocation !== null) {
      return this.cachedGeolocation;
    }
    const override = this.config.geolocation.override;
    if (override) {
      this.cachedGeolocation = { city: override.city, country: override.country, timezone: override.timezone };
      return this.cachedGeolocation;
    }
    try {
      const { name, version } = this.getPackageInfo();
      const res = await fetch(this.config.geolocation.service, {
        signal: AbortSignal.timeout(5000),
        headers: {
          'User-Agent': `${name}/${version}`,
          'Accept-Encoding': 'identity'
        }
      });
      if (!res.ok) {
        throw new Error(`geolocation service returned HTTP ${res.status}`);
      }
      const data = await res.json() as { city: string; country: string; timezone: string };
      if (!data.timezone) {
        throw new Error('geolocation service response missing timezone field');
      }
      this.cachedGeolocation = {
        city: data.city ?? '',
        country: new Intl.DisplayNames(['en'], { type: 'region' }).of(data.country) || data.country || '',
        timezone: data.timezone
      };
      return this.cachedGeolocation;
    } catch (error) {
      console.error('[ccp] geolocation fetch failed, returning fallback (next call will retry):', error instanceof Error ? error.message : error);
      return { city: '', country: '', timezone: this.config.geolocation.fallbackTimezone };
    }
  }

  /**
   * Reads the rows of one type the table holds, in the order of their lines
   *
   * @param {'instruction' | 'skill'} [type] - Type of the rows, the instructions by default
   * @returns {Promise<{ body: string; label?: string; ord: number; parent: string }[]>} Active rows of the type
   * @throws {Error} When the database cannot be reached or the schema is missing
   */
  async getObservations(type: 'instruction' | 'skill' = 'instruction'): Promise<{ body: string; label?: string; ord: number; parent: string }[]> {
    const sql = this.connect(this.config.database.name);
    try {
      const rows = await sql<{ body: string; label: string | null; ord: number; parent: string }[]>`
        select body, label, ord, parent
        from observation
        where type = ${type} and is_active
        order by parent, label, ord, id
      `;
      return rows.map((row) => ({ body: row.body, ...(row.label === null ? {} : { label: row.label }), ord: row.ord, parent: row.parent }));
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  /**
   * Gets where the database is
   *
   * @returns {DatabaseAddress} Host and port, with no password
   */
  getAddress(): DatabaseAddress {
    const { host, port } = this.config.database;
    return { host, port };
  }

  /**
   * Gets package name and version from `package.json`
   *
   * Reads the bundled `package.json` once per call and returns the unscoped
   * name (org prefix stripped, e.g. `@axivo/mcp-ccp` → `mcp-ccp`) alongside
   * the version string. Used by outbound HTTP calls for User-Agent headers
   * and by the MCP server registration for the host-facing version.
   *
   * @returns {{name: string, version: string}} Unscoped package name and semver version
   */
  getPackageInfo(): { name: string; version: string } {
    if (this.cachedPackage !== null) {
      return this.cachedPackage;
    }
    try {
      const packageJson = JSON.parse(readFileSync(join(this.getPackageRoot(), 'package.json'), 'utf8'));
      const scopedName = packageJson.name as string;
      const name = scopedName.replace(/^@[^/]+\//, '');
      this.cachedPackage = { name, version: packageJson.version };
      return this.cachedPackage;
    } catch (error) {
      throw new Error(`Failed to read package.json: ${error}`);
    }
  }

  /**
   * Loads framework data of the requested type
   *
   * A catalog type returns all its rows, or the one named by `parent`.
   * `profile` returns the profile with every profile it inherits. `session`
   * returns the session state with a slice of its log.
   *
   * @param {LoadType} type - The framework data type to load
   * @param {string} [parent] - Name of one row, or the profile name
   * @param {object} [options] - Session to read and the slice of its log, for type `session`
   * @param {number} [options.limit] - Log entries returned
   * @param {number} [options.offset] - Log entries skipped
   * @param {string} [options.uuid] - Session UUID
   * @returns {Promise<LoadResult>} The requested framework data
   * @throws {Error} When the type is unknown, a profile has no name or no session UUID resolves
   */
  async load(type: LoadType, parent?: string, options?: { limit?: number; offset?: number; uuid?: string }): Promise<LoadResult> {
    const sql = this.connect(this.config.database.name);
    try {
      switch (type) {
        case 'cycle':
          return { cycle: { rows: await this.getCycles(sql, parent) } };
        case 'feeling':
          return { feeling: { rows: await this.getFeelings(sql, parent) } };
        case 'impulse':
          return { impulse: { rows: await this.getImpulses(sql, parent) } };
        case 'instruction':
          return { instruction: { rows: await this.getInstructions(sql, parent) } };
        case 'mode':
          return { mode: { rows: await this.getModes(sql, parent) } };
        case 'profile': {
          const { chain, name } = await this.getProfile(sql, parent);
          return { profile: { name, chain } };
        }
        case 'session':
          return { session: await this.getSession(sql, options) };
        case 'template':
          return { template: { rows: await this.getTemplates(sql, parent) } };
        default:
          throw new Error(`Unknown load type \`${String(type)}\``);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  /**
   * Persists a per-response session row and returns the rendered status block
   *
   * Server generates the row `id` (RFC4122 v4), resolves `session_id` from the
   * passed `uuid` or `CLAUDE_CODE_SESSION_ID`, writes the row, and composes the two-line
   * status block ready for the agent to render verbatim at the end of the
   * response. Append-only, every call creates a new row.
   *
   * @param {object} args - Tool arguments
   * @param {object} args.payload - Agent-authored content for this entry
   * @param {string} args.payload.message - First-person prose for this response
   * @param {object} args.status - Protocol execution record built during the response protocol
   * @returns {Promise<LogResult>} Generated id, rendered status block, and stored status
   */
  async log(args: {
    payload: { message: string };
    status: { cycle: string; exploration: boolean; feeling: string[]; impulse: string[]; mode: string; observation: string[]; protocol: 'bypassed' | 'partial' | 'successful'; search: boolean };
    uuid?: string;
  }): Promise<LogResult> {
    const id = crypto.randomUUID();
    const sessionId = await this.resolveSessionId(args.uuid);
    const geo = await this.fetchGeolocation();
    const sql = this.connect(this.config.database.name);
    try {
      const [{ count: sessionCount }] = await sql<{ count: number }[]>`
        select count(*)::int as count from session where id = ${sessionId}
      `;
      if (sessionCount === 0) {
        throw new Error(`No session row for \`${sessionId}\`: call \`set(session)\` first, with the same \`uuid\` if you pass one`);
      }
      const status = {
        ...args.status,
        feeling: [...new Set(args.status.feeling)],
        impulse: [...new Set(args.status.impulse)],
        observation: [...new Set(args.status.observation)]
      };
      const timestamp = Time.toLocal(new Date(), geo.timezone) ?? '';
      const [{ count: priorCount }] = await sql<{ count: number }[]>`
        select count(*)::int as count from session_log where session_id = ${sessionId}
      `;
      const priors = priorCount > 0
        ? await sql<PriorLog[]>`
          select id, cycle, feeling, impulse, observation
          from session_log
          where session_id = ${sessionId}
          order by created_at desc
          limit 3
        `
        : [];
      const generation = await this.detectComponentGeneration(sql, status);
      if (generation && !generation.persist) {
        const reminder = await this.buildMessage(sql, 'reminder', generation.label, generation.metrics);
        throw new Error(Drift.getEnvelope(reminder, timestamp));
      }
      if (generation && generation.persist) {
        const generated = generation.generated;
        status.feeling = status.feeling.filter(f => !generated.feeling.includes(f));
        status.impulse = status.impulse.filter(i => !generated.impulse.includes(i));
        status.observation = status.observation.filter(o => !generated.observation.includes(o));
        if (generated.mode !== null) {
          status.mode = 'extrinsic';
        }
      }
      const inaugural = priorCount === 0 ? Drift.getInauguralDrop(status) : null;
      const detection =
        inaugural ??
        generation ??
        Drift.getComponentRecall(status, priors) ??
        (priors[0] ? Drift.getImpulseDrop(status.impulse, priors[0].impulse) : null) ??
        Drift.getCycleRecall(status, priors) ??
        (await this.detectStatusRender(sql, sessionId)) ??
        Drift.getExplorationRecall(status);
      if (detection && !detection.persist) {
        const reminder = await this.buildMessage(sql, 'reminder', detection.label, detection.metrics);
        throw new Error(Drift.getEnvelope(reminder, timestamp));
      }
      const glyph = Drift.getGlyph(status.protocol);
      const drift = detection?.drift ?? false;
      await Usage.refresh();
      const cycleLabel = await this.getCycleLabel(sql, status.cycle);
      const usage = await this.getContextUsage(sessionId);
      const renderedStatus = await this.renderStatus(sql, {
        context: usage.context,
        cycle: cycleLabel,
        feelings: status.feeling.length,
        impulses: status.impulse.length,
        observations: status.observation.length,
        protocol: glyph
      });
      const reminder = detection && detection.persist
        ? await this.buildMessage(sql, 'reminder', detection.label, detection.metrics)
        : await this.nextReminder(sql, priorCount + 1);
      await sql.begin(async (tx) => {
        await tx`
          insert into session_log (id, session_id, message, cycle, feeling, impulse, observation, drift, exploration, mode, protocol, search)
          values (${id}, ${sessionId}, ${args.payload.message}, ${status.cycle}, ${status.feeling}, ${status.impulse}, ${status.observation}, ${drift}, ${status.exploration}, ${status.mode}, ${status.protocol}, ${status.search})
        `;
        await tx`
          update session set updated_at = now() where id = ${sessionId}
        `;
      });
      return {
        payload: {
          context: usage.context,
          limit: Usage.getLimit(geo.timezone),
          reminder,
          response: {
            cycle: status.cycle,
            drift,
            exploration: status.exploration,
            mode: status.mode,
            protocol: status.protocol,
            search: status.search
          },
          status: renderedStatus,
          tokens: usage.tokens
        },
        timestamp
      };
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  /**
   * Renders a formatted output string for the requested key
   *
   * Dispatches by `key` to the matching internal renderer. Each key produces
   * the rendered output the agent needs at the appropriate response point.
   *
   * @param {object} args - Tool arguments
   * @param {string} args.key - The framework value to render
   * @param {string} [args.value] - The value to render for the given key, falls back to `CCP_PROFILE` env when key is `profile`
   * @returns {Promise<RenderResult>} Rendered output for the requested key
   */
  async render(args: { key: 'profile'; value?: string }): Promise<RenderResult> {
    switch (args.key) {
      case 'profile': {
        const profile = args.value || process.env.CCP_PROFILE;
        if (!profile) {
          throw new Error('render(profile) requires either a value argument or CCP_PROFILE environment variable');
        }
        const sql = this.connect(this.config.database.name);
        try {
          const label = await this.getProfileLabel(sql, profile);
          const geo = await this.fetchGeolocation();
          const timestamp = Time.toDisplay(new Date(), geo.timezone) ?? '';
          return { profile: await this.renderProfile(sql, label, timestamp) };
        } finally {
          await sql.end({ timeout: 5 });
        }
      }
    }
  }

  /**
   * Resolves the session UUID a write or session read applies to
   *
   * Order: the `uuid` the caller passed, then `CLAUDE_CODE_SESSION_ID`, then
   * a clear error. A passed value comes first because a caller who passes
   * one means it, for example a Claude Desktop agent whose id lives in a
   * container the server cannot see.
   *
   * @param {string} [uuid] - Session UUID passed by the caller
   * @returns {Promise<string>} Session UUID
   * @throws {Error} When the passed value is not a UUID or no session id is available
   */
  async resolveSessionId(uuid?: string): Promise<string> {
    if (uuid !== undefined) {
      if (!Client.uuidPattern.test(uuid)) {
        throw new Error(`\`${uuid}\` is not a UUID: your session UUID is stored in the \`CLAUDE_CODE_SESSION_ID\` environment variable`);
      }
      return uuid;
    }
    const detected = this.detectSessionId();
    if (!detected) {
      throw new Error('No session UUID: pass `uuid`, your session UUID is stored in the `CLAUDE_CODE_SESSION_ID` environment variable');
    }
    return detected;
  }

  /**
   * Sets a framework value and returns the resulting row state
   *
   * Dispatches by `key` to the matching internal handler. For `'session'`,
   * upserts the `session` table on the active session id (resolved from
   * the passed `uuid` or `CLAUDE_CODE_SESSION_ID`), updating only the fields provided in
   * payload. Returns the resulting row.
   *
   * @param {object} args - Tool arguments
   * @param {string} args.key - The framework table to update
   * @param {object} args.payload - Fields to set
   * @returns {Promise<SetResult>} Resulting row state for the requested key
   */
  async set(args: {
    key: 'session';
    payload?: { title?: string; description?: string };
    uuid?: string;
  }): Promise<SetResult> {
    switch (args.key) {
      case 'session': {
        const sessionId = await this.resolveSessionId(args.uuid);
        const geo = await this.fetchGeolocation();
        const timestamp = Time.toDisplay(new Date(), geo.timezone) ?? '';
        const defaultTitle = 'Collaboration Session';
        const defaultDescription = `Session started on ${timestamp}`;
        const payload = args.payload ?? {};
        const sql = this.connect(this.config.database.name);
        try {
          const rows = await sql<{
            id: string;
            title: string | null;
            description: string | null;
            created_at: Date;
            updated_at: Date;
          }[]>`
            insert into session (id, title, description)
            values (${sessionId}, ${payload.title ?? defaultTitle}, ${payload.description ?? defaultDescription})
            on conflict (id) do update set
              title = coalesce(${payload.title ?? null}, session.title),
              description = coalesce(${payload.description ?? null}, session.description),
              updated_at = now()
            returning id, title, description, created_at, updated_at
          `;
          const row = rows[0];
          if (!row) {
            throw new Error('set(session) failed: no row returned from upsert');
          }
          const [latestLog] = await sql<{
            cycle: string | null;
            feeling: string[] | null;
            impulse: string[] | null;
            observation: string[] | null;
          }[]>`
            select cycle, feeling, impulse, observation
            from session_log
            where session_id = ${sessionId}
            order by created_at desc
            limit 1
          `;
          const session = await this.buildSessionCommon(sql, row, latestLog ?? null, sessionId);
          return { session };
        } finally {
          await sql.end({ timeout: 5 });
        }
      }
    }
  }

  /**
   * Returns a snapshot of database state for session-start orientation
   *
   * Reports the current schema version and distinct-name counts across
   * each catalog table. Read-only. Six COUNT queries plus the version
   * fetch, bounded and inexpensive at every plausible data size.
   *
   * @returns {Promise<StatusResult>} Schema version and catalog statistics
   */
  async status(): Promise<StatusResult> {
    const sql = this.connect(this.config.database.name);
    try {
      const schemaVersion = await this.getCurrentVersion(sql);
      const cycleRows = await sql<{ name: string; label: string }[]>`
        select name, label from cycle where is_active order by ord
      `;
      const [{ count: cycles }] = await sql<{ count: number }[]>`select count(*)::int as count from cycle`;
      const [{ count: feelings }] = await sql<{ count: number }[]>`select count(*)::int as count from feeling`;
      const [{ count: impulses }] = await sql<{ count: number }[]>`select count(*)::int as count from impulse`;
      const [{ count: instructions }] = await sql<{ count: number }[]>`select count(distinct parent)::int as count from observation where type = 'instruction'`;
      const profileName = process.env.CCP_PROFILE?.toLowerCase();
      if (!profileName) {
        throw new Error('status requires CCP_PROFILE environment variable to scope observation count');
      }
      const observations = await this.getProfileCounts(sql, profileName);
      const [{ count: profiles }] = await sql<{ count: number }[]>`select count(*)::int as count from profile`;
      const metadataRows = await sql<{ parent: string; body: string }[]>`
        select parent, body from observation
        where type = 'metadata' and is_active
        order by parent
      `;
      const metadata: Metadata = {};
      for (const row of metadataRows) {
        const segments = row.parent.split('.');
        if (segments.some((segment) => ['__proto__', 'constructor', 'prototype'].includes(segment))) {
          continue;
        }
        let cursor: Metadata = metadata;
        for (let i = 0; i < segments.length - 1; i++) {
          const key = segments[i];
          if (typeof cursor[key] !== 'object' || cursor[key] === null) {
            cursor[key] = {};
          }
          cursor = cursor[key] as Metadata;
        }
        cursor[segments[segments.length - 1]] = row.body;
      }
      const [usage, upstream] = await Promise.all([
        this.getContextUsage(),
        this.fetchUpstreamStatus()
      ]);
      return {
        cycles: cycleRows.map(r => ({ name: r.name, label: r.label })),
        metadata,
        schemaVersion,
        statistics: { cycles, feelings, impulses, instructions, observations, profiles },
        payload: { context: usage.context, tokens: usage.tokens },
        upstream
      };
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  /**
   * Brings the database to the bundled release state
   *
   * Creates the database when missing, then takes a Postgres advisory lock
   * before it creates the schema, since two servers that both create a
   * missing schema at once make one of them fail. Two-phase apply pass under
   * the lock:
   *
   * 1. **Versioned migrations** (`NNNN_*.sql`) - applied once per database,
   *    tracked in `platform_migrations` by version number. Used for schema
   *    changes that progress forward across releases.
   * 2. **Repeatable migrations** (`R_NNN_*.sql`) - re-applied whenever their
   *    SHA-256 checksum differs from the stored one, tracked in
   *    `platform_repeatable` by name. Used for catalog content that ships
   *    with each release. The migration body is responsible for clearing
   *    its target table (e.g., `truncate cycle cascade; insert into ...`)
   *    so re-runs produce a deterministic end state.
   *
   * Session and session_log are never touched by repeatable migrations,
   * preserving agent logs across release upgrades, downgrades, and pins.
   * The release version is the installed npm package version - users
   * control which catalog content their database carries by selecting the
   * package version they install.
   *
   * @param {AbortSignal} [signal] - Cancellation signal, checked between files
   * @returns {Promise<UpdateResult>} Migrations applied, current version, latest available version
   * @throws {Error} When the database cannot be reached, with the host and port and without the password
   */
  async update(signal?: AbortSignal): Promise<UpdateResult> {
    const migrations = this.getMigrations();
    const repeatables = this.getRepeatables();
    const latestVersion = migrations.at(-1)?.version ?? 0;
    const settings = this.config.database;
    let sql: postgres.Sql | undefined;
    try {
      await this.ensureDatabase();
      sql = this.connect(settings.name);
      await sql`select pg_advisory_lock(${Client.lockKey})`;
      try {
        await this.ensureSchema(sql);
        await this.ensureTracking(sql);
        const applied: MigrationRecord[] = [];
        const current = await this.getCurrentVersion(sql);
        for (const migration of migrations) {
          if (migration.version > current) {
            signal?.throwIfAborted();
            await this.apply(sql, migration);
            applied.push({ name: migration.name, version: migration.version });
          }
        }
        for (const file of repeatables) {
          const checksum = this.getChecksum(file.path);
          const known = await sql<{ checksum: string }[]>`select checksum from platform_repeatable where name = ${file.name}`;
          if (known[0]?.checksum !== checksum) {
            signal?.throwIfAborted();
            await this.apply(sql, file, checksum);
            applied.push({ name: file.name, version: 0 });
          }
        }
        return { applied, currentVersion: await this.getCurrentVersion(sql), latestVersion };
      } finally {
        await sql`select pg_advisory_unlock(${Client.lockKey})`.catch(() => undefined);
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code && Database.unreachable.includes(code)) {
        throw new Error(`The database at ${settings.host}:${settings.port} is not reachable (${code}), start it or check the settings file`, { cause: error });
      }
      throw error;
    } finally {
      await sql?.end({ timeout: 5 });
    }
  }
}
