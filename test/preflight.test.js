import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPreflightReport } from '../execution/engine.js';

const execution = {
  paperMode: true, expiresAt: Date.parse('2030-01-01T00:00:00Z'), plannedAmountRub: 7_200,
  bookmaker: { name: 'Pinnacle', outcome: 'Alpha', odds: 2.1, stakeRub: 4_000 },
  polymarket: { outcome: 'Bravo', tokenId: 'token-bravo', maxPrice: 0.4, stakeUsdc: 40 }
};

const opportunity = {
  status: 'EXECUTABLE',
  deployedRub: 7_200, bookmakerStakeRub: 4_000, polymarketCostUsdc: 40, polymarketCostRub: 3_200, polymarketShares: 95,
  startsAt: '2026-09-23T21:00:00.000Z',
  observedTimestamps: { bookmaker: Date.parse('2026-09-23T20:59:29.500Z'), polymarket: Date.parse('2026-09-23T20:59:29.500Z') },
  bookmaker: { name: 'Pinnacle', outcome: 'Alpha', odds: 1.8, url: 'https://pinnacle.example/event' },
  polymarket: { outcome: 'Bravo', tokenId: 'token-bravo' },
  maxConsumedPrice: 0.43,
  executableEdge: 0.04,
  potentialProfitRub: 300,
  quoteAgeMs: 500,
  latencyMs: 200
};

test('preflight reports price, odds, and start-time deterioration', () => {
  const report = buildPreflightReport({
    execution,
    opportunity,
    settings: {
      paperMode: true, bankRub: 100_000, maxBankPerOpportunityRub: 10_000, maxSingleOrderRub: 10_000,
      maxQuoteAgeMs: 1_000,
      maxExecutionLatencyMs: 500,
      preflightMaxPriceDrift: 0.01,
      preflightMaxOddsDrop: 0.05,
      preflightMinLeadMs: 60_000,
      minExecutableEdge: 0.02,
      minPotentialProfitRub: 200
    },
    now: Date.parse('2026-09-23T20:59:30.000Z')
  });

  assert.equal(report.passed, false);
  assert.deepEqual(report.failureCodes.sort(), ['BEFORE_START', 'ODDS_DROP_OK', 'PRICE_DRIFT_OK']);
});

test('preflight rejects missing and malformed facts instead of treating them as zero', () => {
  const report = buildPreflightReport({
    execution,
    opportunity: { ...opportunity, startsAt: undefined, quoteAgeMs: null, maxConsumedPrice: NaN, polymarketCostUsdc: 0 },
    settings: { paperMode: true, bankRub: 100_000, maxBankPerOpportunityRub: 10_000, maxSingleOrderRub: 10_000 },
    now: Date.parse('2026-09-23T20:00:00Z')
  });
  for (const code of ['BEFORE_START', 'QUOTE_FRESH', 'VALID_PRICES', 'PRICE_DRIFT_OK', 'VALID_SIZE']) assert.ok(report.failureCodes.includes(code), code);
});

test('live preflight requires corroboration from an independent odds source', () => {
  const now = Date.parse('2026-09-23T20:00:00Z');
  const liveExecution = { ...execution, paperMode: false, expiresAt: now + 120_000 };
  const liveOpportunity = {
    ...opportunity,
    sourceMode: 'live',
    startsAt: new Date(now + 3_600_000).toISOString(),
    observedTimestamps: { bookmaker: now - 100, polymarket: now - 100 },
    bookmaker: { ...opportunity.bookmaker, odds: execution.bookmaker.odds, verification: { status: 'UNVERIFIED', verified: false } },
    maxConsumedPrice: execution.polymarket.maxPrice,
    quoteAgeMs: 100,
    latencyMs: 100
  };
  const settings = {
    paperMode: false, bankRub: 100_000, maxBankPerOpportunityRub: 10_000, maxSingleOrderRub: 10_000,
    maxQuoteAgeMs: 1_000, maxExecutionLatencyMs: 500, preflightMinLeadMs: 60_000,
    minExecutableEdge: 0.02, minPotentialProfitRub: 200
  };

  const rejected = buildPreflightReport({ execution: liveExecution, opportunity: liveOpportunity, settings, now });
  assert.ok(rejected.failureCodes.includes('INDEPENDENT_ODDS_VERIFIED'));

  const verified = buildPreflightReport({
    execution: liveExecution,
    opportunity: { ...liveOpportunity, bookmaker: { ...liveOpportunity.bookmaker, verification: { status: 'VERIFIED', verified: true } } },
    settings,
    now
  });
  assert.equal(verified.failureCodes.includes('INDEPENDENT_ODDS_VERIFIED'), false);
});
