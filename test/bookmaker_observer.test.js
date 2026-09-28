import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDisplayedOdds, matchWinnerSelection, oddsChange, calculateObservationTiming } from '../bookmaker/observer.js';

test('bookmaker observer matches exact winner selection without swapping teams', () => {
  assert.equal(matchWinnerSelection({ text: 'Alpha Beta Match Winner Alpha 1.35 Beta 2.80', homeTeam: 'Alpha', awayTeam: 'Beta', selection: 'Alpha' }).matched, true);
  assert.equal(matchWinnerSelection({ text: 'Alpha Beta Match Winner Alpha 1.35 Beta 2.80', homeTeam: 'Alpha', awayTeam: 'Beta', selection: 'Gamma' }).reason, 'UNVERIFIED_SELECTION');
});
test('bookmaker odds extraction and timing are deterministic', () => {
  assert.equal(extractDisplayedOdds({ text: 'Alpha 1.35', selection: 'Alpha' }), 1.35);
  assert.ok(Math.abs(oddsChange(1.35, 1.14).absoluteOddsChange + 0.21) < 1e-9);
  assert.ok(Math.abs(oddsChange(1.35, 1.14).relativeOddsChangePct - ((1.14 / 1.35 - 1) * 100)) < 1e-9);
  assert.deepEqual(calculateObservationTiming({ candidateDetectedAt: 100, observerStartedAt: 250, pageLoadedAt: 900, oddsObservedAt: 1200 }), { observerStartDelayMs: 150, pageLoadMs: 650, totalVerificationDelayMs: 1100 });
});
