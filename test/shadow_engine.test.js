import test from 'node:test';
import assert from 'node:assert/strict';
import { ShadowEngine } from '../opportunities/shadow_engine.js';
import { OpportunityDetector } from '../opportunities/detector.js';
import { settings as defaults } from '../config/settings.js';
import { manualVerificationReady } from '../opportunities/manual_verification_ready.js';
import { mapGammaMarket } from '../connectors/polymarket/market_data.js';

function fixture({ verified = true, reverse = false } = {}) {
  let now = 1_000_000;
  const s = { ...defaults, paperMode: true, liveTradingEnabled: false, autoExecution: false, usdcRubRate: 80, minPotentialProfitRub: 50, minOpportunityEdge: 0.03 };
  const base = { sport: 'esports', discipline: 'cs2', league: 'CS2', phase: 'LIVE', startsAt: '2030-01-01T12:00:00Z', homeTeam: 'Alpha', awayTeam: 'Beta', market: 'match winner', sourceTimestamp: now, receivedTimestamp: now };
  let quotes = ['w1', 'w2'].map((k, i) => ({ ...base, id: `api:EVT:match-winner:melbet:${k}`, providerEventId: 'EVT', bookmakerSlug: 'melbet', bookmakerName: 'MelBet', marketId: 'WIN', sourceName: 'API-Sport', providerOutcomeKey: k, outcomeId: k, outcome: ['Alpha', 'Beta'][reverse ? 1 - i : i], orientationVerified: verified, orientationEvidence: verified ? 'MANUAL_EVENT_VERIFICATION' : 'NONE', orientationObservationId: verified ? 'OBS1' : null, requiresIndependentOrientation: !verified, odds: i === 0 ? 2.1 : 1.8, maxStakeRub: 10000, stakeStepRub: 10, quoteEventId: `Q${i}` }));
  const markets = ['Alpha', 'Beta'].map((outcome, i) => ({ ...base, id: `PM:${i}`, eventId: 'PM-EVT', marketId: 'PM-WIN', tokenId: `T${i}`, conditionId: 'COND1', outcome, asks: [{ price: 0.45, shares: 10000 }] }));
  const books = new Map(markets.map((b) => [b.tokenId, { ...b }]));
  const events = [];
  const detector = new OpportunityDetector({ getSettings: () => s, bookmakerConnector: {}, polymarketConnector: {}, repository: null });
  const engine = new ShadowEngine({ getSettings: () => s, getQuotes: () => quotes, getMarkets: () => markets, getBook: (t) => books.get(t), calculateDrafts: (...args) => detector.buildDrafts(...args), now: () => now, emit: (type, payload) => { events.push({ type, payload }); return null; } });
  engine.prepare();
  return { engine, s, quotes, books, markets, events, advance: (ms) => { now += ms; }, now: () => now, setQuotes: (q) => { quotes = q; } };
}

test('PREPARED exists before arbitrage, scoped to bookmaker/event/market/team identity', () => {
  const f = fixture();
  f.quotes.forEach((q) => q.odds = 1.2);
  f.engine.prepare();
  const row = f.engine.report().events[0];
  assert.equal(row.preparationId.startsWith('PREP-'), true);
  assert.equal(row.orientationVerified, true);
  assert.equal(row.oppositeTokens.w1, 'T1');
  assert.equal(row.polymarketEventId, 'PM-EVT');
  assert.equal(row.polymarketMarketId, 'PM-WIN');
  assert.equal(f.engine.report().counts.shadowExecutions, 0);
  const other = f.quotes.map((q) => ({ ...q, providerEventId: 'EVT2', bookmakerSlug: 'pari', orientationVerified: false, orientationEvidence: 'NONE', requiresIndependentOrientation: true }));
  f.setQuotes([...f.quotes, ...other]); f.engine.prepare();
  assert.equal(f.engine.report().events.find((e) => e.bookmakerSlug === 'pari').state, 'MATCHED_UNPREPARED');
});

test('reverse event-specific orientation chooses opposite PM token without transferring mapping', () => {
  const f = fixture({ reverse: true });
  assert.equal(f.engine.report().events[0].oppositeTokens.w1, 'T0');
  f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes, deltaReceivedAt: f.now() });
  const shadow = f.engine.report().traces.find((t) => t.shadow).shadow;
  assert.equal(shadow.snapshot.bookmaker.outcome, 'Beta');
  assert.equal(shadow.snapshot.polymarket.outcome, 'Alpha');
  assert.equal(shadow.snapshot.bookmaker.orientationObservationId, 'OBS1');
});

test('both genuine source triggers calculate in memory, shadow never submits any order', () => {
  const f = fixture();
  f.engine.sourceChanged({ source: 'polymarket', tokenIds: ['T1'], deltaReceivedAt: f.now() });
  f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes, deltaReceivedAt: f.now() });
  const r = f.engine.report();
  assert.equal(r.counts.shadowExecutions, 1);
  assert.equal(r.timings.length, 2);
  assert.equal(r.safety.realOrders, 0);
  const plan = f.engine.prepareOrder(r.traces[0].shadow.shadowId);
  assert.equal(plan.state, 'READY_TO_SUBMIT');
  assert.equal(plan.submitsOrders, false);
  assert.equal(plan.paperOnly, true);
});

test('survival checkpoints use current cached sources and preserve first PM exit before/after', () => {
  const f = fixture();
  f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes, deltaReceivedAt: f.now() });
  f.advance(250); f.engine.tick();
  assert.equal(f.engine.report().traces[0].checkpoints[0].survived, true);
  const b = f.books.get('T1'); b.asks = [{ price: 0.6, shares: 10000 }]; b.sourceTimestamp = f.now(); b.receivedTimestamp = f.now();
  f.engine.sourceChanged({ source: 'polymarket', tokenIds: ['T1'], deltaReceivedAt: f.now() });
  const trace = f.engine.report().traces[0];
  assert.equal(trace.exit.firstExitReason, 'POLYMARKET_PRICE_MOVED');
  assert.equal(trace.exit.before.bestAsk, 0.45);
  assert.equal(trace.exit.after.bestAsk, 0.6);
  f.advance(4750); f.engine.tick();
  assert.equal(f.engine.report().traces[0].checkpoints.length, 6);
  assert.equal(f.engine.prepareOrder(trace.shadow.shadowId).state, 'STALE_REPRICE_REQUIRED');
});

test('historical shadow cannot bypass current stale freshness, and provider times are unchanged', () => {
  const f = fixture();
  f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes, deltaReceivedAt: f.now() });
  const id = f.engine.report().traces[0].shadow.shadowId;
  f.advance(15001); f.engine.tick();
  assert.equal(f.engine.report().traces[0].exit.firstExitReason, 'BOOKMAKER_STALE');
  assert.equal(f.engine.prepareOrder(id).state, 'STALE_REPRICE_REQUIRED');
  assert.equal(f.quotes[0].sourceTimestamp, 1_000_000);
});

test('unverified, suspicious, and unsafe settings never create shadow execution', () => {
  const f = fixture({ verified: false });
  f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes });
  assert.equal(f.engine.report().counts.shadowExecutions, 0);
  const g = fixture(); g.quotes[0].odds = 8;
  g.engine.sourceChanged({ source: 'bookmaker', quotes: g.quotes });
  assert.equal(g.engine.report().counts.shadowExecutions, 0);
  const h = fixture(); h.s.liveTradingEnabled = true;
  h.engine.sourceChanged({ source: 'bookmaker', quotes: h.quotes });
  assert.equal(h.engine.prepareOrder('anything').state, 'PAPER_REQUIRED');
  assert.equal(h.engine.report().counts.shadowExecutions, 0);
});

test('VWAP change can invalidate the exact original two-leg allocation', () => {
  const f = fixture(); f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes });
  const trace = f.engine.report().traces[0];
  const current = structuredClone(trace.last);
  current.polymarket.asks = [{ price: 0.45, shares: 1 }, { price: 0.55, shares: 10000 }];
  const result = f.engine.planSurvival(trace.shadow.snapshot, current, f.quotes[0], true);
  assert.equal(result.survived, false);
  assert.equal(result.reason, 'VWAP_CHANGED');
});

test('capital scale previews use existing calculator without changing settings', () => {
  const f = fixture(); f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes });
  const result = f.engine.capitalScales(f.engine.report().traces[0].shadow.snapshot);
  assert.deepEqual(result.map((r) => r.capitalRub), [2000, 5000, 10000, 20000]);
  assert.equal(f.s.bankRub, 2000);
  assert.equal(result[3].capacityBlocker, 'CONFIGURED_CAPITAL_LIMIT');
});

test('READY rejects 2.9601 percent, accepts exact threshold, and honors overrides', () => {
  const input = { status: 'UNVERIFIED_MAPPING', calculationState: 'EXECUTABLE', providerEventId: 'E', polymarketEventId: 'P', bookmakerOutcomeKey: 'w1', bookmaker: { odds: 2 }, polymarket: { tokenId: 'T' }, sourceTimestamps: { bookmaker: 100000, polymarket: 100000 }, bestAsk: 0.4, vwap: 0.4, availableLiquidityUsdc: 1000, guaranteedProfitRub: 80, rawArbRoiPct: 2.9601 };
  assert.equal(manualVerificationReady(input, { now: 100001 }), null);
  assert.ok(manualVerificationReady({ ...input, rawArbRoiPct: 3 }, { now: 100001 }));
  assert.equal(manualVerificationReady({ ...input, rawArbRoiPct: 3 }, { now: 100001, minOpportunityEdge: 0.04 }), null);
});

test('Gamma event, market and outcome token remain separate immutable IDs', () => {
  const [market] = mapGammaMarket({ id: 'MARKET', events: [{ id: 'EVENT' }], conditionId: 'COND', outcomes: ['Alpha', 'Beta'], clobTokenIds: ['T0', 'T1'] });
  assert.equal(market.eventId, 'EVENT'); assert.equal(market.marketId, 'MARKET'); assert.equal(market.tokenId, 'T0');
});

test('threshold re-entry creates a new independent trace while first exit remains immutable', () => {
  const f = fixture(); f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes });
  f.advance(300);
  f.books.get('T1').asks = [{ price: 0.6, shares: 10000 }];
  f.engine.sourceChanged({ source: 'polymarket', tokenIds: ['T1'] });
  f.advance(100);
  f.books.get('T1').asks = [{ price: 0.45, shares: 10000 }];
  f.engine.sourceChanged({ source: 'polymarket', tokenIds: ['T1'] });
  assert.equal(f.engine.report().counts.thresholdEntries, 2);
  assert.equal(f.engine.report().counts.shadowExecutions, 2);
  assert.equal(f.engine.report().traces.find((t) => t.exit).exit.firstExitReason, 'POLYMARKET_PRICE_MOVED');
});

test('removed exact market cannot leave a current shadow alive indefinitely', () => {
  const f = fixture(); f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes });
  f.engine.prepare([], [], { replace: true }); f.engine.tick();
  assert.equal(f.engine.report().traces[0].exit.detail, 'EXACT_EVENT_MARKET_IDENTITY_NO_LONGER_AVAILABLE');
  f.advance(5001); f.engine.tick();
  assert.equal(f.engine.active.size, 0);
  assert.equal(f.engine.report().traces[0].checkpoints.length, 6);
});

test('rapid re-entry cannot grow active and settling trace storage beyond its cap', () => {
  const f = fixture(); f.engine.maxTraces = 2;
  for (let i = 0; i < 10; i++) {
    f.books.get('T1').asks = [{ price: 0.45, shares: 10000 }];
    f.engine.sourceChanged({ source: 'polymarket', tokenIds: ['T1'] });
    f.books.get('T1').asks = [{ price: 0.6, shares: 10000 }];
    f.engine.sourceChanged({ source: 'polymarket', tokenIds: ['T1'] });
    assert.ok(f.engine.active.size + f.engine.settling.length <= 2);
  }
  assert.ok(f.engine.counts.capacityRejected > 0);
});

test('preparation includes both raw outcomes, exact PM tokens, current ages and LIVE coverage before edge', () => {
  const f = fixture({ verified: false });
  f.quotes.forEach((q) => q.odds = 1.2);
  f.engine.prepare();
  const r = f.engine.preparationReport();
  assert.equal(r.matchedLiveEvents, 1); assert.equal(r.preparedLiveEvents, 0); assert.equal(r.preparedCoveragePct, 0);
  assert.deepEqual(r.events[0].providerOutcomes.map((q) => q.sourceKey), ['w1', 'w2']);
  assert.equal(r.events[0].providerOutcomes[0].team, undefined);
  assert.equal(r.events[0].outcomes[0].tokenId, 'T0');
  assert.equal(r.events[0].bookmakerFresh, true);
  assert.equal(f.engine.counts.shadowExecutions, 0);
  f.advance(15001);
  assert.equal(f.engine.preparationReport().events[0].bookmakerFresh, false);
});

test('window readiness is explicit event-local operator acknowledgement, never inherited', () => {
  const f = fixture(); const id = f.engine.preparationReport().events[0].preparationId;
  assert.equal(f.engine.acknowledgeWindow(id, true), true); f.engine.prepare();
  assert.equal(f.engine.preparationReport().events[0].bookmakerWindowPrepared, true);
  f.setQuotes(f.quotes.map((q) => ({ ...q, providerEventId: 'OTHER' }))); f.engine.prepare();
  assert.equal(f.engine.preparationReport().events[0].bookmakerWindowPrepared, false);
});

test('PREPARE TRADE recomputes current cache and freezes a PAPER-only plan with <=2s TTL', () => {
  const f = fixture(); f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes });
  const id = f.engine.report().traces[0].shadow.shadowId;
  const p = f.engine.prepareTrade(id);
  assert.equal(p.state, 'READY_TO_ACT'); assert.equal(p.submitsOrders, false);
  assert.ok(p.expiresAt - p.preparedAt <= 2000); assert.equal(p.orientationEvidenceId, 'OBS1');
  assert.equal(p.tokenId, 'T1'); assert.equal(p.ordering, 'UNPROVEN_DO_NOT_ACT');
  assert.ok(p.profitIfBookmakerWinsRub > 0); assert.ok(p.profitIfPolymarketWinsRub > 0);
  f.quotes[0].odds += 0.01;
  assert.equal(f.engine.prepareTrade(id).state, 'PRICE_MOVED');
  assert.equal(p.bookmakerOdds, 2.1, 'old immutable plan must not mutate');
});

test('PREPARE rejects stale sources, lost orientation and suspicious economics rather than using old shadow', () => {
  for (const [mode, reason] of [['book', 'STALE_BOOKMAKER'], ['pm', 'STALE_PM'], ['orientation', 'ORIENTATION_INVALID'], ['edge', 'EDGE_GONE']]) {
    const f = fixture(); f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes });
    const id = f.engine.report().traces[0].shadow.shadowId;
    if (mode === 'book') f.quotes[0].sourceTimestamp -= 15001;
    if (mode === 'pm') f.books.get('T1').sourceTimestamp -= 15001;
    if (mode === 'orientation') f.quotes[0].orientationVerified = false;
    if (mode === 'edge') f.quotes[0].odds = 1.2;
    assert.equal(f.engine.prepareTrade(id).state, reason);
  }
});

test('canary caps reuse existing calculator without relaxing configured profit or bank', () => {
  const f = fixture(); f.engine.sourceChanged({ source: 'bookmaker', quotes: f.quotes });
  const id = f.engine.report().traces[0].shadow.shadowId;
  for (const capitalRub of [100, 250, 500]) {
    const p = f.engine.prepareTrade(id, { capitalRub });
    assert.notEqual(p.state, 'READY_TO_ACT'); assert.match(p.detail, /CANARY_/);
  }
  assert.equal(f.s.bankRub, 2000); assert.equal(f.s.minPotentialProfitRub, 50);
});
