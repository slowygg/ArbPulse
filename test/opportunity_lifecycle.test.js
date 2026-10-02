import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';

const draft = (changes = {}) => ({
  matchKey: 'bookmaker-event|polymarket-market|MATCH_WINNER',
  eventId: 'bookmaker-event',
  marketId: 'polymarket-market',
  status: 'EXECUTABLE',
  sourceMode: 'live',
  bookmaker: { name: 'Mock', odds: 1.8 },
  bestAsk: 0.4,
  vwap: 0.405,
  executableEdge: 0.04,
  rawArbRoiPct: 0.055,
  potentialProfitRub: 400,
  maxExecutableRub: 10_000,
  bookmakerStakeRub: 5_000,
  polymarketCostUsdc: 62.5,
  ...changes
});

test('source snapshot batch is atomic and a rolled-back snapshot is retryable', () => {
  const db = openDatabase(':memory:'); const r = new Repository(db);
  const good = { id: 'Q1', sourceTimestamp: 100, receivedTimestamp: 110, odds: 2 };
  const bad = { id: 'Q2' }; bad.cycle = bad;
  assert.throws(() => r.recordSourceSnapshots([good, bad], []));
  assert.equal(db.prepare('SELECT count(*) AS n FROM quotes').get().n, 0);
  assert.equal(db.isTransaction, false);
  r.recordSourceSnapshots([good], []); r.recordSourceSnapshots([good], []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM quotes').get().n, 1);
  db.close();
});

test('recent history query excludes old snapshots without deleting evidence', () => {
  const db = openDatabase(':memory:'); const r = new Repository(db);
  r.syncOpportunities([draft()], 1000);
  r.syncOpportunities([draft({ matchKey: 'new' })], 40000);
  const all = r.listOpportunities({ includeDisappeared: true });
  const recent = r.listOpportunities({ includeDisappeared: true, seenSince: 10000 });
  assert.equal(all.length, 2); assert.equal(recent.length, 1); assert.equal(recent[0].matchKey, 'new');
  assert.equal(r.listOpportunityQuality().stats.observed, 2);
  db.close();
});

test('opportunity lifecycle tracks new, active, updated, and disappeared states', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  const [created] = repository.syncOpportunities([draft()], 1_000);
  assert.equal(created.lifecycleStatus, 'NEW');
  assert.equal(created.peakEdge, 0.04);
  assert.equal(created.maxExecutableStakeRub, 10_000);
  assert.equal(created.everExecutable, true);
  assert.equal(created.peakPotentialProfitRub, 400);
  assert.equal(created.currentRawEdgePct, 0.055);
  assert.equal(created.peakRawEdgePct, 0.055);

  const [active] = repository.syncOpportunities([draft()], 1_100);
  assert.equal(active.lifecycleStatus, 'ACTIVE');
  assert.equal(active.executableLifetimeMs, 100);

  const [updated] = repository.syncOpportunities([draft({ executableEdge: 0.06, maxExecutableRub: 12_000 })], 1_200);
  assert.equal(updated.lifecycleStatus, 'UPDATED');
  assert.equal(updated.peakEdge, 0.06);
  assert.equal(updated.averageEdge, (0.04 + 0.04 + 0.06) / 3);
  assert.equal(updated.maxExecutableStakeRub, 12_000);
  assert.equal(updated.executableLifetimeMs, 200);
  assert.equal(updated.peakRawEdgePct, 0.055);

  const [temporarilyStale] = repository.syncOpportunities([], 1_300, { disappearanceGraceMs: 500 });
  assert.equal(temporarilyStale.status, 'STALE');
  assert.equal(temporarilyStale.lifecycleStatus, 'ACTIVE');
  assert.match(temporarilyStale.reason, /fresh source update/i);
  assert.equal(repository.listOpportunities().length, 0);
  assert.equal(repository.listOpportunities({ includeStale: true }).length, 1);

  repository.syncOpportunities([], 1_800, { disappearanceGraceMs: 500 });
  assert.equal(repository.listOpportunities().length, 0);
  const [disappeared] = repository.listOpportunities({ includeDisappeared: true });
  assert.equal(disappeared.lifecycleStatus, 'DISAPPEARED');
  assert.equal(disappeared.executableLifetimeMs, 200);
  assert.match(disappeared.reasonDisappeared, /no longer matched/i);

  const quality = repository.listOpportunityQuality();
  assert.equal(quality.stats.observed, 1);
  assert.equal(quality.stats.everExecutable, 1);
  assert.equal(quality.stats.fleeting, 1);
  assert.equal(quality.records[0].qualityOutcome, 'FLEETING');
  assert.equal(quality.records[0].estimatedPnlRub, 400);

  database.close();
});

test('unobserved outages and disappeared periods never add executable lifetime', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const [first] = repository.syncOpportunities([draft()], 1_000);
  repository.syncOpportunities([draft()], 2_000);
  repository.syncOpportunities([draft()], 100_000);
  assert.equal(repository.getOpportunity(first.id).executableLifetimeMs, 1_000);
  repository.syncOpportunities([], 200_000);
  assert.equal(repository.getOpportunity(first.id).executableLifetimeMs, 1_000);
  repository.syncOpportunities([draft()], 300_000);
  assert.equal(repository.getOpportunity(first.id).executableLifetimeMs, 1_000);
  database.close();
});

test('a disappeared opportunity that reappears starts a new visible lifecycle episode', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const [first] = repository.syncOpportunities([draft()], 1_000);
  repository.syncOpportunities([], 2_000);
  const [reappeared] = repository.syncOpportunities([draft()], 10_000);
  assert.equal(reappeared.id, first.id, 'stable match identity is retained for evidence linkage');
  assert.equal(reappeared.lifecycleStatus, 'NEW');
  assert.equal(reappeared.episodeStartedAt, 10_000);
  assert.equal(reappeared.lifetimeMs, 0, 'the UI must not call separated episodes continuous');
  assert.equal(reappeared.totalObservedLifetimeMs, 9_000);
  database.close();
});

test('demo and legacy records do not count as real actionable windows', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  repository.syncOpportunities([draft({ sourceMode: 'mock' })], 1_000);
  repository.syncOpportunities([draft({ sourceMode: 'mock' })], 5_000);
  repository.syncOpportunities([], 6_000);
  const quality = repository.listOpportunityQuality();
  assert.equal(quality.stats.actionableWindows, 0);
  assert.equal(quality.stats.mockObserved, 1);
  assert.equal(quality.records[0].qualityOutcome, 'DEMO_ONLY');
  assert.equal(quality.records[0].dataOrigin, 'DEMO');
  database.close();
});

test('quality history exposes live paper and unverified legacy origins without guessing', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  repository.syncOpportunities([draft({ matchKey: 'live', sourceMode: 'live' })], 1_000);
  repository.syncOpportunities([draft({ matchKey: 'legacy', sourceMode: undefined })], 1_000);
  const origins = Object.fromEntries(repository.listOpportunityQuality().records.map((item) => [item.id, item.dataOrigin]));
  assert.ok(Object.values(origins).includes('REAL_PAPER'));
  assert.ok(Object.values(origins).includes('UNVERIFIED_LEGACY'));
  database.close();
});

test('identical cached source records do not grow SQLite on every scan tick', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const quote = { id: 'q', timestamp: 1_000, receivedTimestamp: 1_000, processedTimestamp: 1_005, odds: 2 };
  const book = { id: 'b', timestamp: 1_000, receivedTimestamp: 1_000, asks: [{ price: 0.4, shares: 5 }] };
  repository.recordQuote('test', quote);
  repository.recordQuote('test', { ...quote, processedTimestamp: 2_000 });
  repository.recordOrderBook(book);
  repository.recordOrderBook({ ...book, processedTimestamp: 2_000 });
  assert.equal(database.prepare('SELECT count(*) AS n FROM quotes').get().n, 1);
  assert.equal(database.prepare('SELECT count(*) AS n FROM orderbooks').get().n, 1);
  repository.recordQuote('test', { ...quote, odds: 2.1 });
  assert.equal(database.prepare('SELECT count(*) AS n FROM quotes').get().n, 2);
  database.close();
});
