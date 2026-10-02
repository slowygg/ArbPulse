import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MarathonOrientationStore, buildMarathonOrientationCandidates, classifyMarathonOrientation } from '../calibration/marathon_orientation.js';
import { OrientationEvidence, mapApiSportWinnerQuotes } from '../connectors/bookmakers/api_sport.js';

const base = { providerEventId: 'evt-1', phase: 'LIVE', discipline: 'CS2', homeTeam: 'SAW', awayTeam: 'Flame Hard', w1Odds: 1.8, w2Odds: 2.1, sourceTimestamp: 1000, quoteAgeMs: 1200 };

test('classifies Marathon home orientation without assuming w1 from array position', () => {
  assert.equal(classifyMarathonOrientation({ ...base, actualFirstOutcomeTeam: 'SAW', actualHomeOdds: 1.75, actualAwayOdds: 2.2 }), 'W1_HOME_W2_AWAY');
});

test('classifies reversed Marathon orientation', () => {
  assert.equal(classifyMarathonOrientation({ ...base, actualFirstOutcomeTeam: 'Flame Hard', actualHomeOdds: 1.75, actualAwayOdds: 2.2 }), 'W1_AWAY_W2_HOME');
});

test('classifies unknown team as mismatch and incomplete input as inconclusive', () => {
  assert.equal(classifyMarathonOrientation({ ...base, actualFirstOutcomeTeam: 'Other', actualHomeOdds: 1.75, actualAwayOdds: 2.2 }), 'MISMATCH');
  assert.equal(classifyMarathonOrientation({ ...base, actualFirstOutcomeTeam: 'SAW', actualHomeOdds: null, actualAwayOdds: 2.2 }), 'INCONCLUSIVE');
});

test('orientation observations are append-only and never actionable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbpulse-marathon-orientation-'));
  const file = join(dir, 'orientation.jsonl');
  const store = new MarathonOrientationStore({ file, now: () => 5000 });
  const first = store.append({ ...base, actualFirstOutcomeTeam: 'SAW', actualHomeOdds: 1.75, actualAwayOdds: 2.2 });
  const second = store.append({ ...base, providerEventId: 'evt-2', phase: 'PREMATCH', actualFirstOutcomeTeam: 'Flame Hard', actualHomeOdds: 1.75, actualAwayOdds: 2.2 });
  assert.equal(first.classification, 'W1_HOME_W2_AWAY');
  assert.equal(second.classification, 'W1_AWAY_W2_HOME');
  assert.equal(first.orientationVerified, false);
  assert.equal(first.actionable, false);
  assert.equal(readFileSync(file, 'utf8').trim().split(/\r?\n/).length, 2);
  const report = store.report();
  assert.deepEqual({ total: report.totalChecks, live: report.liveChecks, prematch: report.prematchChecks, events: report.eventsChecked }, { total: 2, live: 1, prematch: 1, events: 2 });
  rmSync(dir, { recursive: true, force: true });
});

const quotePair = (overrides = {}) => [
  { bookmakerSlug: 'marathon', providerEventId: 'evt-pair', marketId: 'result-2way', discipline: 'CS2', phase: 'PREMATCH', homeTeam: 'SAW', awayTeam: 'Flame Hard', providerOutcomeKey: 'w1', odds: 1.8, sourceTimestamp: 9_000, receivedTimestamp: 10_000, ...overrides.w1 },
  { bookmakerSlug: 'marathon', providerEventId: 'evt-pair', marketId: 'result-2way', discipline: 'CS2', phase: 'PREMATCH', homeTeam: 'SAW', awayTeam: 'Flame Hard', providerOutcomeKey: 'w2', odds: 2.1, sourceTimestamp: 9_000, receivedTimestamp: 10_000, ...overrides.w2 }
];

test('normalized Marathon pair creates evidence candidate without Polymarket matching or team assignment', () => {
  const [candidate] = buildMarathonOrientationCandidates(quotePair(), { now: 10_000 });
  assert.equal(candidate.w1.odds, 1.8);
  assert.equal(candidate.w2.odds, 2.1);
  assert.equal(candidate.homeTeam, 'SAW');
  assert.equal(candidate.awayTeam, 'Flame Hard');
  assert.equal(candidate.orientationVerified, false);
  assert.equal(candidate.actionable, false);
  assert.equal(candidate.fresh, true);
  assert.equal('w1Team' in candidate, false);
  assert.equal('w2Team' in candidate, false);
});

test('stale Marathon pair remains diagnostic and missing side is excluded', () => {
  const [stale] = buildMarathonOrientationCandidates(quotePair({ w1: { sourceTimestamp: 0, receivedTimestamp: 100_000 }, w2: { sourceTimestamp: 0, receivedTimestamp: 100_000 } }), { now: 100_000 });
  assert.equal(stale.status, 'STALE');
  assert.equal(stale.fresh, false);
  assert.deepEqual(buildMarathonOrientationCandidates(quotePair().slice(0, 1), { now: 10_000 }), []);
});

function marathonMatch(id = 'event-1', home = 'Alpha', away = 'Beta') {
  return {
    id,
    status: 'inprogress',
    startTimestamp: 1_000,
    category: { name: 'Counter Strike 2' },
    tournament: { name: 'Test League' },
    homeTeam: { name: home },
    awayTeam: { name: away },
    oddsBk: {
      marathon: {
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

function withOrientationObservation(input, run) {
  const dir = mkdtempSync(join(tmpdir(), 'arbpulse-marathon-event-orientation-'));
  const store = new MarathonOrientationStore({ file: join(dir, 'orientation.jsonl'), now: () => 10_000 });
  for (const row of input) store.append({ providerEventId: 'event-1', homeTeam: 'Alpha', awayTeam: 'Beta', quoteAgeMs: 500, sourceTimestamp: 9_500, actualHomeOdds: 1.8, actualAwayOdds: 2.1, ...row });
  try { return run(store.createEventOrientationResolver({ maxQuoteAgeMs: 15_000 })); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test('manual W1_HOME_W2_AWAY evidence maps only its exact Marathon event', () => {
  withOrientationObservation([{ actualFirstOutcomeTeam: 'Alpha' }], (eventOrientationResolver) => {
    const quotes = mapApiSportWinnerQuotes(marathonMatch(), { bookmakers: ['marathon'], observedAt: 10_000, eventOrientationResolver });
    assert.deepEqual(quotes.map((quote) => quote.outcome), ['Alpha', 'Beta']);
    assert.ok(quotes.every((quote) => quote.orientationVerified === true));
    assert.ok(quotes.every((quote) => quote.orientationEvidence === OrientationEvidence.MANUAL_EVENT_VERIFICATION));
    assert.ok(quotes.every((quote) => quote.requiresIndependentOrientation === false));
    assert.ok(quotes.every((quote) => quote.actionable !== true));

    const sameTeamsDifferentEvent = mapApiSportWinnerQuotes(marathonMatch('event-2'), { bookmakers: ['marathon'], observedAt: 10_000, eventOrientationResolver });
    assert.ok(sameTeamsDifferentEvent.every((quote) => quote.orientationVerified === false && quote.outcome === null));
  });
});

test('manual W1_AWAY_W2_HOME evidence maps the exact event in reverse', () => {
  withOrientationObservation([{ actualFirstOutcomeTeam: 'Beta' }], (eventOrientationResolver) => {
    const quotes = mapApiSportWinnerQuotes(marathonMatch(), { bookmakers: ['marathon'], observedAt: 10_000, eventOrientationResolver });
    assert.deepEqual(quotes.map((quote) => quote.outcome), ['Beta', 'Alpha']);
    assert.ok(quotes.every((quote) => quote.orientationObservationId));
    assert.ok(quotes.every((quote) => quote.orientationVerifiedAt === 10_000));
  });
});

test('calibration candidate displays a manual mapping only for the verified event', () => {
  withOrientationObservation([{ actualFirstOutcomeTeam: 'Alpha' }], (eventOrientationResolver) => {
    const [candidate] = buildMarathonOrientationCandidates([
      { bookmakerSlug: 'marathon', providerEventId: 'event-1', marketId: 'match-winner', homeTeam: 'Alpha', awayTeam: 'Beta', providerOutcomeKey: 'w1', odds: 1.8, sourceTimestamp: 9_500, receivedTimestamp: 10_000 },
      { bookmakerSlug: 'marathon', providerEventId: 'event-1', marketId: 'match-winner', homeTeam: 'Alpha', awayTeam: 'Beta', providerOutcomeKey: 'w2', odds: 2.1, sourceTimestamp: 9_500, receivedTimestamp: 10_000 }
    ], { now: 10_000, eventOrientationResolver });
    assert.equal(candidate.orientationVerified, true);
    assert.equal(candidate.w1Team, 'Alpha');
    assert.equal(candidate.w2Team, 'Beta');
    assert.equal(candidate.actionable, false);
  });
});

test('mismatch, inconclusive, or absent event evidence never verifies Marathon orientation', () => {
  const inputs = [
    [{ actualFirstOutcomeTeam: 'Other' }],
    [{ actualFirstOutcomeTeam: 'Alpha', actualHomeOdds: null }],
    []
  ];
  for (const observations of inputs) {
    withOrientationObservation(observations, (eventOrientationResolver) => {
      const quotes = mapApiSportWinnerQuotes(marathonMatch(), { bookmakers: ['marathon'], observedAt: 10_000, eventOrientationResolver });
      assert.ok(quotes.every((quote) => quote.orientationVerified === false));
      assert.ok(quotes.every((quote) => quote.requiresIndependentOrientation === true));
    });
  }
});

test('old calibration quote age remains auditable but does not invalidate a later fresh Marathon quote', () => {
  withOrientationObservation([{ actualFirstOutcomeTeam: 'Alpha', quoteAgeMs: 20_000 }], (eventOrientationResolver) => {
    const quotes = mapApiSportWinnerQuotes(marathonMatch(), { bookmakers: ['marathon'], observedAt: 10_000, eventOrientationResolver });
    assert.ok(quotes.every((quote) => quote.orientationVerified === true));
    assert.ok(quotes.every((quote) => quote.orientationCalibrationQuoteAgeMs === 20_000));
    assert.ok(quotes.every((quote) => quote.quoteAgeMs < 15_000));
  });
});
