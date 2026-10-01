import test from 'node:test';
import assert from 'node:assert/strict';
import { canPreparePolymarket, workspaceState } from '../web/workspace_state.js';

test('a calculator VERIFIED opportunity is labelled math-checked, not execution-ready', () => {
  const item = { status: 'VERIFIED' };
  assert.equal(workspaceState(item), 'MATH_CHECKED');
  assert.equal(canPreparePolymarket(item), false);
});

test('suspicious opportunities stay blocked and cannot be prepared', () => {
  const item = { status: 'SUSPICIOUS' };
  assert.equal(workspaceState(item), 'BLOCKED');
  assert.equal(canPreparePolymarket(item), false);
});

test('only an executable opportunity can enter the Paper preparation flow', () => {
  assert.equal(workspaceState({ status: 'EXECUTABLE' }), 'EXECUTABLE');
  assert.equal(canPreparePolymarket({ status: 'EXECUTABLE' }), true);
});
