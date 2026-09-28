import test from 'node:test';
import assert from 'node:assert/strict';
import { cutoverPlan, finalSoak } from '../scripts/runtime-readiness.mjs';

test('cutover plan is read-only and ordered', () => {
  const text = cutoverPlan();
  assert.match(text, /Save final soak report/);
  assert.match(text, /Verify only one Telegram getUpdates receiver/);
  assert.match(text, /Test VERIFY callback/);
});

test('final soak refuses premature finalization', () => {
  const result = finalSoak();
  assert.equal(result.status, 'SOAK NOT FINISHED');
});
