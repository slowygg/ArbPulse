import test from 'node:test';
import assert from 'node:assert/strict';
import { createProofAccumulator, finalizeProofReport, ingestProofEvent, registerPlanCheckpoint, simulateBankSizes } from '../scripts/proof-monetizability-report.js';

const linkedPlan = {
  shadowId: 'SHADOW-TRACE1', planId: 'PLAN-SHADOW-TRACE1', rootPlanId: 'PLAN-SHADOW-TRACE1', originalPlanId: 'PLAN-SHADOW-TRACE1', candidateId: 'C1', T_READY_TO_ACT: 120,
  bookmaker: 'MelBet', fx: 90,
  snapshot: { providerEventId: 'EVT1', homeTeam: 'Alpha', awayTeam: 'Beta', bookmakerOutcomeKey: 'w1',
    bookmakerQuoteEventId: 'Q1', polymarketBookEventId: 'P1', bookmakerQuoteLinkage: 'EXACT', polymarketBookLinkage: 'EXACT',
    preparedIdentity: { orientationVerified: true }, bookmaker: { name: 'MelBet', slug: 'melbet', outcome: 'Alpha', odds: 2, orientationVerified: true, orientationEvidence: 'MANUAL_EVENT_VERIFICATION' },
    polymarket: { outcome: 'Beta', tokenId: 'T2', asks: [{ price: 0.5, shares: 1000 }] }, ages: { bookmaker: 20, polymarket: 30 }, polymarketShares: 100,
    rawArbRoiPct: 5, previewRoiPct: 4,
    guaranteedProfitRub: 70, sourceTimestamps: { bookmaker: 80, polymarket: 70 }, receivedTimestamps: { bookmaker: 90, polymarket: 95 },
    bookmakerMaxStakeRub: 10000, bookmakerStakeStepRub: 1, polymarketCostRub: 100, feesRub: 1,
  }
};

test('proof report joins same-episode READY, exit, plan checkpoints, and independent identity', () => {
  const a = createProofAccumulator(1, 1000);
  ingestProofEvent(a, { seq: 1, eventType: 'SHADOW_EXECUTION', payload: { shadowId: 'SHADOW-TRACE1', planAt: 100, snapshot: { candidateId: 'C1' } } });
  ingestProofEvent(a, { seq: 2, eventType: 'INLINE_VERIFY_RESULT', payload: { shadowId: 'SHADOW-TRACE1', pass: true, T_INLINE_VERIFY_START: 105, T_INLINE_VERIFY_END: 106, shadowToVerifyMs: 6 } });
  ingestProofEvent(a, { seq: 3, eventType: 'READY_TO_ACT', payload: linkedPlan });
  registerPlanCheckpoint(a, 'SHADOW-TRACE1', { elapsedMs: 510, stillValid: true });
  ingestProofEvent(a, { seq: 4, eventType: 'PLAN_INVALIDATED', payload: { planId: 'PLAN-SHADOW-TRACE1', at: 800, reason: 'TTL_EXPIRED' } });
  ingestProofEvent(a, { seq: 5, eventType: 'OPPORTUNITY_EXITED', payload: { traceId: 'TRACE1', at: 900, firstExitReason: 'EDGE_GONE' } });
  const r = finalizeProofReport(a, 1000);
  assert.equal(r.funnel.realShadows, 1);
  assert.equal(r.funnel.inlineVerifyPass, 1);
  assert.equal(r.funnel.readyToAct, 1);
  assert.equal(r.opportunities[0].sameEpisode, true);
  assert.equal(r.opportunities[0].readyLifetimeMs, 680);
  assert.equal(r.opportunities[0].exitReason, 'TTL_EXPIRED');
  assert.equal(r.opportunities[0].captureableAssisted, true);
});

test('a historical READY without its shadow cannot satisfy the proof gate', () => {
  const a = createProofAccumulator(1, 1000);
  a.stopReason = 'DURATION_COMPLETE';
  a.latestHealth = { safety: { paperMode: true, liveTradingEnabled: false, autoExecution: false },
    telegram: { deliveryEnabled: false, telegramInbound: { polling: false }, hardDisabled: true } };
  ingestProofEvent(a, { seq: 1, eventType: 'READY_TO_ACT', payload: linkedPlan });
  const r = finalizeProofReport(a, 1000);
  assert.equal(r.funnel.realShadows, 0);
  assert.equal(r.businessGate.result, 'FAIL');
  assert.equal(r.businessGate.primaryBlocker, 'NO_READY_TO_ACT_CASES');
});

test('small-bank simulation uses the shared arbitrage calculator and reports depth', () => {
  const calls = [];
  const calc = input => { calls.push(input); return { state: 'EXECUTABLE', bookmakerStakeRub: input.bankRub / 2,
    polymarketCostRub: input.bankRub / 2, polymarketCostUsd: 0.5, polymarketShares: 1,
    guaranteedReturnRub: 55, guaranteedProfitRub: 5, previewRoiPct: 5, availableLiquidityUsdc: 100 }; };
  const rows = simulateBankSizes(linkedPlan, { maxQuoteAgeMs: 15000, maxBankPerOpportunityRub: 10000, maxSingleOrderRub: 10000 }, calc);
  assert.deepEqual(rows.map(x => x.capitalRub), [100,250,500,1000]);
  assert.equal(rows.every(x => x.pmDepthSufficient), true);
  assert.equal(calls[0].minPotentialProfitRub, 0);
  assert.equal(calls.length, 4);
});

test('evidence accumulator stops admitting cases at its explicit bound', () => {
  const a = createProofAccumulator(1, 1000);
  a.maxCases = 1;
  ingestProofEvent(a, { seq: 1, eventType: 'SHADOW_EXECUTION', payload: { shadowId: 'SHADOW-T1', planAt: 10, snapshot: {} } });
  ingestProofEvent(a, { seq: 2, eventType: 'SHADOW_EXECUTION', payload: { shadowId: 'SHADOW-T2', planAt: 20, snapshot: {} } });
  assert.equal(a.cases.size, 1);
  assert.equal(a.evidenceTruncated, true);
});

test('proof report keeps original READY time and PM revalidation revisions', () => {
  const a = createProofAccumulator(1, 1000);
  ingestProofEvent(a, { seq: 1, eventType: 'SHADOW_EXECUTION', payload: { shadowId: 'SHADOW-TRACE1', planAt: 100, snapshot: { candidateId: 'C1' } } });
  ingestProofEvent(a, { seq: 2, eventType: 'READY_TO_ACT', payload: { ...linkedPlan, T_READY_TO_ACT: 120, createdAt: 120, originalReadyAt: 120, revisionCount: 1 } });
  ingestProofEvent(a, { seq: 3, eventType: 'READY_REVALIDATED', payload: { shadowId: 'SHADOW-TRACE1', previousPlanId: 'PLAN-SHADOW-TRACE1', planId: 'PLAN-SHADOW-TRACE1-R2', revision: 2, revalidatedAt: 200, oldBookVersion: 'P1', newBookVersion: 'P2' } });
  ingestProofEvent(a, { seq: 4, eventType: 'READY_TO_ACT', payload: { ...linkedPlan, planId: 'PLAN-SHADOW-TRACE1-R2', T_READY_TO_ACT: 200, createdAt: 200, originalReadyAt: 120, revisionCount: 2 } });
  ingestProofEvent(a, { seq: 5, eventType: 'PLAN_INVALIDATED', payload: { planId: 'PLAN-SHADOW-TRACE1-R2', at: 900, reason: 'PM_CHANGED' } });
  const r = finalizeProofReport(a, 1000);
  assert.equal(r.opportunities[0].readyRevisionCount, 2);
  assert.equal(r.opportunities[0].revalidationCount, 1);
  assert.equal(r.opportunities[0].economicReadyLifetimeMs, 780);
  assert.equal(r.opportunities[0].revalidations[0].newBookVersion, 'P2');
});

test('initial READY through R2 and R3 joins one episode and preserves original economic lifetime', () => {
  const a = createProofAccumulator(1, 2000);
  ingestProofEvent(a, { seq: 1, eventType: 'SHADOW_EXECUTION', payload: { shadowId: 'SHADOW-TRACE1', planAt: 100, snapshot: { candidateId: 'C1' } } });
  ingestProofEvent(a, { seq: 2, eventType: 'READY_TO_ACT', payload: { ...linkedPlan, createdAt: 120, originalReadyAt: 120, revisionCount: 1 } });
  for (const [seq, revision, at] of [[3, 2, 200], [5, 3, 300]]) {
    const planId = `PLAN-SHADOW-TRACE1-R${revision}`;
    ingestProofEvent(a, { seq, eventType: 'READY_REVALIDATED', payload: { shadowId: 'SHADOW-TRACE1', rootPlanId: 'PLAN-SHADOW-TRACE1', previousPlanId: revision === 2 ? 'PLAN-SHADOW-TRACE1' : 'PLAN-SHADOW-TRACE1-R2', planId, revision, revalidatedAt: at } });
    ingestProofEvent(a, { seq: seq + 1, eventType: 'READY_TO_ACT', payload: { ...linkedPlan, planId, rootPlanId: 'PLAN-SHADOW-TRACE1', T_READY_TO_ACT: at, createdAt: at, originalReadyAt: 120, revisionCount: revision } });
  }
  registerPlanCheckpoint(a, 'SHADOW-TRACE1', { elapsedMs: 510, stillValid: true });
  ingestProofEvent(a, { seq: 7, eventType: 'PLAN_INVALIDATED', payload: { planId: 'PLAN-SHADOW-TRACE1-R3', rootPlanId: 'PLAN-SHADOW-TRACE1', shadowId: 'SHADOW-TRACE1', at: 900, reason: 'PM_CHANGED' } });
  const r = finalizeProofReport(a, 1000);
  assert.equal(r.opportunities.length, 1);
  assert.equal(r.opportunities[0].readyRevisionCount, 3);
  assert.equal(r.opportunities[0].economicReadyLifetimeMs, 780);
  assert.equal(r.opportunities[0].captureableAssisted, true);
  assert.equal(r.trackingComplete, true);
});

test('legacy cumulative revision IDs join by exact recorded identity without suffix parsing', () => {
  const a = createProofAccumulator(1, 2000);
  ingestProofEvent(a, { seq: 1, eventType: 'SHADOW_EXECUTION', payload: { shadowId: 'SHADOW-TRACE1', planAt: 100, snapshot: { candidateId: 'C1' } } });
  ingestProofEvent(a, { seq: 2, eventType: 'READY_TO_ACT', payload: { ...linkedPlan, createdAt: 120, originalReadyAt: 120 } });
  let previousPlanId = linkedPlan.planId;
  for (let revision = 2; revision <= 12; revision++) {
    const planId = `${previousPlanId}-R${revision}`;
    ingestProofEvent(a, { seq: revision * 2, eventType: 'READY_REVALIDATED', payload: { shadowId: 'SHADOW-TRACE1', previousPlanId, planId, revision, revalidatedAt: 120 + revision } });
    ingestProofEvent(a, { seq: revision * 2 + 1, eventType: 'READY_TO_ACT', payload: { ...linkedPlan, planId, T_READY_TO_ACT: 120 + revision, createdAt: 120 + revision, originalReadyAt: 120, revisionCount: revision } });
    previousPlanId = planId;
  }
  ingestProofEvent(a, { seq: 30, eventType: 'PLAN_INVALIDATED', payload: { planId: previousPlanId, at: 1120, reason: 'TTL_EXPIRED' } });
  const r = finalizeProofReport(a, 1200);
  assert.equal(r.opportunities.length, 1);
  assert.equal(r.opportunities[0].readyRevisionCount, 12);
  assert.equal(r.opportunities[0].readyLifetimeMs, 1000);
  assert.equal(r.trackingComplete, true);
});
