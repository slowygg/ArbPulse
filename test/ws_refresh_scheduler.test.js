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

  assert.deepEqual(requests, [{ receivedAt: 1_010, deltaCount: 3 }]);
  scheduler.dispose();
});
