import assert from 'node:assert/strict';
import { AssistedCanaryEngine } from '../execution/assisted_canary.js';

function simulation(finalStatus) {
  const now = Date.now();
  const snapshot = {
    providerEventId: 'PAPER-EVENT', homeTeam: 'Alpha', awayTeam: 'Beta',
    preparedIdentity: { providerEventId: 'PAPER-EVENT', bookmakerSlug: 'melbet', marketId: 'match-winner', normalizedTeams: { home: 'alpha', away: 'beta' } },
    bookmakerMarketId: 'match-winner', bookmakerOutcomeKey: 'w1', bookmakerQuoteEventId: 'PAPER-BQ-1',
    polymarketEventId: 'PAPER-PM-E', polymarketMarketId: 'PAPER-PM-M', polymarketBookEventId: 'PAPER-PM-B1',
    sourceTimestamps: { bookmaker: now - 50, polymarket: now - 50 },
    bookmaker: { name: 'MelBet', slug: 'melbet', outcome: 'Alpha', outcomeKey: 'w1', odds: 2.2, maxStakeRub: 1000, stakeStepRub: 1, sourceTimestamp: now - 50, receivedTimestamp: now - 25, orientationVerified: true, orientationObservationId: 'PAPER-ORIENT' },
    polymarket: { eventId: 'PAPER-PM-E', marketId: 'PAPER-PM-M', tokenId: 'PAPER-TOKEN', outcome: 'Beta', asks: [{ price: 0.5, shares: 10000 }], sourceTimestamp: now - 50, receivedTimestamp: now - 25 }
  };
  const events = [];
  let seq = 0;
  const trace = { planState: 'READY_TO_ACT', readyPlan: { planId: 'PAPER-PLAN', shadowId: 'PAPER-SHADOW', bookmakerOdds: 2.2, expiresAt: now + 2000, snapshot } };
  const engine = new AssistedCanaryEngine({ enabled: false, rehearsalEnabled: true,
    getSettings: () => ({ paperMode: true, liveTradingEnabled: false, autoExecution: false, alertsEnabled: false, alertsHardDisabled: true, usdcRubRate: 100, polymarketFeeRate: 0.002 }),
    getTrace: () => trace, verifySnapshot: () => ({ pass: true, snapshot: structuredClone(snapshot) }),
    verifyAcceptedBookmakerSnapshot: () => ({ pass: true, snapshot: structuredClone(snapshot) }),
    getBookmakerWindowEvidence: () => ({ pass: true, acknowledgementId: 'PAPER-WINDOW' }),
    getProviderHealth: () => ({ bookmaker: { connected: true, status: 'ONLINE' }, polymarket: { connected: true, status: 'ONLINE' } }),
    evidenceHealthy: () => true, record: (type, payload) => { const event = { eventId: `PAPER-E-${++seq}`, type, payload }; events.push(event); return event; },
    now: () => now, idFactory: (prefix) => `${prefix}-${++seq}` });
  const ready = engine.preflight({ shadowId: 'PAPER-SHADOW', displayedOdds: 2.2 });
  assert.equal(ready.ok, true);
  const id = engine.status().current.canaryId;
  let acceptedTerms = null;
  if (finalStatus === 'REJECTED') engine.bookRejected(id);
  else {
    acceptedTerms = finalStatus === 'FILLED'
      ? { actualStake: engine.status().current.plan.bookmakerStakeRub - 1, actualOdds: engine.status().current.plan.bookmakerOdds - 0.02 }
      : { actualStake: engine.status().current.plan.bookmakerStakeRub, actualOdds: engine.status().current.plan.bookmakerOdds };
    assert.equal(engine.bookAccepted(id, acceptedTerms).ok, true);
    const shares = engine.status().current.pmTicket.requestedShares;
    const outcome = finalStatus === 'FILLED' ? 'FULL_FILL' : finalStatus === 'PARTIAL' ? 'PARTIAL_FILL' : finalStatus;
    engine.simulatePmExecution(id, outcome);
  }
  return { finalStatus, acceptedTerms, canaryState: engine.status().current.state, realOrders: engine.status().current.realOrders, automaticRetries: engine.status().current.automaticRetries, evidenceTypes: events.map((event) => event.type) };
}

const results = ['FILLED', 'REJECTED', 'PARTIAL', 'UNKNOWN'].map(simulation);
assert.deepEqual(results.map((item) => item.canaryState), ['SETTLEMENT_PENDING', 'CANARY_ABORT', 'CANARY_PARTIAL', 'CANARY_FAIL']);
assert.ok(results.every((item) => item.realOrders === 0 && item.automaticRetries === false));
console.log(JSON.stringify({ mode: 'PAPER_ASSISTED_CANARY_DRY_RUN', realBookmakerBets: 0, realPolymarketOrders: 0, telegramActivity: 0, results }, null, 2));
