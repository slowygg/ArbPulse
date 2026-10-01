import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateArbitrage } from '../arbitrage/calculator.js';

const input = (overrides = {}) => ({
  bankRub: 2_000,
  odds: 2.5,
  asks: [{ price: 1 / 2.74, shares: 1_000 }],
  bookmakerMaxStakeRub: 10_000,
  bookmakerStakeStepRub: 1,
  maxBankPerOpportunityRub: 10_000,
  maxSingleOrderRub: 10_000,
  usdcRubRate: 80,
  polymarketFeeRate: 0,
  minExecutableEdge: 0,
  minPotentialProfitRub: 0,
  now: 1_000,
  bookmakerTimestamp: 1_000,
  polymarketTimestamp: 1_000,
  receivedTimestamp: 1_000,
  processedTimestamp: 1_000,
  maxQuoteAgeMs: 1_000,
  ...overrides
});

test('sizing preview defaults to 2,000 RUB and fits configured capital', () => {
  const result = calculateArbitrage(input());
  assert.equal(result.workingCapitalRub, 2_000);
  assert.equal(result.sizingPreviewAvailable, true);
  assert.ok(result.totalCapitalRub <= 2_000 + 1e-7);
  assert.ok(Number.isFinite(result.bookmakerStakeRub));
  assert.ok(Number.isFinite(result.polymarketShares));
  assert.ok(Number.isFinite(result.polymarketCostUsd));
  assert.ok(Number.isFinite(result.polymarketCostRub));
});

test('sizing preview respects an explicit working-capital override', () => {
  const result = calculateArbitrage(input({ bankRub: 3_500 }));
  assert.equal(result.workingCapitalRub, 3_500);
  assert.ok(result.totalCapitalRub <= 3_500 + 1e-7);
});

test('two-leg preview keeps outcome profits approximately balanced', () => {
  const result = calculateArbitrage(input());
  assert.ok(Math.abs(result.profitIfBookmakerWinsRub - result.profitIfPolymarketWinsRub) < 0.01);
  assert.equal(result.guaranteedProfitRub, Math.min(result.profitIfBookmakerWinsRub, result.profitIfPolymarketWinsRub));
});

test('missing FX blocks sizing without inventing RUB values', () => {
  const result = calculateArbitrage(input({ usdcRubRate: null }));
  assert.equal(result.sizingPreviewAvailable, false);
  assert.equal(result.previewRoiPct, null);
  assert.equal(result.polymarketCostRub, null);
  assert.match(result.sizingPreviewUnavailableReason, /FX unavailable/i);
});

test('raw theoretical ROI remains distinct from preview ROI', () => {
  const result = calculateArbitrage(input());
  assert.ok(Number.isFinite(result.rawArbRoiPct));
  assert.ok(Number.isFinite(result.previewRoiPct));
  assert.notEqual(result.rawArbRoiPct, result.previewRoiPct);
});

