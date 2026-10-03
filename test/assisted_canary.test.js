import test from 'node:test';
import assert from 'node:assert/strict';
import { AssistedCanaryEngine, ASSISTED_CANARY_LIMITS, PaperCanarySimulationAdapter } from '../execution/assisted_canary.js';
import { settings, publicSettings } from '../config/settings.js';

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
    getProviderHealth: () => health,
    evidenceHealthy: () => overrides.evidenceHealthy ?? true,
    record: (type, payload) => { const event = { eventId: `E-${events.length + 1}`, type, payload }; events.push(event); return event; },
    now: () => now,
    idFactory: (prefix) => `${prefix}-${++id}`,
    simulationAdapter: overrides.simulationAdapter
  });
  return {
    engine, events, trace,
    get snapshot() { return snapshot; },
    setSnapshot(value) { snapshot = value; },
    setVerify(fn) { verify = fn; },
    setHealth(value) { health = value; },
    advance(ms) { now += ms; },
    setReadyRemaining(ms) { trace.readyPlan.expiresAt = now + ms; }
  };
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
  const exposed = publicSettings({ ...settings, liveTradingEnabled: true, autoExecution: true });
  assert.equal(exposed.assistedCanary.enabled, false);
  assert.equal(exposed.assistedCanary.rehearsal, false);
  assert.equal(exposed.assistedCanary.realSubmissionSupported, false);
  assert.equal(exposed.assistedCanary.maxTotalRub, 100);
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
  assert.equal(f.engine.bookAcceptedExact(id).ok, true);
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
  assert.ok(f.events.some((event) => event.type === 'PM_ORDER_RESULT' && event.payload.finalStatus === 'FILLED'));

  assert.throws(() => fixture({ simulationAdapter: { kind: 'REAL_CONNECTOR', execute() {} } }), /PAPER_SIMULATION_ADAPTER_REQUIRED/);
});

test('rehearsal partial and unknown results surface terminal exposure states', () => {
  const partial = fixture({ enabled: false, rehearsalEnabled: true });
  const partialId = preflight(partial); partial.engine.bookAcceptedExact(partialId);
  assert.equal(partial.engine.simulatePmExecution(partialId, 'PARTIAL_FILL').error, 'PM_PARTIAL_FILL');
  assert.equal(partial.engine.status().current.state, 'CANARY_PARTIAL');

  const unknown = fixture({ enabled: false, rehearsalEnabled: true });
  const unknownId = preflight(unknown); unknown.engine.bookAcceptedExact(unknownId);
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
  assert.equal(f.engine.bookAcceptedExact(id).ok, true);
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

test('C different or partial bookmaker acceptance enters explicit unresolved exposure', () => {
  const f = fixture();
  const id = preflight(f);
  const result = f.engine.bookAcceptedDifferent(id, { stakeRub: 30, odds: 2.1 });
  assert.equal(result.error, 'BOOK_ACCEPTED_DIFFERENT');
  assert.equal(f.engine.status().current.state, 'CANARY_PARTIAL');
  assert.equal(f.engine.status().unresolvedExposure.bookmaker.stakeRub, 30);
  assert.equal(f.events.some((event) => event.type === 'CANARY_EXPOSURE'), true);
});

test('D PM price worsening after bookmaker acceptance fails closed with exact exposure', () => {
  const f = fixture();
  const id = preflight(f);
  f.snapshot.polymarket.asks = [{ price: 0.6, shares: 10_000 }];
  f.snapshot.polymarketBookEventId = 'PM-B2';
  const result = f.engine.bookAcceptedExact(id);
  assert.ok(['TOTAL_CAP', 'ROI_OUT_OF_RANGE'].includes(result.error));
  assert.equal(f.engine.status().current.state, 'CANARY_FAIL');
  assert.ok(f.engine.status().unresolvedExposure);
});

test('E PM partial fill is surfaced and never automatically retried', () => {
  const f = fixture();
  const id = preflight(f);
  f.engine.bookAcceptedExact(id);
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
  f.engine.bookAcceptedExact(id);
  const result = f.engine.simulatePmResult(id, { status: 'UNKNOWN', orderId: null });
  assert.equal(result.error, 'PM_STATUS_UNKNOWN');
  assert.equal(f.engine.status().current.state, 'CANARY_FAIL');
  assert.ok(f.events.some((event) => event.type === 'PM_UNKNOWN'));
  assert.equal(f.engine.simulatePmResult(id, { status: 'FILLED' }).error, 'DUPLICATE_PM_SUBMISSION_BLOCKED');
});

test('PM fills without an average price or above the ticket cap fail closed', () => {
  const missing = fixture();
  const missingId = preflight(missing);
  missing.engine.bookAcceptedExact(missingId);
  const missingShares = missing.engine.status().current.pmTicket.requestedShares;
  assert.equal(missing.engine.simulatePmResult(missingId, { status: 'FILLED', filledShares: missingShares }).error, 'PM_STATUS_UNKNOWN');

  const overCap = fixture();
  const overCapId = preflight(overCap);
  overCap.engine.bookAcceptedExact(overCapId);
  const ticket = overCap.engine.status().current.pmTicket;
  assert.equal(overCap.engine.simulatePmResult(overCapId, { status: 'FILLED', filledShares: ticket.requestedShares, averagePrice: ticket.maxPrice + 0.01 }).error, 'PM_PRICE_CAP_EXCEEDED');
});

test('G provider disconnect after bookmaker acceptance enters one-leg recovery', () => {
  const f = fixture();
  const id = preflight(f);
  f.setHealth({ bookmaker: { connected: true, status: 'ONLINE' }, polymarket: { connected: false, status: 'OFFLINE' } });
  assert.equal(f.engine.bookAcceptedExact(id).error, 'PROVIDER_DISCONNECT');
  assert.equal(f.engine.status().current.state, 'CANARY_FAIL');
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
  f.engine.bookAcceptedExact(id);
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
