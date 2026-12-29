import test from 'node:test';
import assert from 'node:assert/strict';
import { selectNextModule } from '../src/academy.js';

const curriculum = {
  modules: [
    { id: 'foundations', prerequisites: [] },
    { id: 'logic', prerequisites: ['foundations'] },
    { id: 'agents', prerequisites: ['logic'] }
  ]
};

test('first eligible module is the foundation', () => {
  assert.equal(selectNextModule(curriculum, { verified: {}, pending_review: {} }).id, 'foundations');
});

test('prerequisites block downstream modules', () => {
  const state = { verified: {}, pending_review: {} };
  assert.equal(selectNextModule(curriculum, state).id, 'foundations');
});

test('verified prerequisite unlocks next module', () => {
  const state = { verified: { foundations: { sha256: 'evidence' } }, pending_review: {} };
  assert.equal(selectNextModule(curriculum, state).id, 'logic');
});

test('pending independent review blocks advancement', () => {
  const state = { verified: { foundations: { sha256: 'evidence' } }, pending_review: { logic: 'report.json' } };
  assert.equal(selectNextModule(curriculum, state), null);
});

test('active module is resumed before selecting another', () => {
  const state = { verified: {}, pending_review: {}, active_module_id: 'foundations' };
  assert.equal(selectNextModule(curriculum, state).id, 'foundations');
});
