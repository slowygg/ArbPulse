import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptSnapshot, isPositiveOpportunity, withFreshness } from '../web/realtime.js';

test('older HTTP response cannot overwrite a newer WebSocket snapshot', () => {
  const state = { lastDataAt: 0 };
  assert.equal(acceptSnapshot(state, { generatedAt: 2_000, opportunities: [{ id: 'new' }] }), true);
  assert.equal(acceptSnapshot(state, { generatedAt: 1_000, opportunities: [{ id: 'old' }] }), false);
  assert.equal(state.opportunities[0].id, 'new');
  assert.equal(state.lastDataAt, 2_000);
});

test('actionable cards become stale even if the backend stops sending snapshots', () => {
  const item = { status: 'EXECUTABLE', quoteAgeMs: 100 };
  assert.equal(withFreshness(item, 1_000, 1_000, 1_500).status, 'EXECUTABLE');
  assert.equal(withFreshness(item, 1_000, 1_000, 2_000).status, 'STALE');
  assert.equal(withFreshness(item, 0, 1_000, 1_500).status, 'STALE');
  assert.equal(item.status, 'EXECUTABLE');
});

test('source receipt times take precedence over snapshot time', () => {
  const item = { status: 'EXECUTABLE', quoteAgeMs: 0, observedTimestamps: { bookmaker: 1_000, polymarket: 1_500 } };
  assert.equal(withFreshness(item, 5_000, 1_000, 5_000).status, 'STALE');
});

test('opportunity list excludes zero and negative executable returns', () => {
  assert.equal(isPositiveOpportunity({ status: 'EXECUTABLE', executableEdge: 0.01, potentialProfitRub: 120 }), true);
  assert.equal(isPositiveOpportunity({ status: 'EXECUTABLE', executableEdge: -0.01, potentialProfitRub: -120 }), false);
  assert.equal(isPositiveOpportunity({ status: 'EXECUTABLE', executableEdge: 0, potentialProfitRub: 0 }), false);
  assert.equal(isPositiveOpportunity({ status: 'EXECUTABLE', executableEdge: null, potentialProfitRub: null }), false);
  assert.equal(isPositiveOpportunity({ status: 'UNVERIFIED_MAPPING', rawArbRoiPct: 3.2 }), true);
  assert.equal(isPositiveOpportunity({ status: 'UNVERIFIED_MAPPING', rawArbRoiPct: -1 }), false);
});
