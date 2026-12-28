/**
 * Tests of what a database error says to who called a tool
 *
 * @module test/database
 * @author AXIVO
 * @license BSD-3-Clause
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Database } from '../../dist/lib/database.js';

const at = { host: '127.0.0.1', port: 54322 };
const thrown = (code: string, message: string, name = 'Error', port = 54322) => Object.assign(new Error(message), { code, name, port });

describe('Database', () => {
  test('says the database is down, and what a call that never connected did not do', () => {
    const refused = thrown('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:54322');
    assert.match(Database.getProblem(refused, at, 'Your whisper was not sent') ?? '', /not reachable \(ECONNREFUSED\).*Your whisper was not sent\./);
    assert.doesNotMatch(Database.getProblem(refused, at) ?? '', /not sent/);
  });

  test('knows a host name with several addresses, whose error has no message', () => {
    const both = Object.assign(new AggregateError([{ port: 54322 }, { port: 54322 }]), { code: 'ECONNREFUSED' });
    assert.match(Database.getProblem(both, at, undefined, 'Posting still works') ?? '', /not reachable \(ECONNREFUSED\).*settings file\. Posting still works\.$/);
  });

  test('does not say what a call cut off did not do', () => {
    const cut = thrown('CONNECTION_CLOSED', 'write CONNECTION_CLOSED 127.0.0.1:54322');
    assert.match(Database.getProblem(cut, at, 'Your whisper was not sent') ?? '', /connection was cut/);
  });

  test('keeps the words of the database, and names update for a schema behind', () => {
    assert.match(Database.getProblem(thrown('P0001', 'This ask is closed already', 'PostgresError'), at, 'x') ?? '', /^The database said: This ask is closed already \(P0001\)\.$/);
    assert.match(Database.getProblem(thrown('42P01', 'relation "memory" does not exist', 'PostgresError'), at) ?? '', /Run `update`/);
  });

  test('leaves alone an error that is not of the database', () => {
    assert.equal(Database.getProblem(thrown('ECONNREFUSED', 'connect ECONNREFUSED 52.1.2.3:443', 'Error', 443), at, 'x'), undefined);
    assert.equal(Database.getProblem(thrown('rate_limited', 'Slack asks to wait'), at, 'x'), undefined);
    assert.equal(Database.getProblem(new TypeError('Pass an `id`'), at, 'x'), undefined);
    assert.equal(Database.getProblem(undefined, at, 'x'), undefined);
  });
});
