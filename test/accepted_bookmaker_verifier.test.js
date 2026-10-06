import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAcceptedBookmakerSnapshot } from '../opportunities/paper_verifier.js';

function fixture() {
  const now = 1_000_000;
  const identity = {
    preparationId: 'PREP-1', bookmakerSlug: 'pari', providerEventId: 'EVENT-1', marketId: 'match-winner',
    normalizedTeams: { home: 'alpha', away: 'beta' }, polymarketEventId: 'PM-E1', polymarketMarketId: 'PM-M1',
    oppositeTokens: { w1: 'TOKEN-BETA' }, orientationVerified: true
  };
  const expected = {
    providerEventId: 'EVENT-1', homeTeam: 'Alpha', awayTeam: 'Beta', preparedIdentity: identity,
    bookmakerOutcomeKey: 'w1', bookmakerQuoteEventId: 'BQ-OLD', polymarketEventId: 'PM-E1', polymarketMarketId: 'PM-M1',
    polymarketBookEventId: 'PM-B-OLD', sourceTimestamps: { bookmaker: now - 100, polymarket: now - 100 },
    receivedTimestamps: { bookmaker: now - 50, polymarket: now - 50 }, ages: { bookmaker: 100, polymarket: 100 },
    bookmaker: { slug: 'pari', name: 'PARI', outcome: 'Alpha', orientationVerified: true,
      orientationEvidence: 'MANUAL_EVENT_VERIFICATION', orientationObservationId: 'ORIENT-1' },
    polymarket: { tokenId: 'TOKEN-BETA', outcome: 'Beta', asks: [{ price: 0.5, shares: 100 }], sourceTimestamp: now - 100 }
  };
  const quote = {
    providerEventId: 'EVENT-1', bookmakerSlug: 'pari', marketId: 'match-winner', providerOutcomeKey: 'w1',
    homeTeam: 'Alpha', awayTeam: 'Beta', outcome: 'Alpha', odds: 2.2, isBettingActive: true,
    orientationVerified: true, requiresIndependentOrientation: false,
    orientationEvidence: 'MANUAL_EVENT_VERIFICATION', orientationObservationId: 'ORIENT-1'
  };
  const row = {
    identity,
    bookmakerWindowPrepared: true,
    windowAcknowledgement: { id: 'WINDOW-1' },
    markets: [{ tokenId: 'TOKEN-BETA', eventId: 'PM-E1', marketId: 'PM-M1', conditionId: 'COND-1' }]
  };
  const book = { asks: [{ price: 0.53, shares: 100 }], sourceTimestamp: now - 20, receivedTimestamp: now - 10,
    bookEventId: 'PM-B-NEW', conditionId: 'COND-1' };
  const run = (overrides = {}) => verifyAcceptedBookmakerSnapshot({
    expected: overrides.expected ?? expected,
    row: overrides.row ?? row,
    quotes: overrides.quotes ?? [quote],
    getBook: () => overrides.book ?? book,
    linkSnapshot: (snapshot) => ({ polymarketBookEventId: snapshot.polymarketBookEventId, polymarketBookLinkage: 'EXACT' }),
    settings: { paperMode: true, liveTradingEnabled: false, autoExecution: false, maxQuoteAgeMs: 3_000 },
    now,
    connected: true
  });
  return { expected, quote, row, book, run };
}

test('accepted-bookmaker verifier preserves exact identity while returning the newest PM book', () => {
  const f = fixture();
  const result = f.run();
  assert.equal(result.pass, true);
  assert.equal(result.bookmakerWindowAcknowledgementId, 'WINDOW-1');
  assert.equal(result.snapshot.polymarket.asks[0].price, 0.53);
  assert.equal(result.snapshot.polymarketBookEventId, 'PM-B-NEW');
  assert.equal(result.snapshot.bookmakerQuoteEventId, 'BQ-OLD');
});

test('accepted-bookmaker verifier fails closed for changed identity or missing window evidence', () => {
  const identity = fixture();
  assert.equal(identity.run({ quotes: [{ ...identity.quote, providerEventId: 'EVENT-2' }] }).reason, 'ORIENTATION_INVALID');

  const window = fixture();
  assert.equal(window.run({ row: { ...window.row, bookmakerWindowPrepared: false, windowAcknowledgement: null } }).reason, 'BOOKMAKER_WINDOW_NOT_PREPARED');
});
