/**
 * Tests of the usage helpers
 *
 * Every test runs with `HOME` and `TMPDIR` set to a new folder, so the files of
 * the computer are never read, nothing is written outside it, and the lock a
 * running server holds to refresh the usage is not seen.
 *
 * @module test/usage
 * @author AXIVO
 * @license BSD-3-Clause
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Usage } from '../../dist/lib/usage.js';

const home = mkdtempSync(join(tmpdir(), 'usage-test-'));
const realHome = process.env.HOME;
const realTmp = process.env.TMPDIR;
const session = '0a1b2c3d-0000-4000-8000-000000000001';

/**
 * Writes the usage cache Claude Code keeps, in the test home
 *
 * @param {number} fetchedAtMs - Time the cache says it was fetched
 * @returns {void}
 */
function setCache(fetchedAtMs: number): void {
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    cachedUsageUtilization: {
      fetchedAtMs,
      utilization: {
        limits: [
          { kind: 'session', percent: 37, resets_at: '2026-12-03T18:00:00Z', severity: 'ok' },
          { kind: 'weekly_scoped', percent: 54, resets_at: '2026-12-06T16:00:00Z', scope: { model: { display_name: 'Fable' } } }
        ]
      }
    }
  }));
}

before(() => {
  process.env.HOME = home;
  process.env.TMPDIR = home;
});

after(() => {
  process.env.HOME = realHome;
  if (realTmp === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = realTmp;
  }
  rmSync(home, { force: true, recursive: true });
});

describe('Usage.getLines', () => {
  test('gives the lines from the last to the first, across chunks and multi-byte characters', () => {
    const path = join(home, 'lines.txt');
    const text = `first\n\nbé✓c\n${'x'.repeat(3000000)}\nlast`;
    writeFileSync(path, text);
    assert.deepEqual([...Usage.getLines(path)], text.split('\n').filter(Boolean).reverse());
  });
  test('gives nothing for an empty file and the one line of a file with no newline', () => {
    writeFileSync(join(home, 'empty.txt'), '');
    writeFileSync(join(home, 'one.txt'), 'only');
    assert.deepEqual([...Usage.getLines(join(home, 'empty.txt'))], []);
    assert.deepEqual([...Usage.getLines(join(home, 'one.txt'))], ['only']);
  });
  test('throws for a file that is not there', () => {
    assert.throws(() => [...Usage.getLines(join(home, 'missing.txt'))]);
  });
});

describe('Usage.getContext', () => {
  test('reads the last assistant entry with a usage, and skips what is not one', () => {
    const path = join(home, 'transcript.jsonl');
    writeFileSync(path, [
      JSON.stringify({ message: { usage: { input_tokens: 1, output_tokens: 1 } }, type: 'assistant' }),
      JSON.stringify({ message: { usage: { cache_creation_input_tokens: 20000, cache_read_input_tokens: 100000, input_tokens: 5000, output_tokens: 25000 } }, type: 'assistant' }),
      JSON.stringify({ message: { content: 'hello' }, type: 'user' }),
      'not json'
    ].join('\n'));
    assert.deepEqual(Usage.getContext(path, 1000000), { context: 15, tokens: { total: 1000000, used: 150000 } });
  });
  test('passes over an entry with no tokens, the notice Claude Code writes at a usage limit', () => {
    const path = join(home, 'limit.jsonl');
    writeFileSync(path, [
      JSON.stringify({ message: { usage: { cache_read_input_tokens: 900000, input_tokens: 20000, output_tokens: 2000 } }, type: 'assistant' }),
      JSON.stringify({ isApiErrorMessage: true, message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } }, type: 'assistant' })
    ].join('\n'));
    assert.deepEqual(Usage.getContext(path, 1000000), { context: 92, tokens: { total: 1000000, used: 922000 } });
  });
  test('reports no usage without a path, a file or an entry', () => {
    const empty = { context: 0, tokens: { total: 200000, used: 0 } };
    writeFileSync(join(home, 'no-usage.jsonl'), JSON.stringify({ type: 'user' }));
    assert.deepEqual(Usage.getContext(undefined, 200000), empty);
    assert.deepEqual(Usage.getContext(join(home, 'missing.jsonl'), 200000), empty);
    assert.deepEqual(Usage.getContext(join(home, 'no-usage.jsonl'), 200000), empty);
  });
});

describe('Usage.getTranscript', () => {
  test('finds the transcript of a session in any project folder', () => {
    const folder = join(home, '.claude', 'projects', '-some-project');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${session}.jsonl`), '');
    assert.equal(Usage.getTranscript(session), join(folder, `${session}.jsonl`));
  });
  test('finds nothing for an unknown session or a value that is not a UUID', () => {
    assert.equal(Usage.getTranscript('0a1b2c3d-0000-4000-8000-000000000002'), undefined);
    assert.equal(Usage.getTranscript('../../etc/passwd'), undefined);
    assert.equal(Usage.getTranscript(''), undefined);
  });
});

describe('Usage.getLimit', () => {
  test('returns the cached windows with times in the zone, and no severity', () => {
    setCache(Date.parse('2026-12-03T16:54:49Z'));
    assert.deepEqual(Usage.getLimit('America/Toronto'), {
      fetched: '2026-12-03T11:54:49-05:00',
      windows: [
        { kind: 'session', percent: 37, resets: '2026-12-03T13:00:00-05:00' },
        { kind: 'weekly_scoped', model: 'Fable', percent: 54, resets: '2026-12-06T11:00:00-05:00' }
      ]
    });
  });
  test('reports no windows when the file is not JSON or has no cache', () => {
    writeFileSync(join(home, '.claude.json'), 'not json');
    assert.deepEqual(Usage.getLimit('UTC'), { fetched: '', windows: [] });
    writeFileSync(join(home, '.claude.json'), '{}');
    assert.deepEqual(Usage.getLimit('UTC'), { fetched: '', windows: [] });
  });
});

describe('Usage.refresh', () => {
  test('starts nothing and waits for nothing while the cache is fresh', async () => {
    setCache(Date.now());
    const before = Date.now();
    assert.equal(await Usage.refresh(), false);
    assert.ok(Date.now() - before < 500);
  });
});
