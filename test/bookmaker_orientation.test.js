import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BookmakerOrientationStore,
  buildBookmakerOrientationCandidates,
  createBookmakerEventOrientationResolver
} from '../calibration/marathon_orientation.js';
import { mapApiSportWinnerQuotes } from '../connectors/bookmakers/api_sport.js';

function match(bookmaker = 'melbet', id = 'evt-1') {
  return {
    id,
    status: 'inprogress',
    startTimestamp: 1_000,
    category: { name: 'Counter Strike 2' },
    tournament: { name: 'Test League' },
    homeTeam: { name: 'Alpha' },
    awayTeam: { name: 'Beta' },
    oddsBk: {
      [bookmaker]: {
        updatedAt: 9_500,
        isBettingActive: true,
        markets: [{ name: { en: 'Result (2 way)' }, hasArgument: false, stakeKeys: ['w1', 'w2'], stakes: {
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

test('inconclusive and mismatched observations never verify MelBet or PARI', () => {
  for (const bookmaker of ['melbet', 'pari']) {
    const resolver = createBookmakerEventOrientationResolver([{ bookmakerSlug: bookmaker, providerEventId: 'evt-1', homeTeam: 'Alpha', awayTeam: 'Beta', quoteAgeMs: 100, actualFirstOutcomeTeam: 'Other', actualHomeOdds: 1.8, actualAwayOdds: 2.1 }]);
    const quotes = mapApiSportWinnerQuotes(match(bookmaker), { bookmakers: [bookmaker], observedAt: 10_000, eventOrientationResolver: resolver });
    assert.ok(quotes.every((quote) => quote.orientationVerified === false && quote.requiresIndependentOrientation === true));
  }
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
