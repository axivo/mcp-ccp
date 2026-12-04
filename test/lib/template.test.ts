/**
 * Tests of the template helpers
 *
 * @module test/template
 * @author AXIVO
 * @license BSD-3-Clause
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Template } from '../../dist/lib/template.js';

describe('Template.fill', () => {
  test('replaces every token that has a value', () => {
    assert.equal(Template.fill('a {{x}} b {{x}} c {{y}}', { x: '1', y: '2' }), 'a 1 b 1 c 2');
  });
  test('leaves a token with no value as it is', () => {
    assert.equal(Template.fill('{{known}} {{unknown}}', { known: 'k' }), 'k {{unknown}}');
  });
  test('returns a text without tokens unchanged', () => {
    assert.equal(Template.fill('plain {text} {{ spaced }}', { text: 't' }), 'plain {text} {{ spaced }}');
  });
  test('takes an empty value', () => {
    assert.equal(Template.fill('[{{x}}]', { x: '' }), '[]');
  });
});
