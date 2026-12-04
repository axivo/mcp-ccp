/**
 * Usage helpers
 *
 * @module lib/usage
 * @author AXIVO
 * @license BSD-3-Clause
 */

import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Time } from './time.js';

/**
 * Plan usage limit, as the Claude Code cache holds it
 */
interface CachedLimit {
  kind: string;
  percent: number;
  resets_at: string;
  scope?: { model?: { display_name?: string } } | null;
}

/**
 * Context usage of a session
 */
export interface ContextUsage {
  context: number;
  tokens: {
    total: number;
    used: number;
  };
}

/**
 * Plan usage limits with the time Claude Code cached them
 */
export interface PlanUsage {
  fetched: string;
  windows: WindowUsage[];
}

/**
 * Plan usage window cached by Claude Code
 */
export interface WindowUsage {
  kind: string;
  model?: string;
  percent: number;
  resets: string;
}

/**
 * Usage helpers
 *
 * Reports how full a session's context window is and how much of the plan
 * usage limits is spent, so an agent can slow down or stop before a
 * compaction or a limit. Both figures come from files Claude Code writes,
 * and the usage cache is refreshed in the background when it is old.
 * Static static methods, no instance required.
 *
 * @class Usage
 */
export class Usage {
  private static readonly chunkBytes = 1048576;
  private static missing = false;
  private static readonly refreshAgeMs = 300000;
  private static readonly refreshRequest = '{"type":"control_request","request_id":"usage","request":{"subtype":"get_usage","skip_behaviors":true}}';
  private static readonly refreshTimeoutMs = 15000;
  private static readonly refreshWaitMs = 1000;
  private static tried = 0;
  private static readonly uuidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

  /**
   * Reads the usage cache Claude Code keeps in `~/.claude.json`
   *
   * @private
   * @static
   * @returns {{ fetchedAtMs?: number; utilization?: { limits?: CachedLimit[] } } | undefined} Cache, `undefined` when the file or the key is missing
   */
  private static getCache(): { fetchedAtMs?: number; utilization?: { limits?: CachedLimit[] } } | undefined {
    try {
      return JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')).cachedUsageUtilization ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Starts a refresh of the usage cache when it is old
   *
   * Claude Code writes the cache only when it asks its usage endpoint, which
   * no timer does. A headless Claude Code process that is sent a `get_usage`
   * control request asks it and writes the cache as a side effect, in about
   * one second and with no call to a model. It loads no settings and starts
   * no MCP server.
   *
   * Nothing is started when the cache is under 5 minutes old, when a try was
   * made in the last 5 minutes, when `claude` was not found before, or when
   * another server of the computer holds the lock file. The process is
   * killed after 15 seconds, and a lock older than 30 seconds is taken over.
   *
   * @private
   * @static
   * @returns {boolean} True when a process was started
   */
  private static startRefresh(): boolean {
    const lock = join(tmpdir(), 'claude-usage.lock');
    const now = Date.now();
    if (Usage.missing || now - Usage.tried < Usage.refreshAgeMs || now - (Usage.getCache()?.fetchedAtMs ?? 0) < Usage.refreshAgeMs) {
      return false;
    }
    Usage.tried = now;
    try {
      if (existsSync(lock) && now - statSync(lock).mtimeMs > Usage.refreshTimeoutMs * 2) {
        rmSync(lock, { force: true });
      }
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
      const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence'], {
        cwd: tmpdir(),
        killSignal: 'SIGKILL',
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: Usage.refreshTimeoutMs
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        Usage.missing = error.code === 'ENOENT';
        if (Usage.missing) {
          console.error('Usage not refreshed: `claude` is not on the path of this server');
        }
        rmSync(lock, { force: true });
      });
      child.on('close', () => rmSync(lock, { force: true }));
      child.stdin.on('error', () => undefined);
      child.stdin.end(`${Usage.refreshRequest}\n`);
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Returns a session's context usage
   *
   * Reads the most recent assistant entry with a `usage` object from the
   * Claude Code transcript and divides its token counts by the context
   * window. Matches Claude Code's `/context` math:
   * `Math.round(totalTokens / contextWindow * 100)`. Reports zero usage when
   * the transcript is missing or holds no such entry. An entry with no
   * tokens is passed over: Claude Code writes one for a notice of its own,
   * like a usage limit that was reached, and it says nothing about the
   * context. The transcript is read
   * from its end, so the cost does not grow with the session.
   *
   * @static
   * @param {string | undefined} transcriptPath - Absolute path of the session transcript
   * @param {number} total - Context window size in tokens
   * @returns {ContextUsage} Context usage with percentage and absolute token counts
   */
  static getContext(transcriptPath: string | undefined, total: number): ContextUsage {
    const empty = { context: 0, tokens: { total, used: 0 } };
    if (!transcriptPath) {
      return empty;
    }
    try {
      for (const line of Usage.getLines(transcriptPath)) {
        try {
          const entry = JSON.parse(line);
          const usage = entry.type === 'assistant' ? entry.message?.usage : undefined;
          if (!usage) {
            continue;
          }
          const used = (usage.input_tokens ?? 0) +
            (usage.cache_creation_input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0) +
            (usage.output_tokens ?? 0);
          if (used === 0) {
            continue;
          }
          return { context: Math.round((used / total) * 100), tokens: { total, used } };
        } catch {
          continue;
        }
      }
      return empty;
    } catch {
      return empty;
    }
  }

  /**
   * Returns the plan usage limits Claude Code last cached
   *
   * Reads `cachedUsageUtilization` from `~/.claude.json`, the copy Claude
   * Code keeps of its own usage request. Each window carries its kind, the
   * model it is scoped to when there is one, the used percentage and the
   * reset time. The figures are as old as `fetched`. Reports no windows when
   * the file or the key is missing.
   *
   * @static
   * @param {string} timezone - IANA timezone the times are rendered in
   * @returns {PlanUsage} Cache time and the cached windows
   */
  static getLimit(timezone: string): PlanUsage {
    const cache = Usage.getCache();
    if (!Array.isArray(cache?.utilization?.limits)) {
      return { fetched: '', windows: [] };
    }
    const windows = cache.utilization.limits.map((limit) => ({
      kind: limit.kind,
      ...(limit.scope?.model?.display_name && { model: limit.scope.model.display_name }),
      percent: limit.percent,
      resets: Time.toLocal(limit.resets_at, timezone) ?? ''
    }));
    return { fetched: Time.toLocal(new Date(cache.fetchedAtMs ?? 0), timezone) ?? '', windows };
  }

  /**
   * Reads the lines of a file from the last to the first
   *
   * The file is read backwards in chunks, so a caller that stops at the first
   * line it wants never loads the rest. A line is cut at the newline byte,
   * which no multi-byte UTF-8 character contains. Empty lines are skipped.
   *
   * @static
   * @param {string} path - Absolute path of the file
   * @returns {Generator<string>} Lines, newest first
   * @throws {Error} When the file cannot be opened or read
   */
  static *getLines(path: string): Generator<string> {
    const file = openSync(path, 'r');
    try {
      let position = fstatSync(file).size;
      let rest: Buffer = Buffer.alloc(0);
      while (position > 0) {
        const size = Math.min(Usage.chunkBytes, position);
        position -= size;
        const chunk = Buffer.alloc(size);
        readSync(file, chunk, 0, size, position);
        const data = Buffer.concat([chunk, rest]);
        let end = data.length;
        let start = data.lastIndexOf(10);
        while (start !== -1) {
          if (end > start + 1) {
            yield data.toString('utf8', start + 1, end);
          }
          end = start;
          start = end > 0 ? data.lastIndexOf(10, end - 1) : -1;
        }
        rest = data.subarray(0, end);
      }
      if (rest.length > 0) {
        yield rest.toString('utf8');
      }
    } finally {
      closeSync(file);
    }
  }

  /**
   * Finds the transcript Claude Code keeps of a session
   *
   * A transcript is `<session>.jsonl` in a folder of `~/.claude/projects`
   * named after the directory the session started in. Every folder is
   * looked at, so the caller does not need that directory.
   *
   * @static
   * @param {string} sessionId - Session UUID
   * @returns {string | undefined} Absolute path of the transcript, `undefined` when there is none
   */
  static getTranscript(sessionId: string): string | undefined {
    if (!Usage.uuidPattern.test(sessionId)) {
      return undefined;
    }
    try {
      const root = join(homedir(), '.claude', 'projects');
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        const path = join(root, entry.name, `${sessionId}.jsonl`);
        if (entry.isDirectory() && existsSync(path)) {
          return path;
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Refreshes the usage cache when it is old, and waits a moment for it
   *
   * A call that found the cache old and returned at once would hand its
   * caller figures that may be hours old, with only `fetched` to say so: the
   * first read after a limit was reached, or after a reset, is when an agent
   * most needs the true ones. So the call waits until the cache was written
   * again, `refreshWaitMs` at the most, whether this server started the
   * refresh or another server of the computer holds the lock for one. When
   * the time runs out the caller reads what the cache has, and its next call
   * has the new figures. Nothing is waited for when no refresh runs.
   *
   * @static
   * @returns {Promise<boolean>} True when the cache was written again before the call returned
   */
  static async refresh(): Promise<boolean> {
    const before = Usage.getCache()?.fetchedAtMs ?? 0;
    const started = Usage.startRefresh();
    if (!started && !existsSync(join(tmpdir(), 'claude-usage.lock'))) {
      return false;
    }
    const end = Date.now() + Usage.refreshWaitMs;
    while (Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if ((Usage.getCache()?.fetchedAtMs ?? 0) > before) {
        return true;
      }
    }
    return false;
  }

}
