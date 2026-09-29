import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildVerificationReport, loadVerificationInputs } from '../reports/verification_report.js';

function signal(id, { bookmaker = 'PARI', phase = 'LIVE', odds = 2, rawRoiPct = 5, createdAt = 1_000, providerAt = 500, eventId = null, outcomeKey = null } = {}) {
  return { signalId: id, candidateId: `candidate-${id}`, eventId, outcomeKey, bookmaker, phase, discipline: 'CS2', bookmakerOdds: odds, rawRoiPct, signalCreatedAt: createdAt, telegramAttemptAt: createdAt, telegramSentAt: createdAt + 100, bookmakerProviderTimestamp: providerAt, verifications: [] };
}
function verification(id, actualBookmakerOdds, { observedAt = 2_000, roi = 1, status = 'VERIFIED_OBSERVATION' } = {}) {
  return { signalId: id, observedAt, actualBookmakerOdds, status, signalRawRoiPct: 5, verificationRawRoiPct: roi, roiDecayPct: roi - 5, survived: roi > 0, manualDelayMs: observedAt - 1_000 };
}
function state(entries) {
  const signals = {}; const verifications = [];
  for (const [item, rows] of entries) { item.verifications = rows; signals[item.signalId] = item; verifications.push(...rows); }
  return { signals, verifications };
}

test('manual verification report separates exact, lower, higher, bookmaker, phase, delay, and quote-age facts', () => {
  const report = buildVerificationReport({ calibrationState: state([
    [signal('pari-live'), [verification('pari-live', 2)]],
    [signal('mel-prematch', { bookmaker: 'MelBet', phase: 'PREMATCH', odds: 2 }), [verification('mel-prematch', 1.9, { observedAt: 7_000, roi: -1 })]],
    [signal('pari-higher', { odds: 2 }), [verification('pari-higher', 2.1, { observedAt: 15_000, roi: 2 })]]
  ]) });
  assert.equal(report.summary.samples, 3);
  assert.equal(report.byBookmaker.PARI.samples, 2);
  assert.equal(report.byBookmaker.MelBet.direction.lower.count, 1);
  assert.equal(report.byBookmaker.PARI.direction.same.count, 1);
  assert.equal(report.byBookmaker.PARI.direction.higher.count, 1);
  assert.equal(report.bookmakerByPhase['MelBet PREMATCH'].samples, 1);
  assert.equal(report.byManualDelay['0_TO_2_SEC'].samples, 1);
  assert.equal(report.bySignalQuoteAge['0_TO_2_SEC'].samples, 3);
  assert.equal(report.summary.arbSurvived.count, 2);
  assert.equal(report.summary.arbSurvived.roiAtLeast1, 2);
});

test('ambiguous duplicate results and orphan verifications are reported rather than merged', () => {
  const ambiguous = signal('twice');
  const first = verification('twice', 2); const second = verification('twice', 1.8, { observedAt: 3_000 });
  const report = buildVerificationReport({ calibrationState: { signals: { twice: { ...ambiguous, verifications: [first, second] } }, verifications: [first, second, verification('missing', 2)] } });
  assert.equal(report.summary.samples, 0);
  assert.equal(report.dataQuality.multipleVerificationResults.length >= 1, true);
  assert.equal(report.dataQuality.verificationWithoutOriginal.length, 1);
});

test('future V2 manual result is preferred over its legacy duplicate and includes pipeline timing', () => {
  const legacy = state([[signal('v2'), [verification('v2', 1.8, { roi: -2 })]]]);
  const events = [
    { schemaVersion: 2, sessionId: 'run', seq: 1, eventType: 'TELEGRAM_ALERT_ATTEMPT', recordedAt: 1_000, payload: { signalId: 'v2', bookmaker: 'PARI', phase: 'LIVE', rawArbRoiPct: 5 } },
    { schemaVersion: 2, sessionId: 'run', seq: 2, eventType: 'TELEGRAM_ALERT_SENT', recordedAt: 1_100, payload: { signalId: 'v2', timing: { cardRenderStartedAt: 1_000, cardRenderedAt: 1_050, telegramSendStartedAt: 1_050, telegramSendFinishedAt: 1_100 } } },
    { schemaVersion: 2, sessionId: 'run', seq: 3, eventType: 'MANUAL_VERIFY_RESULT', recordedAt: 2_000, payload: { signalId: 'v2', manualObservedAt: 1_900, actualBookmakerOdds: 2, phase: 'LIVE', result: { status: 'VERIFIED_OBSERVATION', actualBookmakerOdds: 2, signalBookmakerOdds: 2, signalRawRoiPct: 5, verificationRawRoiPct: 1, roiDecayPct: -4, survived: true, manualDelayMs: 900 } } }
  ];
  const report = buildVerificationReport({ calibrationState: legacy, evidenceEvents: events, session: 'run' });
  assert.equal(report.dataSource.usedV2, 1); assert.equal(report.dataSource.usedLegacy, 0);
  assert.equal(report.rows[0].source, 'V2'); assert.equal(report.alertPipelineTiming.status, 'AVAILABLE');
  assert.equal(report.alertPipelineTiming.cardRenderMs.median, 50); assert.equal(report.dataSource.sessionLinkage, 'AVAILABLE_V2_ONLY');
});

test('unknown values and high raw ROI remain visible, with explicit outlier and tiny-sample guards', () => {
  const withoutEmbeddedSignalRoi = (id) => { const row = verification(id, 2); delete row.signalRawRoiPct; return row; };
  const entries = [
    [signal('a', { rawRoiPct: 1, bookmaker: 'x', phase: 'wat' }), [withoutEmbeddedSignalRoi('a')]],
    [signal('b', { rawRoiPct: 2 }), [withoutEmbeddedSignalRoi('b')]],
    [signal('c', { rawRoiPct: 3 }), [withoutEmbeddedSignalRoi('c')]],
    [signal('d', { rawRoiPct: 100 }), [withoutEmbeddedSignalRoi('d')]]
  ];
  const report = buildVerificationReport({ calibrationState: state(entries) });
  assert.equal(report.byBookmaker.UNKNOWN.samples, 1); assert.equal(report.byPhase.UNKNOWN.samples, 1);
  assert.equal(report.dataQuality.outliers.length, 1); assert.equal(report.allSamples.samples, 4); assert.equal(report.withoutFlaggedOutliers.samples, 3);
});

test('local input loader reads legacy and V2 files without network access', async () => {
  const root = mkdtempSync(join(tmpdir(), 'arbpulse-verification-')); const calibration = join(root, 'signals.json'); const evidence = join(root, 'evidence'); mkdirSync(evidence);
  writeFileSync(calibration, JSON.stringify(state([[signal('local'), [verification('local', 2)]]] )));
  writeFileSync(join(evidence, 'run.jsonl'), `${JSON.stringify({ schemaVersion: 2, sessionId: 'run', seq: 1, eventType: 'MANUAL_VERIFY_RESULT', recordedAt: 1, payload: { signalId: 'local' } })}\n`);
  const loaded = await loadVerificationInputs({ calibrationFile: calibration, evidenceRoot: evidence, session: 'run' });
  assert.equal(Object.keys(loaded.calibrationState.signals).length, 1); assert.equal(loaded.evidenceEvents.length, 1);
});

test('source age analysis preserves source age separately from manual delay and lists exact and large mismatches', () => {
  const freshExact = signal('fresh-exact', { bookmaker: 'PARI', odds: 2, createdAt: 10_000, providerAt: 8_000 });
  const oldMismatch = signal('old-mismatch', { bookmaker: 'PARI', odds: 2, createdAt: 10_000, providerAt: 4_000 });
  const melFreshMismatch = signal('mel-fresh-mismatch', { bookmaker: 'MelBet', odds: 2, createdAt: 10_000, providerAt: 9_500 });
  const melUnknown = signal('mel-unknown', { bookmaker: 'MelBet', odds: 2, createdAt: 10_000, providerAt: null });
  const report = buildVerificationReport({ calibrationState: state([
    [freshExact, [verification('fresh-exact', 2, { observedAt: 70_000 })]],
    [oldMismatch, [verification('old-mismatch', 1.8, { observedAt: 11_000 })]],
    [melFreshMismatch, [verification('mel-fresh-mismatch', 1.7, { observedAt: 12_000 })]],
    [melUnknown, [verification('mel-unknown', 2, { observedAt: 13_000 })]]
  ]) });
  assert.equal(report.bySignalQuoteAge['0_TO_2_SEC'].samples, 2);
  assert.equal(report.bySignalQuoteAge['5_TO_15_SEC'].samples, 1);
  assert.equal(report.bySignalQuoteAge.UNKNOWN.samples, 1);
  assert.equal(report.sourceAgeComparison.PARI.sourceAgeAtMost5s.samples, 1);
  assert.equal(report.sourceAgeComparison.PARI.sourceAgeOver5s.samples, 1);
  assert.equal(report.sourceAgeComparison.MelBet.withoutSourceAge, 1);
  assert.equal(report.largeMismatchCases.length, 2);
  assert.equal(report.exactMatchCases.length, 2);
  assert.equal(report.exactMatchCases[0].signalId, 'fresh-exact');
  assert.equal(report.rows.find((row) => row.signalId === 'fresh-exact').signalQuoteAgeMs, 2_000);
  assert.equal(report.rows.find((row) => row.signalId === 'fresh-exact').manualDelayMs, 60_000);
});

test('source age bucket boundaries include old exact matches and do not manufacture unknown source ages', () => {
  const ages = [[2_000, '0_TO_2_SEC'], [5_000, '2_TO_5_SEC'], [15_000, '5_TO_15_SEC'], [30_000, '15_TO_30_SEC'], [60_000, '30_TO_60_SEC'], [60_001, '60_PLUS_SEC']];
  const entries = ages.map(([age], index) => {
    const item = signal(`age-${index}`, { bookmaker: index % 2 ? 'MelBet' : 'PARI', odds: 2, createdAt: 100_000, providerAt: 100_000 - age });
    return [item, [verification(item.signalId, 2, { observedAt: 101_000 + index })]];
  });
  const unknown = signal('age-unknown', { bookmaker: 'MelBet', odds: 2, createdAt: 100_000, providerAt: null });
  entries.push([unknown, [verification('age-unknown', 1.8, { observedAt: 102_000 })]]);
  const report = buildVerificationReport({ calibrationState: state(entries) });
  for (const [, label] of ages) assert.equal(report.bySignalQuoteAge[label].samples, 1);
  assert.equal(report.bySignalQuoteAge.UNKNOWN.samples, 1);
  assert.equal(report.exactMatchCases.some((row) => row.signalQuoteAgeMs === 60_001), true);
  assert.equal(report.rows.find((row) => row.signalId === 'age-unknown').signalQuoteAgeMs, null);
});

function quote(eventId, bookmaker, outcomeKey, odds, observedAt, sourceTimestamp = observedAt) {
  return { eventId, bookmaker, outcomeKey, odds, localReceivedTimestamp: observedAt, providerSourceTimestamp: sourceTimestamp };
}

test('post-signal quote evolution classifies before, after, different, exact, and missing history using exact quote keys', () => {
  const rows = [
    [signal('before', { eventId: 'event-before', outcomeKey: 'w2', odds: 2, createdAt: 1_000, providerAt: 900 }), [verification('before', 1.8, { observedAt: 5_000 })]],
    [signal('after', { bookmaker: 'MelBet', eventId: 'event-after', outcomeKey: 'w1', odds: 2, createdAt: 1_000, providerAt: 900 }), [verification('after', 1.8, { observedAt: 2_000 })]],
    [signal('different', { eventId: 'event-different', outcomeKey: 'w2', odds: 2, createdAt: 1_000, providerAt: 900 }), [verification('different', 1.8, { observedAt: 5_000 })]],
    [signal('exact', { bookmaker: 'MelBet', eventId: 'event-exact', outcomeKey: 'w1', odds: 2, createdAt: 1_000, providerAt: 900 }), [verification('exact', 2, { observedAt: 5_000 })]],
    [signal('missing', { eventId: 'event-missing', outcomeKey: 'w2', odds: 2, createdAt: 1_000, providerAt: 900 }), [verification('missing', 1.8, { observedAt: 5_000 })]]
  ];
  const report = buildVerificationReport({ calibrationState: state(rows), quoteObservations: [
    quote('event-before', 'PARI', 'w2', 1.8, 2_000, 1_900),
    quote('event-after', 'MelBet', 'w1', 1.8, 3_000, 2_900),
    quote('event-different', 'PARI', 'w2', 1.5, 2_000, 1_900),
    quote('event-different', 'PARI', 'w2', 1.5, 3_000, 2_900),
    quote('event-exact', 'MelBet', 'w1', 1.6, 2_000, 1_900)
  ] });
  const evolution = report.postSignalQuoteEvolution;
  assert.equal(evolution.records.find((row) => row.signalId === 'before').classification, 'PROVIDER_CAUGHT_UP_BEFORE_MANUAL_CHECK');
  assert.equal(evolution.records.find((row) => row.signalId === 'after').classification, 'PROVIDER_CAUGHT_UP_AFTER_MANUAL_CHECK');
  assert.equal(evolution.records.find((row) => row.signalId === 'different').classification, 'PROVIDER_REMAINED_DIFFERENT');
  assert.equal(evolution.records.find((row) => row.signalId === 'exact').classification, 'MANUAL_ODDS_ALREADY_MATCHED_SIGNAL');
  assert.equal(evolution.records.find((row) => row.signalId === 'missing').classification, 'NO_POST_SIGNAL_HISTORY');
  assert.equal(evolution.byBookmaker.PARI.providerChangedWithin[2000].count, 2);
  assert.equal(evolution.byBookmaker.MelBet.postSignalHistoryAvailable, 2);
});

test('post-signal evolution separates repeated odds, changed odds, and source timestamp changes without heuristic linkage', () => {
  const item = signal('timeline', { eventId: 'e', outcomeKey: 'w1', odds: 2, createdAt: 1_000, providerAt: 900 });
  const report = buildVerificationReport({ calibrationState: state([[item, [verification('timeline', 1.7, { observedAt: 8_000 })]]]), quoteObservations: [
    quote('e', 'PARI', 'w1', 2, 1_500, 900),
    quote('e', 'PARI', 'w1', 2, 2_000, 1_900),
    quote('e', 'PARI', 'w1', 1.7, 3_000, 2_900),
    quote('wrong-event', 'PARI', 'w1', 1.7, 1_100, 1_000),
    quote('e', 'PARI', 'w2', 1.7, 1_100, 1_000)
  ] });
  const record = report.postSignalQuoteEvolution.records[0];
  assert.equal(record.timeline.length, 3);
  assert.equal(record.timeline[0].oddsChangedFromSignal, false);
  assert.equal(record.timeline[0].sourceTimestampChangedFromSignal, false);
  assert.equal(record.timeline[1].sourceTimestampChangedFromSignal, true);
  assert.equal(record.timeline[1].oddsChangedFromSignal, false);
  assert.equal(record.timeline[2].oddsChangedFromSignal, true);
  assert.equal(record.firstChangedOddsAt, 3_000);
  assert.equal(record.timeToFirstOddsChangeMs, 2_000);
  assert.equal(record.timeToFirstSourceTimestampChangeMs, 1_000);
  assert.equal(record.windows[1000].odds, 2);
});
