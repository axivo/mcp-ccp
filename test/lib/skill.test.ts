/**
 * Tests of the skill helpers
 *
 * @module test/skill
 * @author AXIVO
 * @license BSD-3-Clause
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Skill } from '../../dist/lib/skill.js';

describe('Skill.getFiles', () => {
  test('builds one SKILL.md for each row, with its front matter', () => {
    const files = Skill.getFiles([{ body: '# Usage\n\nText.\n\n', label: 'Refresh the usage', parent: 'usage' }]);
    assert.deepEqual(Object.keys(files), ['usage/SKILL.md']);
    assert.equal(files['usage/SKILL.md'], '---\nname: usage\ndescription: Refresh the usage\n---\n\n# Usage\n\nText.\n');
  });
  test('joins a description written on several lines', () => {
    const files = Skill.getFiles([{ body: 'b', label: ' first line\n   second line ', parent: 's' }]);
    assert.match(files['s/SKILL.md'], /^description: first line second line$/m);
  });
  test('skips a row with no description', () => {
    assert.deepEqual(Skill.getFiles([{ body: 'b', parent: 'none' }, { body: 'b', label: '   ', parent: 'blank' }]), {});
  });
});
