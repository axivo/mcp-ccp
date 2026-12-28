/**
 * Tests of the time conversion helpers
 *
 * @module test/time
 * @author AXIVO
 * @license BSD-3-Clause
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Time } from '../../dist/lib/time.js';

describe('Time.toLocal', () => {
  test('renders a UTC time with the offset of the zone, in winter and in summer', () => {
    assert.equal(Time.toLocal('2026-12-03T18:00:00Z', 'America/Toronto'), '2026-12-03T13:00:00-05:00');
    assert.equal(Time.toLocal('2026-07-01T18:00:00Z', 'America/Toronto'), '2026-07-01T14:00:00-04:00');
  });
  test('takes a Date and a zone with a half hour', () => {
    assert.equal(Time.toLocal(new Date('2026-01-01T00:00:00Z'), 'Asia/Kolkata'), '2026-01-01T05:30:00+05:30');
  });
  test('writes UTC as +00:00', () => {
    assert.equal(Time.toLocal('2026-01-01T12:00:00Z', 'UTC'), '2026-01-01T12:00:00+00:00');
  });
  test('returns null for no time or a time that is not one', () => {
    assert.equal(Time.toLocal(null, 'UTC'), null);
    assert.equal(Time.toLocal(undefined, 'UTC'), null);
    assert.equal(Time.toLocal('not a time', 'UTC'), null);
  });
});

describe('Time.toDisplay', () => {
  test('renders a time as prose in the zone', () => {
    assert.equal(Time.toDisplay('2026-12-03T18:02:00Z', 'America/Toronto'), 'Thursday, December 3, 2026, 1:02 PM EST');
  });
  test('returns null for no time or a time that is not one', () => {
    assert.equal(Time.toDisplay(null, 'UTC'), null);
    assert.equal(Time.toDisplay('not a time', 'UTC'), null);
  });
});

describe('Time.isDst', () => {
  test('is false for a zone that never changes its clock', () => {
    assert.equal(Time.isDst('UTC'), false);
    assert.equal(Time.isDst('Asia/Kolkata'), false);
  });
});
