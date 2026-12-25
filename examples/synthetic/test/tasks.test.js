import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTask } from '../src/tasks.js';

test('creates a valid task', () => {
  const r = createTask({ title: '  ship it  ' });
  assert.equal(r.status, 201); assert.equal(r.task.title, 'ship it');
});
test('rejects missing title', () => assert.equal(createTask({}).status, 400));
test('rejects empty title', () => assert.equal(createTask({ title: '   ' }).status, 400));
