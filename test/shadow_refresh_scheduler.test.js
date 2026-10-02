import test from 'node:test';
import assert from 'node:assert/strict';
import { createShadowRefreshScheduler } from '../app/shadow_refresh_scheduler.js';

test('burst uses one timer, merges both sources, latest identity wins, earliest latency retained', () => {
  const calls = [], timers = [];
  const s = createShadowRefreshScheduler({ refresh: (w) => calls.push(w), setTimer: (f) => { timers.push(f); return {}; }, clearTimer: () => {} });
  for (let i = 0; i < 1000; i++) s.notify({ source: 'polymarket', tokenIds: ['T1', 'T2'], receivedAt: 1000 + i });
  s.notify({ source: 'bookmaker', quotes: [{ id: 'Q', odds: 2 }], receivedAt: 2000 });
  s.notify({ source: 'bookmaker', quotes: [{ id: 'Q', odds: 3 }], receivedAt: 2001 });
  assert.equal(timers.length, 1); timers[0]();
  assert.equal(calls.length, 1); assert.equal(calls[0].source, 'merged');
  assert.equal(calls[0].quotes[0].odds, 3); assert.deepEqual(calls[0].tokenIds, ['T1', 'T2']);
  assert.equal(calls[0].deltaReceivedAt, 1000); assert.equal(s.getMetrics().collapsed, 1001);
  assert.equal(s.getMetrics().maxPendingDepth, 1);
});

test('burst pending identity sets are bounded and disposal cancels pending work', () => {
  let run, cleared = 0;
  const calls = [];
  const s = createShadowRefreshScheduler({ refresh: (w) => calls.push(w), maxIdentities: 2, setTimer: (f) => { run = f; return {}; }, clearTimer: () => { cleared++; } });
  s.notify({ source: 'polymarket', tokenIds: ['a', 'b', 'c'] }); run();
  assert.equal(calls[0].tokenIds.length, 2); assert.equal(s.getMetrics().capacityRejected, 1);
  s.notify({ source: 'bookmaker', quotes: [{ id: '1' }, { id: '2' }, { id: '3' }] }); s.dispose();
  assert.equal(cleared, 1); assert.equal(calls.length, 1);
});
