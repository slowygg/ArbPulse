import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';

const draft = (changes = {}) => ({
  matchKey: 'bookmaker-event|polymarket-market|MATCH_WINNER',
  eventId: 'bookmaker-event',
  marketId: 'polymarket-market',
  status: 'EXECUTABLE',
  bookmaker: { name: 'Mock', odds: 1.8 },
  bestAsk: 0.4,
  vwap: 0.405,
  executableEdge: 0.04,
  potentialProfitRub: 400,
  maxExecutableRub: 10_000,
  bookmakerStakeRub: 5_000,
  polymarketCostUsdc: 62.5,
  ...changes
});

test('opportunity lifecycle tracks new, active, updated, and disappeared states', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  const [created] = repository.syncOpportunities([draft()], 1_000);
  assert.equal(created.lifecycleStatus, 'NEW');
  assert.equal(created.peakEdge, 0.04);
  assert.equal(created.maxExecutableStakeRub, 10_000);

  const [active] = repository.syncOpportunities([draft()], 1_100);
  assert.equal(active.lifecycleStatus, 'ACTIVE');
  assert.equal(active.executableLifetimeMs, 100);

  const [updated] = repository.syncOpportunities([draft({ executableEdge: 0.06, maxExecutableRub: 12_000 })], 1_200);
  assert.equal(updated.lifecycleStatus, 'UPDATED');
  assert.equal(updated.peakEdge, 0.06);
  assert.equal(updated.averageEdge, (0.04 + 0.04 + 0.06) / 3);
  assert.equal(updated.maxExecutableStakeRub, 12_000);
  assert.equal(updated.executableLifetimeMs, 200);

  const [temporarilyStale] = repository.syncOpportunities([], 1_300, { disappearanceGraceMs: 500 });
  assert.equal(temporarilyStale.status, 'STALE');
  assert.equal(temporarilyStale.lifecycleStatus, 'ACTIVE');
  assert.match(temporarilyStale.reason, /fresh source update/i);

  repository.syncOpportunities([], 1_800, { disappearanceGraceMs: 500 });
  assert.equal(repository.listOpportunities().length, 0);
  const [disappeared] = repository.listOpportunities({ includeDisappeared: true });
  assert.equal(disappeared.lifecycleStatus, 'DISAPPEARED');
  assert.equal(disappeared.executableLifetimeMs, 200);
  assert.match(disappeared.reasonDisappeared, /no longer matched/i);

  database.close();
});
