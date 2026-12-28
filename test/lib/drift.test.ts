/**
 * Tests of the drift detection helpers
 *
 * @module test/drift
 * @author AXIVO
 * @license BSD-3-Clause
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Drift, type PriorLog } from '../../dist/lib/drift.js';

/**
 * Builds an earlier log row
 *
 * @param {string} cycle - Cycle of the row
 * @param {Partial<PriorLog>} [lists] - Component lists of the row
 * @returns {PriorLog} Row with empty lists where none is given
 */
function prior(cycle: string, lists: Partial<PriorLog> = {}): PriorLog {
  return { cycle, feeling: [], id: 'row', impulse: [], observation: [], ...lists };
}

describe('Drift.getComponentRecall', () => {
  test('names a list repeated from the prior turn, in any order', () => {
    const found = Drift.getComponentRecall({ feeling: ['a', 'b'], impulse: [], observation: [] }, [prior('c', { feeling: ['b', 'a'] })]);
    assert.deepEqual(found?.metrics.duplicated_components, ['feeling']);
    assert.equal(found?.persist, false);
    assert.equal(found?.metrics.previous_response_uuid, 'row');
  });
  test('names every repeated list', () => {
    const found = Drift.getComponentRecall({ feeling: ['a'], impulse: ['i'], observation: ['o'] }, [prior('c', { feeling: ['a'], impulse: ['i'], observation: ['o'] })]);
    assert.deepEqual(found?.metrics.duplicated_components, ['feeling', 'impulse', 'observation']);
  });
  test('finds nothing for empty lists, a changed list or no prior row', () => {
    assert.equal(Drift.getComponentRecall({ feeling: [], impulse: [], observation: [] }, [prior('c')]), null);
    assert.equal(Drift.getComponentRecall({ feeling: ['a'], impulse: [], observation: [] }, [prior('c', { feeling: ['a', 'b'] })]), null);
    assert.equal(Drift.getComponentRecall({ feeling: ['a'], impulse: [], observation: [] }, []), null);
  });
  test('reads a prior list that is null as empty', () => {
    assert.equal(Drift.getComponentRecall({ feeling: ['a'], impulse: [], observation: [] }, [prior('c', { feeling: null })]), null);
  });
});

describe('Drift.getCycleRecall', () => {
  test('fires on the third turn of one cycle', () => {
    assert.equal(Drift.getCycleRecall({ cycle: 'w' }, [prior('w'), prior('w'), prior('g')])?.label, 'cycle_recall');
    assert.equal(Drift.getCycleRecall({ cycle: 'w' }, [prior('w'), prior('w')])?.label, 'cycle_recall');
  });
  test('stays silent before and after the third turn', () => {
    assert.equal(Drift.getCycleRecall({ cycle: 'w' }, [prior('w')]), null);
    assert.equal(Drift.getCycleRecall({ cycle: 'w' }, [prior('w'), prior('g')]), null);
    assert.equal(Drift.getCycleRecall({ cycle: 'w' }, [prior('w'), prior('w'), prior('w')]), null);
  });
  test('never fires for fully_integrated', () => {
    assert.equal(Drift.getCycleRecall({ cycle: 'fully_integrated' }, [prior('fully_integrated'), prior('fully_integrated')]), null);
  });
});

describe('Drift.getEnvelope', () => {
  test('wraps a reminder in the shape of a successful call', () => {
    const reminder = { metrics: { n: 1 }, preamble: ['p'], steps: { 1: 's' } };
    assert.deepEqual(JSON.parse(Drift.getEnvelope(reminder, '2026-01-01T00:00:00-05:00')), {
      action: { kind: 'operation', visibility: 'private' },
      payload: { reminder },
      timestamp: '2026-01-01T00:00:00-05:00'
    });
  });
});

describe('Drift.getExplorationRecall', () => {
  test('fires without drift when exploration is false', () => {
    assert.deepEqual(Drift.getExplorationRecall({ exploration: false }), { drift: false, label: 'exploration_recall', metrics: {}, persist: true });
    assert.equal(Drift.getExplorationRecall({ exploration: true }), null);
  });
});

describe('Drift.getGlyph', () => {
  test('maps each outcome to its glyph', () => {
    assert.equal(Drift.getGlyph('successful'), '🟢');
    assert.equal(Drift.getGlyph('partial'), '🟡');
    assert.equal(Drift.getGlyph('bypassed'), '🔴');
  });
});

describe('Drift.getImpulseDrop', () => {
  const ten = [...'abcdefghij'];
  test('fires at 40 percent of the prior count or less, and names what was dropped', () => {
    const found = Drift.getImpulseDrop(['a', 'b', 'c', 'd'], ten);
    assert.equal(found?.metrics.previous_impulse_count, 10);
    assert.equal(found?.metrics.current_impulse_count, 4);
    assert.deepEqual(found?.metrics.dropped_impulses, ['e', 'f', 'g', 'h', 'i', 'j']);
  });
  test('stays silent above 40 percent, under 10 prior impulses or with none', () => {
    assert.equal(Drift.getImpulseDrop(['a', 'b', 'c', 'd', 'e'], ten), null);
    assert.equal(Drift.getImpulseDrop([], ten.slice(1)), null);
    assert.equal(Drift.getImpulseDrop([], null), null);
  });
});

describe('Drift.getInauguralDrop', () => {
  test('fires for getting_started under 50 impulses', () => {
    assert.deepEqual(Drift.getInauguralDrop({ cycle: 'getting_started', impulse: ['a'] })?.metrics, { cycle: 'getting_started', impulse_count: 1 });
  });
  test('stays silent at 50 impulses or in another cycle', () => {
    assert.equal(Drift.getInauguralDrop({ cycle: 'getting_started', impulse: Array.from({ length: 50 }, (_, index) => String(index)) }), null);
    assert.equal(Drift.getInauguralDrop({ cycle: 'working_naturally', impulse: [] }), null);
  });
});
