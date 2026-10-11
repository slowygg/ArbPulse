import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistedCanaryEngine, ASSISTED_CANARY_LIMITS, PaperCanarySimulationAdapter } from '../execution/assisted_canary.js';
import { CanaryIntentStore } from '../execution/canary_intent_store.js';
import { settings, publicSettings } from '../config/settings.js';
import { EVENT_TYPES } from '../evidence/schema.js';

function fixture(overrides = {}) {
  let now = 1_000_000;
  let health = {
    bookmaker: { connected: true, status: 'ONLINE', streamNeedsResync: false },
    polymarket: { connected: true, status: 'ONLINE', streamNeedsResync: false }
  };
  let snapshot = {
    providerEventId: '17242111', homeTeam: 'fnatic', awayTeam: 'Alliance',
    preparedIdentity: { providerEventId: '17242111', bookmakerSlug: 'melbet', marketId: 'match-winner', normalizedTeams: { home: 'fnatic', away: 'alliance' } },
    bookmakerMarketId: 'match-winner', bookmakerOutcomeKey: 'w1', bookmakerQuoteEventId: 'BQ-1',
    polymarketEventId: 'PM-E1', polymarketMarketId: 'PM-M1', polymarketBookEventId: 'PM-B1',
    sourceTimestamps: { bookmaker: now - 100, polymarket: now - 100 },
    bookmaker: { name: 'MelBet', slug: 'melbet', outcome: 'fnatic', outcomeKey: 'w1', odds: 2.2, maxStakeRub: 1_000, stakeStepRub: 1,
      sourceTimestamp: now - 100, receivedTimestamp: now - 50, orientationVerified: true, orientationObservationId: 'ORIENT-1' },
    polymarket: { eventId: 'PM-E1', marketId: 'PM-M1', tokenId: 'PM-T2', outcome: 'Alliance', asks: [{ price: 0.5, shares: 10_000 }], sourceTimestamp: now - 100, receivedTimestamp: now - 50 }
  };
  let verify = () => ({ pass: true, snapshot: structuredClone(snapshot) });
  let verifyAccepted = () => ({ pass: true, snapshot: structuredClone(snapshot) });
  let windowEvidence = { pass: true, acknowledgementId: 'WINDOW-1' };
  const events = [];
  const readyPlan = { state: 'READY_TO_ACT', planState: 'READY_TO_ACT', planId: 'PLAN-1', shadowId: 'SHADOW-1', bookmakerOdds: 2.2,
    expiresAt: now + 2_000, snapshot: structuredClone(snapshot) };
  const trace = { planState: 'READY_TO_ACT', readyPlan };
  let id = 0;
  const engine = new AssistedCanaryEngine({
    enabled: overrides.enabled ?? true,
    rehearsalEnabled: overrides.rehearsalEnabled ?? false,
    getSettings: () => ({ ...settings, paperMode: true, liveTradingEnabled: false, autoExecution: false, alertsEnabled: false, alertsHardDisabled: true, usdcRubRate: 100, polymarketFeeRate: 0.002, ...overrides.settings }),
    getTrace: (shadowId) => shadowId === 'SHADOW-1' ? trace : null,
    verifySnapshot: (expected) => verify(expected),
    verifyAcceptedBookmakerSnapshot: (expected) => verifyAccepted(expected),
    getBookmakerWindowEvidence: () => structuredClone(windowEvidence),
    getProviderHealth: () => health,
    evidenceHealthy: () => overrides.evidenceHealthy ?? true,
    record: (type, payload) => { const event = { eventId: `E-${events.length + 1}`, type, payload }; events.push(event); return event; },
    now: () => now,
    idFactory: (prefix) => `${prefix}-${++id}`,
    simulationAdapter: overrides.simulationAdapter,
    realAdapter: overrides.realAdapter,
    intentStore: overrides.intentStore
  });
  return {
    engine, events, trace,
    get snapshot() { return snapshot; },
    setSnapshot(value) { snapshot = value; },
    setVerify(fn) { verify = fn; },
    setAcceptedVerify(fn) { verifyAccepted = fn; },
    setWindowEvidence(value) { windowEvidence = value; },
    setHealth(value) { health = value; },
    advance(ms) { now += ms; },
    setReadyRemaining(ms) { trace.readyPlan.expiresAt = now + ms; },
    now() { return now; }
  };
}

function realFixture(overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'arbpulse-real-canary-'));
  const intentStore = overrides.intentStore ?? new CanaryIntentStore({ file: join(directory, 'intents.jsonl') });
  const calls = { readiness: 0, prepare: 0, submit: 0, networkPost: 0, reconcile: 0 };
  let fixtureState;
  const preSubmitOrderHash = `0x${'11'.repeat(32)}`;
  const prepared = {
    preSubmitOrderHash,
    signedOrder: { salt: '1', maker: '0x0000000000000000000000000000000000000001', signer: '0x0000000000000000000000000000000000000001',
      tokenId: '1', makerAmount: '1000000', takerAmount: '2000000', side: 'BUY', signatureType: 0, timestamp: '1',
      metadata: `0x${'00'.repeat(32)}`, builder: `0x${'00'.repeat(32)}`, orderType: 'FAK', signature: '0xsigned' },
    orderHashPayload: { domain: { name: 'Polymarket CTF Exchange', version: '2', chainId: 137, verifyingContract: '0x0000000000000000000000000000000000000002' },
      primaryType: 'Order', types: { Order: [] }, message: {} },
    protocolVersion: '2', chainId: 137, exchange: '0x0000000000000000000000000000000000000002',
    maker: '0x0000000000000000000000000000000000000001', signer: '0x0000000000000000000000000000000000000001',
    makerAmount: '1000000', takerAmount: '2000000', salt: '1', timestamp: '1', signatureType: 0
  };
  const adapter = overrides.realAdapter ?? {
    capabilities: () => ({ submissionSupported: true, reconciliationReady: true }),
    readiness: async () => {
      calls.readiness++;
      return overrides.readiness ?? {
        ready: true, credentialsReady: true, walletReady: true, balanceReady: true,
        allowanceReady: true, submissionSupported: true, reconciliationReady: true, blocker: null
      };
    },
    prepare: async () => {
      calls.prepare++;
      return structuredClone(overrides.prepared ?? prepared);
    },
    submit: async ({ intent, ticket, beforePost }) => {
      calls.submit++;
      overrides.onBeforePost?.(fixtureState);
      const check = beforePost?.() ?? { pass: false, reason: 'PRE_SUBMIT_GUARD_REQUIRED' };
      if (!check.pass) return { status: 'NOT_SUBMITTED', reason: check.reason, postAttempted: false };
      calls.networkPost++;
      if (overrides.onSubmit) return overrides.onSubmit({ intent, ticket, intentStore });
      return overrides.submitResult ?? {
        status: 'FILLED', orderId: preSubmitOrderHash, tradeIds: ['TRADE-1'],
        filledShares: ticket.requestedShares, remainingShares: 0,
        averageFillPrice: ticket.vwap, actualSpendUsd: ticket.costUsd
      };
    },
    reconcile: async (intent) => {
      calls.reconcile++;
      return typeof overrides.reconcileResult === 'function' ? overrides.reconcileResult(intent)
        : overrides.reconcileResult ?? { status: 'UNKNOWN', reason: 'NOT_RECONCILED', orderId: intent.orderId ?? null };
    }
  };
  const f = fixture({
    enabled: true,
    realAdapter: adapter,
    intentStore,
    settings: {
      paperMode: false,
      liveTradingEnabled: true,
      autoExecution: false,
      realPolymarketCanaryEnabled: true
    }
  });
  fixtureState = f;
  return { ...f, directory, intentStore, adapter, calls, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

function readyRealFlow(f) {
  const canaryId = preflight(f);
  assert.equal(accept(f, canaryId).ok, true);
  assert.equal(f.engine.status().current.state, 'PM_REVALIDATED');
  return { canaryId, ticket: f.engine.status().current.pmTicket };
}

const confirmedTicket = (ticket) => ({
  ticketId: ticket.ticketId,
  confirmationDigest: ticket.confirmationDigest,
  operatorConfirmed: true
});

function accept(f, id, overrides = {}) {
  const plan = f.engine.status().current.plan;
  return f.engine.bookAccepted(id, {
    actualStake: overrides.actualStake ?? plan.bookmakerStakeRub,
    actualOdds: overrides.actualOdds ?? plan.bookmakerOdds
  });
}

function preflight(f) {
  const result = f.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 });
  assert.equal(result.ok, true, result.error);
  assert.equal(f.engine.status().current.state, 'BOOK_PENDING');
  return f.engine.status().current.canaryId;
}

test('assisted canary is independently disabled by default and exposes immutable limits', () => {
  assert.equal(settings.assistedCanaryEnabled, false);
  assert.equal(settings.assistedCanaryRehearsal, false);
  assert.equal(settings.realPolymarketCanaryEnabled, false);
  const exposed = publicSettings({ ...settings, liveTradingEnabled: true, autoExecution: true });
  assert.equal(exposed.assistedCanary.enabled, false);
  assert.equal(exposed.assistedCanary.rehearsal, false);
  assert.equal(exposed.assistedCanary.realSubmissionSupported, false);
  assert.equal(exposed.assistedCanary.realPolymarketGateEnabled, false);
  assert.equal(exposed.assistedCanary.maxTotalRub, 100);
  assert.equal(EVENT_TYPES.has('BOOK_ACCEPTED_REPORTED'), true);
  assert.equal(EVENT_TYPES.has('HEDGE_RECALCULATED'), true);
  const f = fixture({ enabled: false });
  assert.equal(f.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'ASSISTED_CANARY_DISABLED_OR_UNSAFE');
});

test('A-E rehearsal admission is separate and requires every PAPER safety gate', () => {
  const off = fixture({ enabled: false, rehearsalEnabled: false });
  assert.equal(off.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'ASSISTED_CANARY_DISABLED_OR_UNSAFE');

  const admitted = fixture({ enabled: false, rehearsalEnabled: true });
  assert.equal(admitted.engine.status().enabled, false);
  assert.equal(admitted.engine.status().rehearsalArmed, true);
  assert.equal(preflight(admitted), admitted.engine.status().current.canaryId);
  assert.equal(admitted.events[0].payload.rehearsal, true);

  for (const unsafe of [
    { paperMode: false },
    { liveTradingEnabled: true },
    { autoExecution: true },
    { alertsHardDisabled: false },
    { alertsEnabled: true }
  ]) {
    const f = fixture({ enabled: false, rehearsalEnabled: true, settings: unsafe });
    assert.equal(f.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'REHEARSAL_DISABLED_OR_UNSAFE');
  }
});

test('F-H rehearsal simulation adapter reaches full fill without any real connector', () => {
  let simulationCalls = 0;
  const adapter = new PaperCanarySimulationAdapter();
  const execute = adapter.execute.bind(adapter);
  adapter.execute = (...args) => { simulationCalls++; return execute(...args); };
  const f = fixture({ enabled: false, rehearsalEnabled: true, simulationAdapter: adapter });
  const id = preflight(f);
  assert.equal(accept(f, id).ok, true);
  assert.equal(f.engine.simulatePmExecution(id, 'FULL_FILL').ok, true);
  assert.equal(f.engine.status().current.state, 'SETTLEMENT_PENDING');
  assert.equal(simulationCalls, 1);
  assert.equal(f.engine.status().current.realOrders, 0);
  assert.ok(f.events.every((event) => event.payload.rehearsal === true));
  assert.ok(f.events.every((event) => event.payload.effectLayer === 'PAPER_SIMULATION'));
  assert.ok(Number.isFinite(f.engine.status().current.timings.readyAt));
  assert.ok(Number.isFinite(f.engine.status().current.timings.preflightAt));
  assert.ok(Number.isFinite(f.engine.status().current.timings.operatorClickAt));
  assert.ok(Number.isFinite(f.engine.status().current.timings.pmRevalidationLatencyMs));
  assert.equal(f.engine.status().current.acceptedBookmaker.synthetic, true);
  assert.equal(f.engine.status().current.acceptedBookmaker.paperSimulationOnly, true);
  assert.ok(Number.isFinite(f.engine.status().current.timings.bookAcceptedMonotonicAt));
  assert.ok(Number.isFinite(f.engine.status().current.timings.pmTicketCreatedMonotonicAt));
  assert.ok(Number.isFinite(f.engine.status().current.timings.paperHedgeConfirmedMonotonicAt));
  assert.ok(Number.isFinite(f.engine.status().current.timings.paperPmFillMonotonicAt));
  assert.ok(f.events.some((event) => event.type === 'PM_ORDER_RESULT' && event.payload.finalStatus === 'FILLED'));

  assert.throws(() => fixture({ simulationAdapter: { kind: 'REAL_CONNECTOR', execute() {} } }), /PAPER_SIMULATION_ADAPTER_REQUIRED/);
});

test('rehearsal partial and unknown results surface terminal exposure states', () => {
  const partial = fixture({ enabled: false, rehearsalEnabled: true });
  const partialId = preflight(partial); accept(partial, partialId);
  assert.equal(partial.engine.simulatePmExecution(partialId, 'PARTIAL_FILL').error, 'PM_PARTIAL_FILL');
  assert.equal(partial.engine.status().current.state, 'CANARY_PARTIAL');

  const unknown = fixture({ enabled: false, rehearsalEnabled: true });
  const unknownId = preflight(unknown); accept(unknown, unknownId);
  assert.equal(unknown.engine.simulatePmExecution(unknownId, 'UNKNOWN').error, 'PM_STATUS_UNKNOWN');
  assert.equal(unknown.engine.status().current.state, 'CANARY_FAIL');
  assert.equal(unknown.engine.status().current.realOrders, 0);
});

test('A exact bookmaker acceptance reaches PAPER PM fill and settlement pending', () => {
  const f = fixture();
  const id = preflight(f);
  const planned = f.engine.status().current.plan;
  assert.ok(planned.totalCapitalRub <= 100);
  assert.ok(planned.bookmakerStakeRub <= 70);
  assert.ok(planned.polymarketCostRub + planned.feesRub <= 70);
  assert.ok(planned.executableRoiPct >= 3 && planned.executableRoiPct <= 10);
  assert.ok(planned.guaranteedProfitRub >= 1);
  assert.equal(accept(f, id).ok, true);
  const revalidated = f.engine.status().current;
  assert.equal(revalidated.state, 'PM_REVALIDATED');
  assert.ok(revalidated.pmTicket.remainingTicketMs >= 750);
  assert.equal(f.engine.simulatePmResult(id, { status: 'FILLED', filledShares: revalidated.pmTicket.requestedShares, averagePrice: revalidated.pmTicket.vwap, orderId: 'PAPER-1' }).ok, true);
  assert.equal(f.engine.status().current.state, 'SETTLEMENT_PENDING');
  assert.ok(f.events.some((event) => event.type === 'CANARY_COMPLETE'));
  assert.equal(f.engine.status().current.realOrders, 0);
});

test('B rejected bookmaker aborts before PM intent and consumes the only attempt', () => {
  const f = fixture();
  const id = preflight(f);
  assert.equal(f.engine.bookRejected(id).error, 'BOOKMAKER_REJECTED');
  assert.equal(f.engine.status().current.state, 'CANARY_ABORT');
  assert.equal(f.events.some((event) => event.type === 'PM_ORDER_INTENT'), false);
  assert.equal(f.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'SESSION_ATTEMPT_LIMIT');
});

test('C different bookmaker terms are authoritative and recalculate the hedge', () => {
  const f = fixture();
  const id = preflight(f);
  const result = accept(f, id, { actualStake: 30, actualOdds: 2.25 });
  assert.equal(result.ok, true);
  const current = f.engine.status().current;
  assert.equal(current.state, 'PM_REVALIDATED');
  assert.equal(current.acceptedBookmaker.stakeRub, 30);
  assert.equal(current.acceptedBookmaker.odds, 2.25);
  assert.equal(current.pmTicket.requestedShares, 0.675);
  assert.equal(current.recalculatedHedge.bookmakerStakeRub, 30);
  assert.ok(f.events.some((event) => event.type === 'HEDGE_RECALCULATED'));
});

test('D PM price worsening after bookmaker acceptance fails closed with exact exposure', () => {
  const f = fixture();
  const id = preflight(f);
  f.snapshot.polymarket.asks = [{ price: 0.6, shares: 10_000 }];
  f.snapshot.polymarketBookEventId = 'PM-B2';
  const result = accept(f, id);
  assert.ok(['TOTAL_CAP', 'ROI_OUT_OF_RANGE'].includes(result.error));
  assert.equal(f.engine.status().current.state, 'CANARY_PARTIAL');
  assert.ok(f.engine.status().unresolvedExposure);
});

test('E PM partial fill is surfaced and never automatically retried', () => {
  const f = fixture();
  const id = preflight(f);
  accept(f, id);
  const requested = f.engine.status().current.pmTicket.requestedShares;
  const result = f.engine.simulatePmResult(id, { status: 'PARTIAL', filledShares: requested / 2, averagePrice: 0.5, orderId: 'PAPER-PARTIAL' });
  assert.equal(result.error, 'PM_PARTIAL_FILL');
  assert.equal(f.engine.status().current.state, 'CANARY_PARTIAL');
  assert.equal(f.engine.status().current.orderIntent.automaticRetry, false);
  assert.equal(f.engine.simulatePmResult(id, { status: 'FILLED' }).error, 'DUPLICATE_PM_SUBMISSION_BLOCKED');
});

test('F PM timeout or unknown response is unresolved and duplicate-safe', () => {
  const f = fixture();
  const id = preflight(f);
  accept(f, id);
  const result = f.engine.simulatePmResult(id, { status: 'UNKNOWN', orderId: null });
  assert.equal(result.error, 'PM_STATUS_UNKNOWN');
  assert.equal(f.engine.status().current.state, 'CANARY_FAIL');
  assert.ok(f.events.some((event) => event.type === 'PM_UNKNOWN'));
  assert.equal(f.engine.simulatePmResult(id, { status: 'FILLED' }).error, 'DUPLICATE_PM_SUBMISSION_BLOCKED');
});

test('PM fills without an average price or above the ticket cap fail closed', () => {
  const missing = fixture();
  const missingId = preflight(missing);
  accept(missing, missingId);
  const missingShares = missing.engine.status().current.pmTicket.requestedShares;
  assert.equal(missing.engine.simulatePmResult(missingId, { status: 'FILLED', filledShares: missingShares }).error, 'PM_STATUS_UNKNOWN');

  const overCap = fixture();
  const overCapId = preflight(overCap);
  accept(overCap, overCapId);
  const ticket = overCap.engine.status().current.pmTicket;
  assert.equal(overCap.engine.simulatePmResult(overCapId, { status: 'FILLED', filledShares: ticket.requestedShares, averagePrice: ticket.maxPrice + 0.01 }).error, 'PM_PRICE_CAP_EXCEEDED');
});

test('G provider disconnect after bookmaker acceptance enters one-leg recovery', () => {
  const f = fixture();
  const id = preflight(f);
  f.setHealth({ bookmaker: { connected: true, status: 'ONLINE' }, polymarket: { connected: false, status: 'OFFLINE' } });
  assert.equal(accept(f, id).error, 'PROVIDER_DISCONNECT');
  assert.equal(f.engine.status().current.state, 'CANARY_PARTIAL');
});

test('H stale READY is blocked before money moves', () => {
  const f = fixture();
  f.setReadyRemaining(1_799);
  const result = f.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 });
  assert.equal(result.error, 'READY_VALIDITY_TOO_SHORT');
  assert.equal(f.engine.status().current.state, 'CANARY_ABORT');
  assert.equal(f.events.some((event) => event.type === 'BOOK_ACCEPTED'), false);
});

test('I duplicate PM submission and J second session attempt are blocked', () => {
  const f = fixture();
  const id = preflight(f);
  accept(f, id);
  const shares = f.engine.status().current.pmTicket.requestedShares;
  f.engine.simulatePmResult(id, { status: 'FILLED', filledShares: shares, averagePrice: 0.5 });
  assert.equal(f.engine.simulatePmResult(id, { status: 'FILLED', filledShares: shares }).error, 'DUPLICATE_PM_SUBMISSION_BLOCKED');
  assert.equal(f.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'SESSION_ATTEMPT_LIMIT');
});

test('unsafe live/auto flags, stale sources, missing evidence, and cap pressure fail closed', () => {
  assert.equal(fixture({ settings: { liveTradingEnabled: true } }).engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'ASSISTED_CANARY_DISABLED_OR_UNSAFE');
  assert.equal(fixture({ settings: { autoExecution: true } }).engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'ASSISTED_CANARY_DISABLED_OR_UNSAFE');
  assert.equal(fixture({ evidenceHealthy: false }).engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'CRITICAL_EVIDENCE_UNAVAILABLE');
  const stale = fixture(); stale.advance(3_001); stale.setReadyRemaining(2_000);
  assert.equal(stale.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'SOURCE_STALE');
  const cap = fixture(); cap.snapshot.bookmaker.odds = 1.2; cap.trace.readyPlan.snapshot.bookmaker.odds = 1.2; cap.trace.readyPlan.bookmakerOdds = 1.2;
  assert.notEqual(cap.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 1.2 }).ok, true);
  assert.equal(ASSISTED_CANARY_LIMITS.maxTotalRub, 100);
});

test('accepted bookmaker terms are mandatory and hard caps are enforced after acceptance', () => {
  const missing = fixture();
  const missingId = preflight(missing);
  assert.equal(missing.engine.bookAccepted(missingId, {}).error, 'INVALID_ACCEPTED_STAKE');
  assert.equal(missing.engine.status().current.state, 'CANARY_PARTIAL');

  const invalidOdds = fixture();
  const invalidOddsId = preflight(invalidOdds);
  assert.equal(invalidOdds.engine.bookAccepted(invalidOddsId, { actualStake: 30, actualOdds: 1 }).error, 'INVALID_ACCEPTED_ODDS');

  const overCap = fixture();
  const overCapId = preflight(overCap);
  assert.equal(overCap.engine.bookAccepted(overCapId, { actualStake: 70.01, actualOdds: 2.2 }).error, 'BOOKMAKER_LEG_CAP');
  assert.equal(overCap.engine.status().current.state, 'CANARY_PARTIAL');
});

test('current PM book, not planned PM economics, drives accepted-leg recalculation', () => {
  const f = fixture();
  const id = preflight(f);
  f.snapshot.polymarket.asks = [{ price: 0.52, shares: 10_000 }];
  f.snapshot.polymarketBookEventId = 'PM-B2';
  const result = accept(f, id, { actualStake: 30, actualOdds: 2.3 });
  assert.equal(result.ok, true, result.error);
  const current = f.engine.status().current;
  assert.equal(current.state, 'PM_REVALIDATED');
  assert.equal(current.pmTicket.vwap, 0.52);
  assert.equal(current.pmTicket.polymarketBookVersion, 'PM-B2');
  assert.notEqual(current.pmTicket.costRub, current.plan.polymarketCostRub);
});

test('post-acceptance PM freshness, depth, ROI and profit failures retain unresolved exposure', () => {
  const stale = fixture();
  const staleId = preflight(stale);
  stale.advance(3_001);
  stale.setReadyRemaining(2_000);
  assert.equal(accept(stale, staleId).error, 'PM_SOURCE_STALE');

  const depth = fixture();
  const depthId = preflight(depth);
  depth.snapshot.polymarket.asks = [{ price: 0.5, shares: 0.8 }];
  assert.equal(accept(depth, depthId, { actualStake: 30, actualOdds: 2.1 }).error, 'DEPTH_BELOW_2X');

  const roi = fixture();
  const roiId = preflight(roi);
  assert.equal(accept(roi, roiId, { actualStake: 30, actualOdds: 2.05 }).error, 'ROI_OUT_OF_RANGE');

  const profit = fixture();
  const profitId = preflight(profit);
  assert.equal(accept(profit, profitId, { actualStake: 1, actualOdds: 2.2 }).error, 'PROFIT_BELOW_ONE_RUB');

  for (const item of [stale, depth, roi, profit]) {
    assert.ok(item.engine.status().unresolvedExposure);
    assert.equal(item.engine.status().current.realOrders, 0);
  }
});

test('post-acceptance identity and bookmaker-window changes fail closed', () => {
  const identity = fixture();
  const identityId = preflight(identity);
  identity.snapshot.polymarket.tokenId = 'PM-OTHER';
  assert.equal(accept(identity, identityId).error, 'HEDGE_IDENTITY_CHANGED');

  const window = fixture();
  const windowId = preflight(window);
  window.setWindowEvidence({ pass: true, acknowledgementId: 'WINDOW-CHANGED' });
  assert.equal(accept(window, windowId).error, 'BOOKMAKER_WINDOW_IDENTITY_CHANGED');
});

test('accepted terms can continue only once and real PM submission remains impossible', () => {
  const f = fixture({ enabled: false, rehearsalEnabled: true });
  const id = preflight(f);
  assert.equal(accept(f, id).ok, true);
  assert.equal(accept(f, id).error, 'INVALID_STATE');
  assert.equal(f.engine.status().paperSimulationOnly, true);
  assert.equal(f.engine.status().realSubmissionSupported, false);
  assert.equal(f.engine.status().current.realOrders, 0);
});

test('expired PM ticket cannot continue to even a simulated submission', () => {
  const f = fixture({ enabled: false, rehearsalEnabled: true });
  const id = preflight(f);
  assert.equal(accept(f, id).ok, true);
  const remaining = f.engine.status().current.pmTicket.expiresAt - 1_000_000;
  f.advance(remaining + 1);
  assert.equal(f.engine.simulatePmExecution(id, 'FULL_FILL').error, 'TICKET_EXPIRED');
  assert.equal(f.engine.status().current.state, 'CANARY_FAIL');
  assert.equal(f.engine.status().current.realOrders, 0);
});

test('real PM submission is impossible in PAPER mode even when the real gate is true', async () => {
  const f = realFixture();
  try {
    const paper = fixture({
      enabled: true,
      realAdapter: f.adapter,
      intentStore: f.intentStore,
      settings: { paperMode: true, liveTradingEnabled: false, autoExecution: false, realPolymarketCanaryEnabled: true }
    });
    const canaryId = preflight(paper);
    accept(paper, canaryId);
    const ticketId = paper.engine.status().current.pmTicket.ticketId;
    const result = await paper.engine.confirmRealPmHedge(canaryId, { ticketId, operatorConfirmed: true });
    assert.equal(result.error, 'REAL_PM_CANARY_DISARMED');
    assert.equal(f.calls.submit, 0);
  } finally { f.cleanup(); }
});

test('real PM gate, assisted canary gate, and auto-execution gate independently fail closed', () => {
  const variants = [
    { settings: { paperMode: false, liveTradingEnabled: true, realPolymarketCanaryEnabled: false, autoExecution: false } },
    { enabled: false, settings: { paperMode: false, liveTradingEnabled: true, realPolymarketCanaryEnabled: true, autoExecution: false } },
    { settings: { paperMode: false, liveTradingEnabled: true, realPolymarketCanaryEnabled: true, autoExecution: true } }
  ];
  for (const variant of variants) {
    const f = realFixture();
    try {
      f.engine.enabled = variant.enabled ?? true;
      const base = f.engine.getSettings;
      f.engine.getSettings = () => ({ ...base(), ...variant.settings });
      assert.notEqual(f.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).ok, true);
      assert.equal(f.calls.submit, 0);
    } finally { f.cleanup(); }
  }
});

test('credentials, wallet identity, balance, and allowance readiness each block real PM submission', async () => {
  const cases = [
    ['credentialsReady', 'CREDENTIALS'], ['walletReady', 'WALLET'],
    ['balanceReady', 'BALANCE'], ['allowanceReady', 'ALLOWANCE']
  ];
  for (const [field, label] of cases) {
    const readiness = { ready: false, credentialsReady: true, walletReady: true, balanceReady: true, allowanceReady: true,
      submissionSupported: true, reconciliationReady: true, blocker: `MISSING_${label}` };
    readiness[field] = false;
    const f = realFixture({ readiness });
    try {
      const { canaryId, ticket } = readyRealFlow(f);
      const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
      assert.equal(result.error, `MISSING_${label}`);
      assert.equal(f.calls.submit, 0);
    } finally { f.cleanup(); }
  }
});

test('real PM requires PM_REVALIDATED state, an exact live ticket, and separate confirmation', async () => {
  const f = realFixture();
  try {
    const canaryId = preflight(f);
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, { ticketId: 'missing', operatorConfirmed: true })).error, 'PM_REVALIDATED_REQUIRED');
    assert.equal(accept(f, canaryId).ok, true);
    const ticket = f.engine.status().current.pmTicket;
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, { ticketId: ticket.ticketId })).error, 'EXPLICIT_OPERATOR_CONFIRMATION_REQUIRED');
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, { ticketId: 'different', operatorConfirmed: true })).error, 'PM_TICKET_IDENTITY_MISMATCH');
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, { ticketId: ticket.ticketId, operatorConfirmed: true })).error, 'PM_TICKET_ECONOMICS_CONFIRMATION_REQUIRED');
    f.advance(ticket.expiresAt - f.now() + 1);
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket))).error, 'TICKET_EXPIRED');
    assert.equal(f.calls.submit, 0);
  } finally { f.cleanup(); }
});

test('durable intent is fsynced before one exact FAK adapter call and a full fill settles', async () => {
  let submitted;
  const f = realFixture({ onSubmit: ({ intent, ticket, intentStore }) => {
    submitted = { intent, ticket, durable: intentStore.get(intent.intentId),
      durableTail: readFileSync(intentStore.file, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line)).at(-1) };
    return { status: 'FILLED', orderId: 'ORDER-FULL', tradeIds: ['TRADE-FULL'], filledShares: ticket.requestedShares,
      remainingShares: 0, averageFillPrice: ticket.vwap, actualSpendUsd: ticket.costUsd };
  } });
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.ok, true);
    assert.equal(f.calls.prepare, 1);
    assert.equal(f.calls.submit, 1);
    assert.equal(submitted.durable.status, 'SUBMITTING');
    assert.equal(submitted.durableTail.status, 'SUBMITTING');
    assert.equal(submitted.durableTail.preSubmitOrderHash, submitted.intent.preSubmitOrderHash);
    assert.equal(submitted.durable.preSubmitOrderHash, submitted.intent.preSubmitOrderHash);
    assert.deepEqual(submitted.durable.signedOrder, submitted.intent.signedOrder);
    assert.deepEqual(submitted.durable.orderHashPayload, submitted.intent.orderHashPayload);
    assert.equal(submitted.intent.orderType, 'FAK');
    assert.equal(submitted.ticket.tokenId, ticket.tokenId);
    assert.equal(submitted.ticket.requestedShares, ticket.requestedShares);
    assert.equal(submitted.ticket.maxPrice, ticket.maxPrice);
    assert.equal(submitted.ticket.maxSpendUsd, ticket.maxSpendUsd);
    assert.deepEqual(submitted.intent.acceptedBookmaker, f.engine.status().current.acceptedBookmaker);
    assert.equal(f.intentStore.unresolved().length, 0);
    assert.equal(f.engine.status().current.state, 'SETTLEMENT_PENDING');
    assert.equal(f.engine.status().current.realOrders, 1);
    assert.ok(f.events.some((event) => event.type === 'REAL_PM_INTENT_CREATED'));
    assert.ok(f.events.some((event) => event.type === 'REAL_PM_RESULT'));
  } finally { f.cleanup(); }
});

test('signed order payload is omitted from public status and ordinary evidence', async () => {
  const f = realFixture();
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    const statusJson = JSON.stringify(f.engine.status());
    const eventsJson = JSON.stringify(f.events.filter((event) => event.type.startsWith('REAL_PM_')));
    assert.equal(statusJson.includes('signedOrder'), false);
    assert.equal(statusJson.includes('0xsigned'), false);
    assert.equal(eventsJson.includes('signedOrder'), false);
    assert.equal(eventsJson.includes('0xsigned'), false);
  } finally { f.cleanup(); }
});

test('final pre-submit check blocks a changed PM book identity without creating an intent', async () => {
  const f = realFixture();
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    f.snapshot.polymarketBookEventId = 'PM-B-CHANGED';
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.error, 'PM_TICKET_IDENTITY_CHANGED');
    assert.equal(f.calls.submit, 0);
    assert.equal(f.intentStore.status().records, 0);
  } finally { f.cleanup(); }
});

test('real confirmation is bound to the current canary, ticket and exact economics', async () => {
  const f = realFixture();
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    assert.equal((await f.engine.confirmRealPmHedge('another-canary', confirmedTicket(ticket))).error, 'CANARY_NOT_FOUND');
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, { ...confirmedTicket(ticket), confirmationDigest: 'forged' })).error,
      'PM_TICKET_ECONOMICS_CONFIRMATION_REQUIRED');
    f.engine.current.pmTicket.maxPrice += 0.01;
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket))).error, 'PM_TICKET_ECONOMICS_CHANGED');
    assert.equal(f.calls.networkPost, 0);
    assert.equal(f.intentStore.status().records, 0);
  } finally { f.cleanup(); }
});

test('ticket expiry during the durable SUBMITTING fsync prevents any PM POST and survives restart', async () => {
  const f = realFixture();
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const update = f.intentStore.update.bind(f.intentStore);
    f.intentStore.update = (intentId, patch) => {
      const saved = update(intentId, patch);
      if (patch.status === 'SUBMITTING') f.advance(ticket.expiresAt - f.now() + 1);
      return saved;
    };
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.error, 'TICKET_EXPIRED');
    assert.equal(f.calls.submit, 0);
    assert.equal(f.calls.networkPost, 0);
    assert.equal(f.engine.status().current.realOrders, 0);
    assert.equal(f.intentStore.find(canaryId, ticket.ticketId).status, 'SIGNED_NOT_SUBMITTED');
    const reopened = new CanaryIntentStore({ file: f.intentStore.file });
    assert.equal(reopened.unresolved().length, 1);
    const restarted = realFixture({ intentStore: reopened });
    try {
      assert.equal(restarted.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'UNRESOLVED_DURABLE_INTENT');
      assert.equal(restarted.calls.networkPost, 0);
    } finally { restarted.cleanup(); }
  } finally { f.cleanup(); }
});

test('insufficient remaining TTL after durable fsync prevents PM POST', async () => {
  const f = realFixture();
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const update = f.intentStore.update.bind(f.intentStore);
    f.intentStore.update = (intentId, patch) => {
      const saved = update(intentId, patch);
      if (patch.status === 'SUBMITTING') f.advance(ticket.expiresAt - f.now() - ASSISTED_CANARY_LIMITS.minTicketRemainingMs + 1);
      return saved;
    };
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.error, 'TICKET_VALIDITY_TOO_SHORT');
    assert.equal(f.calls.networkPost, 0);
    assert.equal(f.intentStore.find(canaryId, ticket.ticketId).status, 'SIGNED_NOT_SUBMITTED');
  } finally { f.cleanup(); }
});

test('ticket expiry immediately before the mocked network POST remains a known no-submit', async () => {
  const f = realFixture({ onBeforePost: (state) => {
    const expiresAt = state.engine.status().current.pmTicket.expiresAt;
    state.advance(expiresAt - state.now() + 1);
  } });
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.error, 'TICKET_EXPIRED');
    assert.equal(f.calls.submit, 1);
    assert.equal(f.calls.networkPost, 0);
    assert.equal(f.engine.status().current.realOrders, 0);
    assert.equal(f.intentStore.find(canaryId, ticket.ticketId).status, 'SIGNED_NOT_SUBMITTED');
  } finally { f.cleanup(); }
});

test('ticket expiry during the final synchronous verification cannot reach POST', async () => {
  const f = realFixture({ onBeforePost: (state) => {
    const original = state.engine.verifyAcceptedBookmakerSnapshot;
    state.engine.verifyAcceptedBookmakerSnapshot = (...args) => {
      const result = original(...args);
      state.advance(state.engine.current.pmTicket.expiresAt - state.now() + 1);
      return result;
    };
  } });
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.error, 'TICKET_EXPIRED');
    assert.equal(f.calls.networkPost, 0);
    assert.equal(f.intentStore.find(canaryId, ticket.ticketId).status, 'SIGNED_NOT_SUBMITTED');
  } finally { f.cleanup(); }
});

test('partial fill creates unresolved exposure and duplicate confirmation never submits again', async () => {
  const f = realFixture({ onSubmit: ({ ticket }) => ({ status: 'PARTIAL', orderId: 'ORDER-PARTIAL', tradeIds: ['TRADE-PARTIAL'],
    filledShares: ticket.requestedShares / 2, remainingShares: ticket.requestedShares / 2,
    averageFillPrice: ticket.vwap, actualSpendUsd: ticket.costUsd / 2 }) });
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const first = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(first.error, 'PM_PARTIAL_FILL');
    assert.equal(f.intentStore.unresolved().length, 1);
    const duplicate = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.error, 'PM_PARTIAL');
    assert.equal(f.calls.submit, 1);
  } finally { f.cleanup(); }
});

test('rejected FAK is terminal and duplicate confirmation never retries it', async () => {
  const f = realFixture({ submitResult: { status: 'REJECTED', reason: 'NO_MATCH', orderId: null, tradeIds: [], filledShares: 0, remainingShares: 1, averageFillPrice: null, actualSpendUsd: 0 } });
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket))).error, 'PM_REJECTED');
    assert.equal(f.intentStore.unresolved().length, 0);
    assert.equal((await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket))).duplicate, true);
    assert.equal(f.calls.submit, 1);
  } finally { f.cleanup(); }
});

test('timeout with an order id reconciles once and never blindly resubmits', async () => {
  const f = realFixture({
    submitResult: { status: 'UNKNOWN', reason: 'TIMEOUT', orderId: 'ORDER-TIMEOUT', filledShares: 0, actualSpendUsd: null },
    reconcileResult: (intent) => ({ status: 'FILLED', orderId: 'ORDER-TIMEOUT', tradeIds: ['TRADE-LATE'], filledShares: intent.expectedShares,
      remainingShares: 0, averageFillPrice: 0.5, actualSpendUsd: intent.expectedShares * 0.5 })
  });
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.ok, true);
    assert.equal(f.calls.submit, 1);
    assert.equal(f.calls.reconcile, 1);
    assert.equal(f.intentStore.unresolved().length, 0);
  } finally { f.cleanup(); }
});

test('timeout always retains the pre-submit hash; restart reconciles it without another submit', async () => {
  const f = realFixture({ submitResult: { status: 'UNKNOWN', reason: 'TIMEOUT', orderId: null, filledShares: 0, actualSpendUsd: null } });
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.error, 'PM_STATUS_UNKNOWN');
    assert.equal(f.calls.submit, 1);
    assert.equal(f.calls.reconcile, 1);
    assert.equal(f.intentStore.unresolved().length, 1);
    assert.match(f.intentStore.unresolved()[0].orderId, /^0x[0-9a-f]{64}$/);
    const restartedStore = new CanaryIntentStore({ file: f.intentStore.file });
    assert.equal(restartedStore.unresolved().length, 1);
    const restarted = realFixture({ intentStore: restartedStore });
    try {
      assert.equal(restarted.engine.status().realPmHedge.blocker, 'UNRESOLVED_DURABLE_INTENT');
      assert.equal(restarted.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).error, 'UNRESOLVED_DURABLE_INTENT');
      const recovery = await restarted.engine.reconcileUnresolvedIntents();
      assert.equal(recovery.checked, 1);
      assert.equal(restarted.calls.reconcile, 1);
      assert.equal(restarted.calls.submit, 0);
    } finally { restarted.cleanup(); }
  } finally { f.cleanup(); }
});

test('provider fill outside the exact ticket remains unresolved and fail-closed', async () => {
  const f = realFixture({ onSubmit: ({ ticket }) => ({ status: 'FILLED', orderId: 'ORDER-OVER', tradeIds: ['TRADE-OVER'],
    filledShares: ticket.requestedShares, remainingShares: 0, averageFillPrice: ticket.maxPrice + 0.01,
    actualSpendUsd: ticket.maxSpendUsd + 0.01 }) });
  try {
    const { canaryId, ticket } = readyRealFlow(f);
    const result = await f.engine.confirmRealPmHedge(canaryId, confirmedTicket(ticket));
    assert.equal(result.error, 'PM_FILL_OUTSIDE_TICKET');
    assert.equal(f.intentStore.unresolved()[0].status, 'VIOLATION');
    assert.equal(f.calls.submit, 1);
  } finally { f.cleanup(); }
});

test('real PM evidence types are schema-approved while legacy automatic execution remains gated', () => {
  for (const type of ['REAL_PM_INTENT_CREATED', 'REAL_PM_SUBMITTING', 'REAL_PM_RESULT', 'REAL_PM_RECONCILED']) {
    assert.equal(EVENT_TYPES.has(type), true);
  }
  const f = realFixture();
  try {
    const base = f.engine.getSettings;
    f.engine.getSettings = () => ({ ...base(), autoExecution: true });
    assert.equal(f.engine.status().realPmHedge.configured, false);
    assert.equal(f.engine.preflight({ shadowId: 'SHADOW-1', displayedOdds: 2.2 }).ok, false);
    assert.equal(f.calls.submit, 0);
  } finally { f.cleanup(); }
});
