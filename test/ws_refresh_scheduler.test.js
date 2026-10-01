import test from 'node:test';
import assert from 'node:assert/strict';
import { createWsOddsRefreshScheduler } from '../app/ws_refresh_scheduler.js';

test('rapid API-Sport odds deltas coalesce into one prompt refresh', async () => {
  const requests = [];
  const scheduler = createWsOddsRefreshScheduler({
    delayMs: 10,
    refresh: (request) => requests.push(request)
  });

  scheduler.notify({ receivedAt: 1_000 });
  scheduler.notify({ receivedAt: 1_005 });
  scheduler.notify({ receivedAt: 1_010 });
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(requests.length, 1);
  assert.equal(requests[0].receivedAt, 1_010);
  assert.equal(requests[0].deltaCount, 3);
  assert.ok(Number.isFinite(requests[0].coalescingEndAt));
  scheduler.dispose();
});

test('coalescer preserves merged provider payload rather than discarding it', async () => {
  const requests = [];
  const scheduler = createWsOddsRefreshScheduler({
    delayMs: 5,
    merge: (previous, next) => ({ quotes: [...(previous?.quotes ?? []), ...(next.quotes ?? [])] }),
    refresh: (request) => requests.push(request)
  });
  scheduler.notify({ receivedAt: 1_000, quotes: ['w1'] });
  scheduler.notify({ receivedAt: 1_001, quotes: ['w2'] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(requests[0].quotes, ['w1', 'w2']);
  scheduler.dispose();
});
