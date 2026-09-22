import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateArbitrage } from '../arbitrage/calculator.js';
import { calculateVwap } from '../arbitrage/vwap.js';
import { normalizeTeamName } from '../normalization/teams.js';
import { matchEvents } from '../matching/event_matcher.js';

test('VWAP uses every consumed ask level', () => {
  const result = calculateVwap([{ price: 0.4, shares: 20 }, { price: 0.41, shares: 50 }, { price: 0.42, shares: 100 }], 150);
  assert.equal(result.fillable, true);
  assert.equal(result.costUsdc, 62.1);
  assert.ok(Math.abs(result.vwap - 0.414) < 1e-10);
});

test('arbitrage caps, rounds, and recalculates with actual VWAP', () => {
  const result = calculateArbitrage({
    bankRub: 10_000, odds: 1.72, asks: [{ price: 0.3419, shares: 100 }, { price: 0.3431, shares: 100 }],
    bookmakerMaxStakeRub: 10_000, bookmakerStakeStepRub: 10, maxBankPerOpportunityRub: 10_000, maxSingleOrderRub: 10_000,
    usdcRubRate: 80, polymarketFeeRate: 0.002, minExecutableEdge: 0.02, minPotentialProfitRub: 200,
    now: 1000, bookmakerTimestamp: 950, polymarketTimestamp: 960, receivedTimestamp: 990, processedTimestamp: 1000, maxQuoteAgeMs: 1000
  });
  assert.equal(result.bookmakerStakeRub % 10, 0);
  assert.ok(result.vwap >= result.bestAsk);
  assert.ok(result.deployedRub <= 10_000);
  assert.equal(result.state, 'EXECUTABLE');
  assert.ok(result.potentialProfitRub > 200);
});

test('stale quotes cannot be executable', () => {
  const result = calculateArbitrage({
    bankRub: 10_000, odds: 1.72, asks: [{ price: 0.34, shares: 500 }], bookmakerMaxStakeRub: 10_000, bookmakerStakeStepRub: 10,
    maxBankPerOpportunityRub: 10_000, maxSingleOrderRub: 10_000, usdcRubRate: 80, minExecutableEdge: 0, minPotentialProfitRub: 0,
    now: 2_000, bookmakerTimestamp: 500, polymarketTimestamp: 500, receivedTimestamp: 510, processedTimestamp: 550, maxQuoteAgeMs: 1_000
  });
  assert.equal(result.state, 'STALE');
});

test('event aliases match only after normalisation', () => {
  assert.equal(normalizeTeamName('NAVI'), 'natus vincere');
  assert.equal(matchEvents(
    { sport: 'esports', league: 'CS2', homeTeam: 'Team Spirit', awayTeam: 'NAVI', startsAt: '2026-09-22T18:00:00.000Z' },
    { sport: 'esports', league: 'cs2', homeTeam: 'Spirit', awayTeam: 'Natus Vincere', startsAt: '2026-09-22T18:00:00.000Z' }
  ), true);
});
