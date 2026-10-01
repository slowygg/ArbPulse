import test from 'node:test';
import assert from 'node:assert/strict';
import { createRealtimeRefreshState } from '../app/realtime_refresh_state.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('API-Sport and Polymarket triggers merge into one bounded latest-wins refresh', async () => {
  const runs = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const coordinator = createRealtimeRefreshState({
    runRealtime: async (work) => { runs.push(work); if (runs.length === 1) await gate; },
    runFallback: async () => {}
  });
  coordinator.requestRealtime({ wsOddsTrigger: { receivedAt: 1, deltaCount: 1, winnerQuotes: [{ id: 'event:w1', odds: 2 }] } });
  await tick();
  coordinator.requestRealtime({ wsOddsTrigger: { receivedAt: 2, deltaCount: 1, winnerQuotes: [{ id: 'event:w1', odds: 2.2 }, { id: 'event:w2', odds: 1.8 }] } });
  coordinator.requestRealtime({ polymarketTrigger: { receivedAt: 3, deltaCount: 1, changes: [{ tokenId: 'pm-a' }, { tokenId: 'pm-b' }] } });
  coordinator.requestRealtime({ polymarketTrigger: { receivedAt: 4, deltaCount: 1, changes: [{ tokenId: 'pm-a' }] } });
  release();
  await tick(); await tick();
  assert.equal(runs.length, 2);
  assert.equal(runs[1].wsOddsTrigger.winnerQuotes.find((quote) => quote.id === 'event:w1').odds, 2.2);
  assert.deepEqual(runs[1].polymarketTrigger.changes.map((change) => change.tokenId).sort(), ['pm-a', 'pm-b']);
  assert.equal(coordinator.getMetrics().maxPendingDepth, 1);
  assert.ok(coordinator.getMetrics().followUpRefreshes >= 1);
  assert.equal(coordinator.getMetrics().realtimeRuns, 2);
  assert.ok(coordinator.getMetrics().mergedUpdates >= 1);
});

test('due fallback yields to pending realtime work and executes once the queue clears', async () => {
  const runs = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const coordinator = createRealtimeRefreshState({
    runRealtime: async () => { runs.push('realtime'); if (runs.length === 1) await gate; },
    runFallback: async () => { runs.push('fallback'); }
  });
  coordinator.requestRealtime({ wsOddsTrigger: { receivedAt: 1, winnerQuotes: [{ id: 'w1' }] } });
  await tick();
  coordinator.requestFallback();
  coordinator.requestRealtime({ polymarketTrigger: { receivedAt: 2, changes: [{ tokenId: 'pm-a' }] } });
  release();
  await tick(); await tick(); await tick();
  assert.deepEqual(runs, ['realtime', 'realtime', 'fallback']);
  assert.ok(coordinator.getMetrics().fallbackDeferredCount >= 1);
  assert.ok(coordinator.getMetrics().fallbackDeferred >= 1);
  assert.equal(coordinator.getMetrics().fallbackRuns, 1);
});
