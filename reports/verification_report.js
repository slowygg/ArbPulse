import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const finite = (value) => value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
const BOOKMAKERS = ['PARI', 'MelBet', 'BetBoom', 'Marathon', 'UNKNOWN'];
const PHASES = ['LIVE', 'PREMATCH', 'UNKNOWN'];
const EPSILON = 1e-6;

function canonicalBookmaker(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'pari') return 'PARI';
  if (text === 'melbet') return 'MelBet';
  if (text === 'betboom') return 'BetBoom';
  if (text === 'marathon') return 'Marathon';
  return 'UNKNOWN';
}

function canonicalPhase(value) {
  const text = String(value ?? '').trim().toUpperCase();
  return text === 'LIVE' || text === 'PREMATCH' ? text : 'UNKNOWN';
}

function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))];
}

function numericStats(values) {
  const usable = values.filter(Number.isFinite);
  return { samples: usable.length, median: percentile(usable, 0.5), p75: percentile(usable, 0.75), p90: percentile(usable, 0.9) };
}

function percent(count, total) { return total ? (count / total) * 100 : null; }
function sampleClass(count) { return count < 5 ? 'INSUFFICIENT_SAMPLE' : count < 20 ? 'SMALL_SAMPLE' : 'LARGER_SAMPLE'; }

function oddsDirection(signalOdds, actualOdds) {
  const delta = actualOdds - signalOdds;
  if (Math.abs(delta) <= EPSILON) return 'SAME';
  return delta < 0 ? 'LOWER' : 'HIGHER';
}

function differenceBucket(relativeMagnitudePct, direction) {
  if (direction === 'SAME') return 'EXACT';
  if (relativeMagnitudePct <= 1) return 'GT_0_TO_1_PCT';
  if (relativeMagnitudePct <= 2) return 'GT_1_TO_2_PCT';
  if (relativeMagnitudePct <= 5) return 'GT_2_TO_5_PCT';
  return 'GT_5_PCT';
}

function delayBucket(delayMs) {
  if (!Number.isFinite(delayMs) || delayMs < 0) return 'UNKNOWN';
  if (delayMs <= 2_000) return '0_TO_2_SEC';
  if (delayMs <= 5_000) return '2_TO_5_SEC';
  if (delayMs <= 10_000) return '5_TO_10_SEC';
  if (delayMs <= 20_000) return '10_TO_20_SEC';
  if (delayMs <= 60_000) return '20_TO_60_SEC';
  return '60_PLUS_SEC';
}

function quoteAgeBucket(ageMs) {
  if (!Number.isFinite(ageMs) || ageMs < 0) return 'UNKNOWN';
  if (ageMs <= 2_000) return '0_TO_2_SEC';
  if (ageMs <= 5_000) return '2_TO_5_SEC';
  if (ageMs <= 15_000) return '5_TO_15_SEC';
  if (ageMs <= 30_000) return '15_TO_30_SEC';
  if (ageMs <= 60_000) return '30_TO_60_SEC';
  return '60_PLUS_SEC';
}

function emptyDataQuality() {
  return { duplicateSignalIds: [], missingSignalSnapshots: [], verificationWithoutOriginal: [], multipleVerificationResults: [], v2Incomplete: [], ignoredAutomaticVerifications: 0 };
}

function verificationIdentity(verification) {
  return [verification?.signalId, verification?.observedAt, verification?.actualBookmakerOdds, verification?.status, verification?.verificationType ?? 'MANUAL'].join('|');
}

function legacyRows(state = {}) {
  const signals = state?.signals && typeof state.signals === 'object' ? state.signals : {};
  const issues = emptyDataQuality();
  const nested = new Set();
  const rows = [];
  for (const [objectKey, signal] of Object.entries(signals)) {
    const signalId = String(signal?.signalId ?? objectKey);
    if (signal?.signalId && signal.signalId !== objectKey) issues.duplicateSignalIds.push({ objectKey, signalId });
    const manual = (Array.isArray(signal?.verifications) ? signal.verifications : []).filter((verification) => {
      const automatic = String(verification?.verificationType ?? '').startsWith('AUTOMATIC');
      if (automatic) issues.ignoredAutomaticVerifications += 1;
      return !automatic;
    });
    if (manual.length > 1) issues.multipleVerificationResults.push({ signalId, count: manual.length, source: 'LEGACY' });
    for (const verification of manual) {
      nested.add(verificationIdentity(verification));
      rows.push(normalizeRow({ signal, verification, signalId, source: 'LEGACY' }));
    }
  }
  for (const verification of Array.isArray(state?.verifications) ? state.verifications : []) {
    if (String(verification?.verificationType ?? '').startsWith('AUTOMATIC')) continue;
    const id = verificationIdentity(verification);
    if (nested.has(id)) continue;
    if (!signals[verification?.signalId]) issues.verificationWithoutOriginal.push({ signalId: verification?.signalId ?? null, source: 'LEGACY' });
    else issues.multipleVerificationResults.push({ signalId: verification.signalId, count: 1, source: 'LEGACY_TOP_LEVEL_ONLY' });
  }
  return { rows, signals, issues };
}

function journalFiles(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => join(root, entry.name)).sort();
}

function readV2Events(root, session) {
  const events = [];
  const diagnostics = [];
  for (const file of journalFiles(root)) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (event?.schemaVersion !== 2) continue;
        if (session && event.sessionId !== session) continue;
        events.push({ ...event, _file: file, _line: index + 1 });
      } catch {
        diagnostics.push({ file, line: index + 1, reason: 'MALFORMED_JSON' });
      }
    }
  }
  return { events, diagnostics };
}

function v2Rows(events, legacySignals) {
  const attempts = new Map(); const sends = new Map(); const manual = new Map(); const issues = emptyDataQuality();
  for (const event of events) {
    const signalId = event?.payload?.signalId;
    if (!signalId) continue;
    if (event.eventType === 'TELEGRAM_ALERT_ATTEMPT') attempts.set(signalId, event);
    if (event.eventType === 'TELEGRAM_ALERT_SENT') sends.set(signalId, event);
    if (event.eventType === 'MANUAL_VERIFY_RESULT') {
      const list = manual.get(signalId) ?? [];
      list.push(event); manual.set(signalId, list);
    }
  }
  const rows = [];
  for (const [signalId, results] of manual) {
    if (results.length > 1) issues.multipleVerificationResults.push({ signalId, count: results.length, source: 'V2' });
    const snapshot = legacySignals[signalId] ?? null;
    const attempt = attempts.get(signalId); const sent = sends.get(signalId);
    if (!snapshot && !attempt) issues.missingSignalSnapshots.push({ signalId, source: 'V2' });
    for (const event of results) {
      const payload = event.payload ?? {}; const result = payload.result ?? {};
      const verification = {
        signalId, observedAt: finite(payload.manualObservedAt ?? event.recordedAt), actualBookmakerOdds: finite(payload.actualBookmakerOdds ?? result.actualBookmakerOdds),
        status: result.status ?? null, verificationRawRoiPct: finite(result.verificationRawRoiPct), signalRawRoiPct: finite(result.signalRawRoiPct),
        roiDecayPct: finite(result.roiDecayPct ?? result.roiDecayPctPoints), survived: typeof result.survived === 'boolean' ? result.survived : (typeof result.arbSurvived === 'boolean' ? result.arbSurvived : null),
        manualDelayMs: finite(result.manualDelayMs)
      };
      const signal = snapshot ?? {
        signalId, signalCreatedAt: finite(attempt?.recordedAt ?? payload.at), telegramAttemptAt: finite(attempt?.recordedAt), telegramSentAt: finite(sent?.recordedAt),
        bookmaker: attempt?.payload?.bookmaker ?? null, phase: payload.phase ?? attempt?.payload?.phase ?? null, discipline: attempt?.payload?.discipline ?? null,
        rawRoiPct: finite(attempt?.payload?.rawArbRoiPct), bookmakerOdds: finite(result.signalBookmakerOdds), bookmakerProviderTimestamp: null
      };
      const row = normalizeRow({ signal, verification, signalId, source: 'V2', attempt, sent });
      if (!Number.isFinite(row.signalOdds) || !Number.isFinite(row.actualOdds)) issues.v2Incomplete.push({ signalId, reason: 'MISSING_ODDS' });
      rows.push(row);
    }
  }
  return { rows, issues, pipelineEvents: { attempts, sends } };
}

function normalizeRow({ signal = {}, verification = {}, signalId, source, attempt = null, sent = null }) {
  const signalAt = finite(signal.signalCreatedAt ?? signal.telegramAttemptAt ?? attempt?.recordedAt);
  const sentAt = finite(signal.telegramSentAt ?? sent?.recordedAt);
  const observedAt = finite(verification.observedAt);
  const signalOdds = finite(verification.signalBookmakerOdds ?? signal.bookmakerOdds);
  const actualOdds = finite(verification.actualBookmakerOdds);
  const relativeDeltaPct = signalOdds && actualOdds ? ((actualOdds / signalOdds) - 1) * 100 : null;
  const absoluteDelta = signalOdds != null && actualOdds != null ? actualOdds - signalOdds : null;
  const direction = signalOdds != null && actualOdds != null ? oddsDirection(signalOdds, actualOdds) : 'UNKNOWN';
  const quoteSourceTimestamp = finite(signal.bookmakerProviderTimestamp);
  const verificationRoi = finite(verification.verificationRawRoiPct);
  const signalRawRoi = finite(verification.signalRawRoiPct ?? signal.rawRoiPct);
  const survived = verificationRoi === null ? null : (typeof verification.survived === 'boolean' ? verification.survived : (typeof verification.arbSurvived === 'boolean' ? verification.arbSurvived : verificationRoi > 0));
  return {
    signalId: String(signalId ?? verification.signalId ?? ''), source, candidateId: signal.candidateId ?? null,
    bookmaker: canonicalBookmaker(signal.bookmaker), discipline: signal.discipline ?? null, phase: canonicalPhase(signal.phase),
    signalAt, sentAt, observedAt, signalOdds, actualOdds, absoluteOddsDelta: absoluteDelta,
    absoluteOddsDifference: absoluteDelta === null ? null : Math.abs(absoluteDelta), relativeOddsDeltaPct: relativeDeltaPct,
    relativeOddsDifferencePct: relativeDeltaPct === null ? null : Math.abs(relativeDeltaPct), direction,
    oddsDifferenceBucket: relativeDeltaPct === null ? 'UNKNOWN' : differenceBucket(Math.abs(relativeDeltaPct), direction),
    manualDelayMs: signalAt !== null && observedAt !== null ? Math.max(0, observedAt - signalAt) : null,
    manualOpenDelayFromSentMs: sentAt !== null && observedAt !== null ? Math.max(0, observedAt - sentAt) : finite(verification.manualDelayMs),
    signalQuoteAgeMs: quoteSourceTimestamp !== null && signalAt !== null && signalAt >= quoteSourceTimestamp ? signalAt - quoteSourceTimestamp : null,
    signalRawRoiPct: signalRawRoi, verificationRawRoiPct: verificationRoi,
    roiDecayPctPoints: finite(verification.roiDecayPct ?? verification.roiDecayPctPoints) ?? (signalRawRoi !== null && verificationRoi !== null ? verificationRoi - signalRawRoi : null),
    arbSurvived: survived, verificationStatus: verification.status ?? null
  };
}

function metrics(rows) {
  const eligible = rows.filter((row) => Number.isFinite(row.signalOdds) && Number.isFinite(row.actualOdds));
  const exact = eligible.filter((row) => row.direction === 'SAME').length;
  const lower = eligible.filter((row) => row.direction === 'LOWER').length;
  const higher = eligible.filter((row) => row.direction === 'HIGHER').length;
  const roiRows = eligible.filter((row) => Number.isFinite(row.verificationRawRoiPct));
  const survived = roiRows.filter((row) => row.arbSurvived === true).length;
  const threshold = (value) => roiRows.filter((row) => row.verificationRawRoiPct >= value).length;
  const bucketCounts = Object.fromEntries(['EXACT', 'GT_0_TO_1_PCT', 'GT_1_TO_2_PCT', 'GT_2_TO_5_PCT', 'GT_5_PCT', 'UNKNOWN'].map((name) => [name, 0]));
  for (const row of eligible) bucketCounts[row.oddsDifferenceBucket] = (bucketCounts[row.oddsDifferenceBucket] ?? 0) + 1;
  return {
    samples: eligible.length, sampleSize: sampleClass(eligible.length), exact: { count: exact, pct: percent(exact, eligible.length) },
    atMost1Pct: { count: exact + bucketCounts.GT_0_TO_1_PCT, pct: percent(exact + bucketCounts.GT_0_TO_1_PCT, eligible.length) },
    atMost2Pct: { count: exact + bucketCounts.GT_0_TO_1_PCT + bucketCounts.GT_1_TO_2_PCT, pct: percent(exact + bucketCounts.GT_0_TO_1_PCT + bucketCounts.GT_1_TO_2_PCT, eligible.length) },
    atMost5Pct: { count: exact + bucketCounts.GT_0_TO_1_PCT + bucketCounts.GT_1_TO_2_PCT + bucketCounts.GT_2_TO_5_PCT, pct: percent(exact + bucketCounts.GT_0_TO_1_PCT + bucketCounts.GT_1_TO_2_PCT + bucketCounts.GT_2_TO_5_PCT, eligible.length) },
    differenceBuckets: bucketCounts,
    direction: { lower: { count: lower, pct: percent(lower, eligible.length) }, same: { count: exact, pct: percent(exact, eligible.length) }, higher: { count: higher, pct: percent(higher, eligible.length) } },
    relativeOddsDeltaPct: numericStats(eligible.map((row) => row.relativeOddsDeltaPct)),
    relativeOddsDifferencePct: numericStats(eligible.map((row) => row.relativeOddsDifferencePct)),
    absoluteOddsDifference: numericStats(eligible.map((row) => row.absoluteOddsDifference)),
    manualDelayMs: numericStats(eligible.map((row) => row.manualDelayMs)),
    roiDecayPctPoints: numericStats(roiRows.map((row) => row.roiDecayPctPoints)),
    arbSurvived: { eligible: roiRows.length, count: survived, pct: percent(survived, roiRows.length), roiAbove0: survived, roiAtLeast0_5: threshold(0.5), roiAtLeast1: threshold(1) }
  };
}

function grouped(rows, key, knownKeys) {
  const result = Object.fromEntries(knownKeys.map((name) => [name, metrics([])]));
  for (const name of knownKeys) result[name] = metrics(rows.filter((row) => key(row) === name));
  return result;
}

function bookmakerPhase(rows) {
  const result = {};
  for (const bookmaker of BOOKMAKERS) for (const phase of PHASES) result[`${bookmaker} ${phase}`] = metrics(rows.filter((row) => row.bookmaker === bookmaker && row.phase === phase));
  return result;
}

function bucketed(rows, bucket, labels) {
  const result = {};
  for (const label of labels) result[label] = metrics(rows.filter((row) => bucket(row) === label));
  return result;
}

function sourceAgeSplit(rows) {
  const withAge = rows.filter((row) => Number.isFinite(row.signalQuoteAgeMs));
  const fresh = withAge.filter((row) => row.signalQuoteAgeMs <= 5_000);
  const old = withAge.filter((row) => row.signalQuoteAgeMs > 5_000);
  return { total: rows.length, withSourceAge: withAge.length, withoutSourceAge: rows.length - withAge.length, sourceAgeAtMost5s: metrics(fresh), sourceAgeOver5s: metrics(old) };
}

function averageRanks(values) {
  const ranked = values.map((value, index) => ({ value, index })).sort((left, right) => left.value - right.value);
  const result = Array(values.length);
  let start = 0;
  while (start < ranked.length) {
    let end = start;
    while (end + 1 < ranked.length && ranked[end + 1].value === ranked[start].value) end += 1;
    const rank = (start + 1 + end + 1) / 2;
    for (let index = start; index <= end; index += 1) result[ranked[index].index] = rank;
    start = end + 1;
  }
  return result;
}

function spearman(rows) {
  const pairs = rows.filter((row) => Number.isFinite(row.signalQuoteAgeMs) && Number.isFinite(row.relativeOddsDifferencePct));
  if (pairs.length < 5) return { samples: pairs.length, sampleSize: sampleClass(pairs.length), coefficient: null, method: 'INSUFFICIENT_NUMERIC_OBSERVATIONS' };
  const x = averageRanks(pairs.map((row) => row.signalQuoteAgeMs)); const y = averageRanks(pairs.map((row) => row.relativeOddsDifferencePct));
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const meanX = mean(x); const meanY = mean(y);
  const numerator = x.reduce((sum, value, index) => sum + (value - meanX) * (y[index] - meanY), 0);
  const denominator = Math.sqrt(x.reduce((sum, value) => sum + (value - meanX) ** 2, 0) * y.reduce((sum, value) => sum + (value - meanY) ** 2, 0));
  return { samples: pairs.length, sampleSize: sampleClass(pairs.length), coefficient: denominator ? numerator / denominator : null, method: denominator ? 'SPEARMAN_RANK_DESCRIPTIVE' : 'NO_RANK_VARIATION' };
}

function flagOutliers(rows) {
  const values = rows.map((row) => row.signalRawRoiPct).filter(Number.isFinite).sort((left, right) => left - right);
  if (values.length < 4) return { rule: 'RAW_ROI_IQR_REQUIRES_AT_LEAST_4_SAMPLES', threshold: null, rows: rows.map((row) => ({ ...row, outlier: false })) };
  const q1 = percentile(values, 0.25); const q3 = percentile(values, 0.75); const iqr = q3 - q1;
  if (!(iqr > 0)) return { rule: 'RAW_ROI_IQR_ZERO_NO_OUTLIER_FLAG', threshold: null, rows: rows.map((row) => ({ ...row, outlier: false })) };
  const threshold = q3 + 1.5 * iqr;
  return { rule: 'RAW_ROI_GT_Q3_PLUS_1_5_IQR', threshold, rows: rows.map((row) => ({ ...row, outlier: Number.isFinite(row.signalRawRoiPct) && row.signalRawRoiPct > threshold })) };
}

function pipelineTiming(events) {
  const delivery = events.filter((event) => event.eventType === 'TELEGRAM_ALERT_SENT' && event.payload?.timing);
  if (!delivery.length) return { status: 'NOT_AVAILABLE_FOR_LEGACY_RUNTIME', samples: 0, cardRenderMs: numericStats([]), telegramSendMs: numericStats([]) };
  const duration = (end, start) => Number.isFinite(finite(end)) && Number.isFinite(finite(start)) ? Math.max(0, finite(end) - finite(start)) : null;
  return {
    status: 'AVAILABLE', samples: delivery.length,
    cardRenderMs: numericStats(delivery.map((event) => duration(event.payload?.timing?.cardRenderedAt, event.payload?.timing?.cardRenderStartedAt))),
    telegramSendMs: numericStats(delivery.map((event) => duration(event.payload?.timing?.telegramSendFinishedAt, event.payload?.timing?.telegramSendStartedAt)))
  };
}

function combinedIssues(...sets) {
  const all = emptyDataQuality();
  for (const set of sets) for (const [key, value] of Object.entries(set ?? {})) all[key] = Array.isArray(value) ? [...all[key], ...value] : (all[key] ?? 0) + (value ?? 0);
  return all;
}

export function buildVerificationReport({ calibrationState = {}, evidenceEvents = [], evidenceDiagnostics = [], session = null } = {}) {
  const legacy = legacyRows(calibrationState);
  const v2 = v2Rows(evidenceEvents, legacy.signals);
  const v2SignalIds = new Set(v2.rows.map((row) => row.signalId));
  // Legacy records contain no soak/session identity. A requested V2 session therefore
  // uses only V2-linked rows; if none exist we transparently fall back to all legacy rows.
  const allRows = session && v2.rows.length ? v2.rows : [...v2.rows, ...legacy.rows.filter((row) => !v2SignalIds.has(row.signalId))];
  const uniqueRows = []; const issues = combinedIssues(legacy.issues, v2.issues);
  for (const row of allRows) {
    if (!row.signalId) { issues.verificationWithoutOriginal.push({ signalId: null, source: row.source }); continue; }
    if (allRows.filter((candidate) => candidate.signalId === row.signalId).length > 1) continue;
    uniqueRows.push(row);
  }
  const outliers = flagOutliers(uniqueRows);
  const rows = outliers.rows;
  const valid = rows.filter((row) => Number.isFinite(row.signalOdds) && Number.isFinite(row.actualOdds));
  const selectedSources = { v2Rows: v2.rows.length, legacyRows: legacy.rows.length, usedV2: uniqueRows.filter((row) => row.source === 'V2').length, usedLegacy: uniqueRows.filter((row) => row.source === 'LEGACY').length };
  return {
    reportVersion: 1, dataSource: { primary: selectedSources.usedV2 ? 'Evidence Journal V2 (preferred) with legacy snapshot enrichment where available' : 'CalibrationStore legacy snapshots: data/calibration/signals.json', ...selectedSources, sessionLinkage: session && v2.rows.length ? 'AVAILABLE_V2_ONLY' : 'UNAVAILABLE' },
    interpretation: 'Manual verification measures the combined observed result after provider timing, ArbPulse processing, Telegram preparation/delivery, and human reaction time. It does not directly measure API-Sport or bookmaker API latency.',
    totals: { totalSignals: Object.keys(legacy.signals).length, manualVerificationRecords: allRows.length, validManualVerifications: valid.length, excludedAmbiguousSignals: allRows.length - uniqueRows.length, automaticVerificationsIgnored: issues.ignoredAutomaticVerifications },
    dataQuality: { ...issues, evidenceDiagnostics, sampleSize: sampleClass(valid.length), outlierRule: outliers.rule, outlierThresholdRawRoiPct: outliers.threshold, outliers: rows.filter((row) => row.outlier).map((row) => ({ signalId: row.signalId, signalRawRoiPct: row.signalRawRoiPct })) },
    summary: metrics(valid), byBookmaker: grouped(valid, (row) => row.bookmaker, BOOKMAKERS), byPhase: grouped(valid, (row) => row.phase, PHASES), bookmakerByPhase: bookmakerPhase(valid),
    byManualDelay: bucketed(valid, (row) => delayBucket(row.manualDelayMs), ['0_TO_2_SEC', '2_TO_5_SEC', '5_TO_10_SEC', '10_TO_20_SEC', '20_TO_60_SEC', '60_PLUS_SEC', 'UNKNOWN']),
    bySignalQuoteAge: bucketed(valid, (row) => quoteAgeBucket(row.signalQuoteAgeMs), ['0_TO_2_SEC', '2_TO_5_SEC', '5_TO_15_SEC', '15_TO_30_SEC', '30_TO_60_SEC', '60_PLUS_SEC', 'UNKNOWN']),
    byBookmakerQuoteAge: Object.fromEntries(BOOKMAKERS.map((bookmaker) => [bookmaker, bucketed(valid.filter((row) => row.bookmaker === bookmaker), (row) => quoteAgeBucket(row.signalQuoteAgeMs), ['0_TO_2_SEC', '2_TO_5_SEC', '5_TO_15_SEC', '15_TO_30_SEC', '30_TO_60_SEC', '60_PLUS_SEC', 'UNKNOWN'])])),
    sourceAgeCoverage: { validManualVerifications: valid.length, withSourceAge: valid.filter((row) => Number.isFinite(row.signalQuoteAgeMs)).length, withoutSourceAge: valid.filter((row) => !Number.isFinite(row.signalQuoteAgeMs)).length },
    sourceAgeComparison: { overall: sourceAgeSplit(valid), PARI: sourceAgeSplit(valid.filter((row) => row.bookmaker === 'PARI')), MelBet: sourceAgeSplit(valid.filter((row) => row.bookmaker === 'MelBet')) },
    sourceAgeAssociation: { overall: spearman(valid), PARI: spearman(valid.filter((row) => row.bookmaker === 'PARI')), MelBet: spearman(valid.filter((row) => row.bookmaker === 'MelBet')), interpretation: 'Descriptive association only. Quote source age and manual verification delay are distinct fields and neither establishes provider or bookmaker latency.' },
    largeMismatchCases: valid.filter((row) => row.relativeOddsDifferencePct > 5).map((row) => ({ signalId: row.signalId, bookmaker: row.bookmaker, signalOdds: row.signalOdds, actualOdds: row.actualOdds, relativeOddsDifferencePct: row.relativeOddsDifferencePct, relativeOddsDeltaPct: row.relativeOddsDeltaPct, signalQuoteAgeMs: row.signalQuoteAgeMs, manualVerificationDelayMs: row.manualDelayMs })).sort((left, right) => right.relativeOddsDifferencePct - left.relativeOddsDifferencePct),
    exactMatchCases: valid.filter((row) => row.direction === 'SAME').map((row) => ({ signalId: row.signalId, bookmaker: row.bookmaker, signalOdds: row.signalOdds, actualOdds: row.actualOdds, signalQuoteAgeMs: row.signalQuoteAgeMs, manualVerificationDelayMs: row.manualDelayMs })).sort((left, right) => (left.signalQuoteAgeMs ?? Infinity) - (right.signalQuoteAgeMs ?? Infinity)),
    allSamples: metrics(valid), withoutFlaggedOutliers: metrics(valid.filter((row) => !row.outlier)), alertPipelineTiming: pipelineTiming(evidenceEvents), rows
  };
}

export function loadVerificationInputs({ calibrationFile = resolve('data/calibration/signals.json'), evidenceRoot = resolve('data/evidence'), session = null } = {}) {
  let calibrationState = {};
  if (existsSync(calibrationFile)) { try { calibrationState = JSON.parse(readFileSync(calibrationFile, 'utf8')); } catch { calibrationState = {}; } }
  const evidence = readV2Events(evidenceRoot, session);
  return { calibrationState, evidenceEvents: evidence.events, evidenceDiagnostics: evidence.diagnostics, session };
}

const pretty = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : 'N/A';
const countPct = (value) => `${value?.count ?? 0}/${value?.pct === null || value?.pct === undefined ? 'N/A' : `${pretty(value.pct)}%`}`;

export function formatVerificationReport(report) {
  const line = (name, metric) => `${name}: n=${metric.samples}; exact=${countPct(metric.exact)}; <=1%=${countPct(metric.atMost1Pct)}; <=2%=${countPct(metric.atMost2Pct)}; <=5%=${countPct(metric.atMost5Pct)}; lower=${countPct(metric.direction.lower)}; same=${countPct(metric.direction.same)}; higher=${countPct(metric.direction.higher)}; median relative delta=${pretty(metric.relativeOddsDeltaPct.median)}%; median delay=${pretty(metric.manualDelayMs.median)}ms; survived=${countPct(metric.arbSurvived)}`;
  const output = [
    'MANUAL VERIFICATION / BOOKMAKER CALIBRATION REPORT',
    '', 'SUMMARY', `data source: ${report.dataSource.primary}`, `SESSION_LINKAGE: ${report.dataSource.sessionLinkage}`, `manual verified signals: ${report.totals.validManualVerifications}`, `sample size: ${report.dataQuality.sampleSize}`,
    '', 'DATA QUALITY', `duplicate signal IDs: ${report.dataQuality.duplicateSignalIds.length}`, `missing signal snapshots: ${report.dataQuality.missingSignalSnapshots.length}`, `verification without original: ${report.dataQuality.verificationWithoutOriginal.length}`, `multiple verification results: ${report.dataQuality.multipleVerificationResults.length}`, `outlier rule: ${report.dataQuality.outlierRule}`, `flagged outliers: ${report.dataQuality.outliers.length}`,
    '', 'BY BOOKMAKER', ...BOOKMAKERS.map((name) => line(name, report.byBookmaker[name])),
    '', 'PARI VS MELBET', line('PARI', report.byBookmaker.PARI), line('MelBet', report.byBookmaker.MelBet),
    '', 'BY PHASE', ...PHASES.map((name) => line(name, report.byPhase[name])),
    '', 'BOOKMAKER x PHASE', ...['PARI LIVE', 'PARI PREMATCH', 'MelBet LIVE', 'MelBet PREMATCH', 'BetBoom LIVE', 'BetBoom PREMATCH', 'Marathon LIVE', 'Marathon PREMATCH'].map((name) => line(name, report.bookmakerByPhase[name])),
    '', 'BY MANUAL DELAY', ...Object.entries(report.byManualDelay).map(([name, metric]) => line(name, metric)),
    '', 'BY SIGNAL QUOTE AGE', ...Object.entries(report.bySignalQuoteAge).map(([name, metric]) => line(name, metric)),
    '', 'PARI SOURCE AGE <=5s VS >5s', line('PARI <=5s', report.sourceAgeComparison.PARI.sourceAgeAtMost5s), line('PARI >5s', report.sourceAgeComparison.PARI.sourceAgeOver5s),
    '', 'MELBET SOURCE AGE <=5s VS >5s', line('MelBet <=5s', report.sourceAgeComparison.MelBet.sourceAgeAtMost5s), line('MelBet >5s', report.sourceAgeComparison.MelBet.sourceAgeOver5s),
    '', 'SOURCE AGE ASSOCIATION', `overall: ${report.sourceAgeAssociation.overall.method}; n=${report.sourceAgeAssociation.overall.samples}; rho=${pretty(report.sourceAgeAssociation.overall.coefficient, 3)}`,
    '', 'LARGE MISMATCH CASES (>5%)', ...(report.largeMismatchCases.length ? report.largeMismatchCases.map((row) => `${row.bookmaker} ${row.signalId}: ${row.signalOdds} -> ${row.actualOdds}; ${pretty(row.relativeOddsDeltaPct)}%; sourceAge=${pretty(row.signalQuoteAgeMs)}ms; manualDelay=${pretty(row.manualVerificationDelayMs)}ms`) : ['none']),
    '', 'EXACT MATCH CASES', ...(report.exactMatchCases.length ? report.exactMatchCases.map((row) => `${row.bookmaker} ${row.signalId}: odds=${row.signalOdds}; sourceAge=${pretty(row.signalQuoteAgeMs)}ms; manualDelay=${pretty(row.manualVerificationDelayMs)}ms`) : ['none']),
    '', 'ROI SURVIVAL', `verification ROI eligible: ${report.summary.arbSurvived.eligible}`, `ROI > 0%: ${report.summary.arbSurvived.roiAbove0}`, `ROI >= 0.5%: ${report.summary.arbSurvived.roiAtLeast0_5}`, `ROI >= 1%: ${report.summary.arbSurvived.roiAtLeast1}`,
    '', 'ALERT PIPELINE TIMING', report.alertPipelineTiming.status,
    '', 'LIMITATIONS', report.interpretation
  ];
  return output.join('\n');
}
