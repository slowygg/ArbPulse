import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BookmakerOrientationStore,
  buildBookmakerOrientationCandidates,
  createBookmakerEventOrientationResolver,
  validateEventOrientationConfirmation
} from '../calibration/marathon_orientation.js';
import { mapApiSportWinnerQuotes } from '../connectors/bookmakers/api_sport.js';
import { manualVerificationReady } from '../opportunities/manual_verification_ready.js';

function match(bookmaker = 'melbet', id = 'evt-1', home = 'Alpha', away = 'Beta', marketId = null) {
  return {
    id,
    status: 'inprogress',
    startTimestamp: 1_000,
    category: { name: 'Counter Strike 2' },
    tournament: { name: 'Test League' },
    homeTeam: { name: home },
    awayTeam: { name: away },
    oddsBk: {
      [bookmaker]: {
        updatedAt: 9_500,
        isBettingActive: true,
        markets: [{ ...(marketId ? { id: marketId } : {}), name: { en: 'Result (2 way)' }, hasArgument: false, stakeKeys: ['w1', 'w2'], stakes: {
          w1: { name: { en: 'Win1' }, factor: 1.8 },
          w2: { name: { en: 'Win2' }, factor: 2.1 }
        } }]
      }
    }
  };
}

test('MelBet and PARI use exact event-specific manual orientation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbpulse-bookmaker-orientation-'));
  const store = new BookmakerOrientationStore({ file: join(dir, 'orientation.jsonl'), now: () => 10_000 });
  store.append({ bookmakerSlug: 'melbet', providerEventId: 'evt-1', homeTeam: 'Alpha', awayTeam: 'Beta', quoteAgeMs: 500, actualFirstOutcomeTeam: 'Alpha', actualHomeOdds: 1.8, actualAwayOdds: 2.1 });
  store.append({ bookmakerSlug: 'pari', providerEventId: 'evt-1', homeTeam: 'Alpha', awayTeam: 'Beta', quoteAgeMs: 500, actualFirstOutcomeTeam: 'Beta', actualHomeOdds: 1.8, actualAwayOdds: 2.1 });
  const resolver = store.createEventOrientationResolver({ maxQuoteAgeMs: 15_000 });
  for (const [bookmaker, expected] of [['melbet', ['Alpha', 'Beta']], ['pari', ['Beta', 'Alpha']]]) {
    const quotes = mapApiSportWinnerQuotes(match(bookmaker), { bookmakers: [bookmaker], observedAt: 10_000, eventOrientationResolver: resolver });
    assert.deepEqual(quotes.map((quote) => quote.outcome), expected);
    assert.ok(quotes.every((quote) => quote.orientationVerified === true));
    assert.ok(quotes.every((quote) => quote.orientationEvidence === 'MANUAL_EVENT_VERIFICATION'));
    assert.ok(quotes.every((quote) => quote.requiresIndependentOrientation === false));
    assert.ok(quotes.every((quote) => quote.actionable !== true));
  }
  rmSync(dir, { recursive: true, force: true });
});

test('orientation evidence does not cross bookmaker or provider event identity', () => {
  const resolver = createBookmakerEventOrientationResolver([{ bookmakerSlug: 'melbet', providerEventId: 'evt-1', homeTeam: 'Alpha', awayTeam: 'Beta', quoteAgeMs: 100, actualFirstOutcomeTeam: 'Alpha', actualHomeOdds: 1.8, actualAwayOdds: 2.1 }]);
  const sameTeamsOtherEvent = mapApiSportWinnerQuotes(match('melbet', 'evt-2'), { bookmakers: ['melbet'], observedAt: 10_000, eventOrientationResolver: resolver });
  const otherBookmaker = mapApiSportWinnerQuotes(match('pari', 'evt-1'), { bookmakers: ['pari'], observedAt: 10_000, eventOrientationResolver: resolver });
  assert.ok(sameTeamsOtherEvent.every((quote) => quote.orientationVerified === false));
  assert.ok(otherBookmaker.every((quote) => quote.orientationVerified === false));
});

test('durable event orientation applies to later fresh quotes without using historical calibration quote age as freshness', () => {
  const resolver = createBookmakerEventOrientationResolver([{
    bookmakerSlug: 'melbet', providerEventId: '17235855', marketId: 'match-winner',
    homeTeam: 'FaZe', awayTeam: 'Astralis', quoteAgeMs: 44_233,
    actualFirstOutcomeTeam: 'Astralis', actualHomeOdds: 1.55, actualAwayOdds: 2.37
  }]);
  const quotes = mapApiSportWinnerQuotes(match('melbet', '17235855', 'FaZe', 'Astralis'), {
    bookmakers: ['melbet'], observedAt: 10_000, eventOrientationResolver: resolver
  });
  assert.deepEqual(quotes.map((quote) => [quote.providerOutcomeKey, quote.outcome]), [['w1', 'Astralis'], ['w2', 'FaZe']]);
  assert.ok(quotes.every((quote) => quote.orientationVerified === true));
  assert.ok(quotes.every((quote) => quote.quoteAgeMs < 15_000));
  assert.ok(quotes.every((quote) => quote.orientationCalibrationQuoteAgeMs === 44_233));
});

test('event orientation fails closed on participant or market identity mismatch', () => {
  const resolver = createBookmakerEventOrientationResolver([{
    bookmakerSlug: 'melbet', providerEventId: 'evt-1', marketId: 'match-winner',
    homeTeam: 'Alpha', awayTeam: 'Beta', actualFirstOutcomeTeam: 'Alpha', actualHomeOdds: 1.8, actualAwayOdds: 2.1
  }]);
  const differentParticipants = mapApiSportWinnerQuotes(match('melbet', 'evt-1', 'Alpha', 'Gamma'), { bookmakers: ['melbet'], observedAt: 10_000, eventOrientationResolver: resolver });
  const differentMarket = mapApiSportWinnerQuotes(match('melbet', 'evt-1', 'Alpha', 'Beta', 'map-winner'), { bookmakers: ['melbet'], observedAt: 10_000, eventOrientationResolver: resolver });
  assert.ok(differentParticipants.every((quote) => quote.orientationVerified === false));
  assert.ok(differentMarket.every((quote) => quote.orientationVerified === false));
});

test('a valid event orientation never bypasses current bookmaker or Polymarket freshness gates', () => {
  const now = 100_000;
  const readyInput = {
    status: 'UNVERIFIED_MAPPING', calculationState: 'EXECUTABLE', providerEventId: '17235855', polymarketEventId: 'pm-1', bookmakerOutcomeKey: 'w1',
    bookmaker: { odds: 2.3 }, polymarket: { tokenId: 'pm-token' }, rawArbRoiPct: 3.5, bestAsk: 0.5, vwap: 0.5, availableLiquidityUsdc: 1_000, guaranteedProfitRub: 60
  };
  assert.equal(manualVerificationReady({ ...readyInput, sourceTimestamps: { bookmaker: now, polymarket: now } }, { now })?.status, 'MANUAL_VERIFICATION_READY');
  assert.equal(manualVerificationReady({ ...readyInput, sourceTimestamps: { bookmaker: now - 15_001, polymarket: now } }, { now }), null, 'STALE_BOOKMAKER remains blocked');
  assert.equal(manualVerificationReady({ ...readyInput, sourceTimestamps: { bookmaker: now, polymarket: now - 15_001 } }, { now }), null, 'STALE_POLYMARKET remains blocked');
});

test('17235855-style reversed mapping assigns w1 to Astralis, so the hedge must be FaZe', () => {
  const resolver = createBookmakerEventOrientationResolver([{
    bookmakerSlug: 'melbet', providerEventId: '17235855', marketId: 'match-winner', homeTeam: 'FaZe', awayTeam: 'Astralis',
    actualFirstOutcomeTeam: 'Astralis', actualHomeOdds: 1.55, actualAwayOdds: 2.37
  }]);
  const [w1] = mapApiSportWinnerQuotes(match('melbet', '17235855', 'FaZe', 'Astralis'), { bookmakers: ['melbet'], observedAt: 10_000, eventOrientationResolver: resolver });
  assert.equal(w1.providerOutcomeKey, 'w1');
  assert.equal(w1.outcome, 'Astralis');
  assert.equal(['FaZe', 'Astralis'].find((team) => team !== w1.outcome), 'FaZe');
});

test('inconclusive and mismatched observations never verify MelBet or PARI', () => {
  for (const bookmaker of ['melbet', 'pari']) {
    const resolver = createBookmakerEventOrientationResolver([{ bookmakerSlug: bookmaker, providerEventId: 'evt-1', homeTeam: 'Alpha', awayTeam: 'Beta', quoteAgeMs: 100, actualFirstOutcomeTeam: 'Other', actualHomeOdds: 1.8, actualAwayOdds: 2.1 }]);
    const quotes = mapApiSportWinnerQuotes(match(bookmaker), { bookmakers: [bookmaker], observedAt: 10_000, eventOrientationResolver: resolver });
    assert.ok(quotes.every((quote) => quote.orientationVerified === false && quote.requiresIndependentOrientation === true));
  }
});

test('inconclusive manual observation remains unverified', () => {
  const resolver = createBookmakerEventOrientationResolver([{
    bookmakerSlug: 'pari', providerEventId: 'evt-1', marketId: 'match-winner',
    homeTeam: 'Alpha', awayTeam: 'Beta', actualFirstOutcomeTeam: '', actualHomeOdds: null, actualAwayOdds: null
  }]);
  const quotes = mapApiSportWinnerQuotes(match('pari'), { bookmakers: ['pari'], observedAt: 10_000, eventOrientationResolver: resolver });
  assert.ok(quotes.every((quote) => quote.orientationVerified === false && quote.orientationEvidence === 'NONE'));
});

test('operator confirmation is bound to the exact displayed event identity', () => {
  const event = {
    bookmakerSlug: 'pari', providerEventId: 'evt-1', marketId: 'match-winner',
    homeTeam: 'Alpha', awayTeam: 'Beta', normalizedTeams: { home: 'alpha', away: 'beta' }
  };
  const payload = {
    operatorConfirmed: true, w1Team: 'Beta', w2Team: 'Alpha',
    expectedIdentity: {
      bookmakerSlug: 'pari', providerEventId: 'evt-1', marketId: 'match-winner',
      homeTeam: 'Alpha', awayTeam: 'Beta', normalizedHomeTeam: 'alpha', normalizedAwayTeam: 'beta'
    }
  };
  assert.deepEqual(validateEventOrientationConfirmation(event, payload), { ok: true, w1Team: 'Beta', w2Team: 'Alpha' });
  for (const expectedIdentity of [
    { ...payload.expectedIdentity, providerEventId: 'evt-2' },
    { ...payload.expectedIdentity, bookmakerSlug: 'melbet' },
    { ...payload.expectedIdentity, marketId: 'map-winner' },
    { ...payload.expectedIdentity, homeTeam: 'Alpha Academy', normalizedHomeTeam: 'alpha academy' }
  ]) assert.equal(validateEventOrientationConfirmation(event, { ...payload, expectedIdentity }).error, 'EVENT_IDENTITY_CHANGED');
  assert.equal(validateEventOrientationConfirmation(event, { ...payload, operatorConfirmed: false }).ok, false);
});

test('generic orientation candidates are built before Polymarket matching', () => {
  const rows = buildBookmakerOrientationCandidates([
    { bookmakerSlug: 'pari', bookmakerName: 'PARI', providerEventId: 'evt-1', marketId: 'result', homeTeam: 'Alpha', awayTeam: 'Beta', providerOutcomeKey: 'w1', odds: 1.8, sourceTimestamp: 9_500, receivedTimestamp: 10_000 },
    { bookmakerSlug: 'pari', bookmakerName: 'PARI', providerEventId: 'evt-1', marketId: 'result', homeTeam: 'Alpha', awayTeam: 'Beta', providerOutcomeKey: 'w2', odds: 2.1, sourceTimestamp: 9_500, receivedTimestamp: 10_000 }
  ], { now: 10_000 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bookmakerSlug, 'pari');
  assert.equal(rows[0].orientationVerified, false);
  assert.equal(rows[0].actionable, false);
  assert.equal(rows[0].fresh, true);
});
