import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MarathonOrientationStore, classifyMarathonOrientation } from '../calibration/marathon_orientation.js';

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
