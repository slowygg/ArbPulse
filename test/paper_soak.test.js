import test from 'node:test';
import assert from 'node:assert/strict';
import { createSoakAggregator, normalizeCandidate, publicSummary, updateAggregator } from '../scripts/paper-soak.mjs';

const health = (overrides = {}) => ({ services: {
  bookmaker: { connected: true, status: 'ONLINE', restRequestsSession: 2, wsFrames: 4, wsOddsDeltas: 1, lastWsUpdateAt: 990 },
  polymarket: { connected: true, status: 'ONLINE', freshBookCount: 3, staleBookCount: 1, lastOrderBookUpdateAt: 995 },
  notifications: { configured: false }
 }, ...overrides });
const funnel = (overrides = {}) => ({ current: { counts: { bookmakerEvents: 2, marketsMatched: 1, bookmakerQuotesFresh: 1, bookmakerQuotesStale: 0, polymarketBooksFresh: 1, matchedPairsFreshBoth: 1, ...overrides } } });
const candidate = (changes = {}) => ({
  id: 'ARB-1', status: 'UNVERIFIED_MAPPING', lifecycleStatus: 'ACTIVE', discipline: 'cs2', phase: 'LIVE', homeTeam: 'Alpha', awayTeam: 'Beta',
  firstSeen: 900, lastSeen: 1_000, lifetimeMs: 100, rawArbRoiPct: 12.5, observedTimestamps: { bookmaker: 990, polymarket: 995 },
  bookmaker: { name: 'PARI', outcome: 'Alpha', odds: 2.1, orientationVerified: false }, polymarket: { outcome: 'Beta' }, availableLiquidityUsdc: 50,
  ...changes
});

test('paper soak deduplicates candidate ids and keeps unverified profit unavailable', () => {
  const summary = createSoakAggregator({ sessionId: 'test', startedAt: 900 });
  updateAggregator(summary, { health: health(), funnel: funnel(), opportunities: [candidate()] }, 1_000);
  updateAggregator(summary, { health: health(), funnel: funnel(), opportunities: [candidate({ lastSeen: 2_000, lifetimeMs: 1_100 })] }, 2_000);
  const safe = publicSummary(summary);
  assert.equal(safe.candidates.totalObservations, 2);
  assert.equal(safe.candidates.uniqueCandidateIds, 1);
  assert.equal(safe.candidates.unverifiedMapping, 2);
  assert.equal(safe.bankroll.verifiedExecutableTrades, 0);
  assert.equal(safe.bankroll.simulatedGuaranteedPnlRub, 0);
  assert.equal(normalizeCandidate(candidate()).guaranteedProfit, null);
});

test('paper soak records verified paper economics separately', () => {
  const summary = createSoakAggregator({ sessionId: 'test', startedAt: 900 });
  updateAggregator(summary, { health: health(), funnel: funnel(), opportunities: [candidate({
    status: 'EXECUTABLE', bookmaker: { name: 'MelBet', outcome: 'Alpha', odds: 2, orientationVerified: true },
    executableGuaranteedProfit: 250, executableGuaranteedRoiPct: 2.5
  })] }, 1_000);
  assert.equal(summary.bankroll.verifiedExecutableTrades, 1);
  assert.equal(summary.bankroll.simulatedGuaranteedPnlRub, 250);
  assert.equal(normalizeCandidate(candidate({ status: 'EXECUTABLE', bookmaker: { orientationVerified: true }, executableGuaranteedProfit: 250 })).guaranteedProfit, 250);
});

test('paper soak tracks downtime without stopping aggregation', () => {
  const summary = createSoakAggregator({ sessionId: 'test', startedAt: 1_000 });
  updateAggregator(summary, { error: 'runtime unavailable', sampleIntervalMs: 100 }, 1_100);
  updateAggregator(summary, { health: health(), funnel: funnel(), opportunities: [], sampleIntervalMs: 100 }, 1_200);
  assert.equal(summary.runtimeErrors, 1);
  assert.equal(summary.downtimePeriods.length, 1);
  assert.equal(summary.downtimePeriods[0].endedAt, 1_200);
  assert.equal(summary.downtimeMs, 100);
});

test('paper soak stores only safe candidate fields', () => {
  const safe = normalizeCandidate(candidate({ privateKey: 'secret', apiToken: 'secret', bookmaker: { name: 'PARI', odds: 2, orientationVerified: false } }));
  assert.equal(Object.hasOwn(safe, 'privateKey'), false);
  assert.equal(Object.hasOwn(safe, 'apiToken'), false);
  assert.equal(safe.orientationVerified, false);
});
