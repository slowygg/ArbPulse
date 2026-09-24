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
  assert.equal(result.maxConsumedPrice, 0.3431);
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

test('implausibly large edges require independent verification', () => {
  const result = calculateArbitrage({
    bankRub: 10_000, odds: 3.8, asks: [{ price: 0.26, shares: 1_000 }], bookmakerMaxStakeRub: 10_000, bookmakerStakeStepRub: 10,
    maxBankPerOpportunityRub: 10_000, maxSingleOrderRub: 10_000, usdcRubRate: 80, minExecutableEdge: 0.02, maxExecutableEdge: 0.2,
    minPotentialProfitRub: 200, now: 2_000, bookmakerTimestamp: 1_990, polymarketTimestamp: 1_990, receivedTimestamp: 1_995,
    processedTimestamp: 2_000, maxQuoteAgeMs: 1_000
  });
  assert.equal(result.state, 'SUSPICIOUS');
  assert.match(result.reason, /independent source verification/i);
});

test('event aliases match only after normalisation', () => {
  assert.equal(normalizeTeamName('NAVI'), 'natus vincere');
  assert.equal(matchEvents(
    { sport: 'esports', league: 'CS2', homeTeam: 'Team Spirit', awayTeam: 'NAVI', startsAt: '2026-09-22T18:00:00.000Z' },
    { sport: 'esports', league: 'cs2', homeTeam: 'Spirit', awayTeam: 'Natus Vincere', startsAt: '2026-09-22T18:00:00.000Z' }
  ), true);
});

test('the same organisation in different esports is not the same event', () => {
  const event = { sport: 'esports', homeTeam: 'Spirit', awayTeam: 'NAVI', startsAt: '2026-09-23T18:00:00Z' };
  assert.equal(matchEvents({ ...event, league: 'CS2' }, { ...event, league: 'Dota 2' }), false);
  assert.equal(matchEvents({ ...event, sourceName: 'OddsPapi', sportId: 17, league: 'ESL Pro League' }, { ...event, league: 'Dota 2' }), false);
  assert.equal(matchEvents({ ...event, homeTeam: '', awayTeam: '' }, { ...event, homeTeam: '', awayTeam: '' }), false);
});

test('event matching infers esports from a Polymarket league when sport is unknown', () => {
  assert.equal(matchEvents(
    { sport: 'esports', league: 'CS2', homeTeam: 'Team Spirit', awayTeam: 'NAVI', startsAt: '2026-09-23T18:00:00.000Z' },
    { sport: 'unknown', league: 'Counter-Strike', homeTeam: 'Spirit', awayTeam: 'Natus Vincere', startsAt: '2026-09-23T20:00:00.000Z' }
  ), true);
});

test('event matching rejects same-team rematches outside a two-hour window', () => {
  const event = { sport: 'esports', league: 'CS2', homeTeam: 'Spirit', awayTeam: 'NAVI', startsAt: '2026-09-23T18:00:00.000Z' };
  assert.equal(matchEvents(event, { ...event, startsAt: '2026-09-23T20:00:01.000Z' }), false);
});

test('event matching treats a generic Team prefix as optional', () => {
  assert.equal(matchEvents(
    { sport: 'esports', league: 'European Pro League', homeTeam: 'Team Quazar', awayTeam: 'Misa eSports', startsAt: '2026-09-23T08:00:00.000Z' },
    { sport: 'unknown', league: 'Counter-Strike', homeTeam: 'QUAZAR', awayTeam: 'Misa Esports', startsAt: '2026-09-23T08:00:00.000Z' }
  ), true);
});

test('event matching ignores generic esports organisation suffixes', () => {
  assert.equal(matchEvents(
    { sport: 'esports', league: 'CS2', homeTeam: 'Turma Do Pagode', awayTeam: 'Bounty Hunters', startsAt: '2026-09-23T21:00:00.000Z' },
    { sport: 'unknown', league: 'Counter-Strike', homeTeam: 'Bounty Hunters Esports', awayTeam: 'Turma do Pagode', startsAt: '2026-09-23T21:00:00.000Z' }
  ), true);
  assert.equal(matchEvents(
    { sport: 'esports', league: 'CS2', homeTeam: 'Oddik', awayTeam: 'Procyon Team', startsAt: '2026-09-23T21:00:00.000Z' },
    { sport: 'unknown', league: 'Counter-Strike', homeTeam: 'ODDIK', awayTeam: 'Procyon Gaming', startsAt: '2026-09-23T21:00:00.000Z' }
  ), true);
});
