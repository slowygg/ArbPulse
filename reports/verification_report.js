import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { scanJsonl } from '../evidence/jsonl.js';

const finite = (value) => value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
const BOOKMAKERS = ['PARI', 'MelBet', 'BetBoom', 'Marathon', 'UNKNOWN'];
const PHASES = ['LIVE', 'PREMATCH', 'UNKNOWN'];
const EPSILON = 1e-6;
const POST_SIGNAL_WINDOWS_MS = [1_000, 2_000, 3_000, 5_000, 10_000, 15_000, 30_000, 60_000];
const POST_SIGNAL_WINDOW_TOLERANCE_MS = 2_000;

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

async function readV2Events(root, session) {
  const events = []; const diagnostics = []; const quoteReferences = new Set(); const quoteKeys = new Set();
  const accept = (event) => event?.schemaVersion === 2 && (!session || event.sessionId === session);
  for (const file of journalFiles(root)) await scanJsonl(file, {
    onRecord: async (event, meta) => {
      if (!accept(event)) return;
      if (event.eventType !== 'BOOKMAKER_QUOTE_VERSION') {
        events.push({ ...event, _file: file, _line: meta.line });
        if (event.payload?.bookmakerQuoteEventId) quoteReferences.add(event.payload.bookmakerQuoteEventId);
      }
    },
    onMalformed: async (issue) => diagnostics.push({ file, line: issue.line, reason: issue.final ? 'PARTIAL_FINAL_JSON' : 'MALFORMED_JSON' })
  });
  // First collect only original quote references, then retain quote versions for
  // exactly those event/bookmaker/outcome identities. This keeps future journals bounded.
  for (const file of journalFiles(root)) await scanJsonl(file, { onRecord: async (event, meta) => {
    if (!accept(event) || event.eventType !== 'BOOKMAKER_QUOTE_VERSION' || !quoteReferences.has(event.eventId)) return;
    events.push({ ...event, _file: file, _line: meta.line });
    const p = event.payload ?? {}; quoteKeys.add(`${p.eventId}|${canonicalBookmaker(p.bookmaker)}|${String(p.outcomeKey ?? '').toLowerCase()}`);
  }});
  for (const file of journalFiles(root)) await scanJsonl(file, { onRecord: async (event, meta) => {
    if (!accept(event) || event.eventType !== 'BOOKMAKER_QUOTE_VERSION') return;
    const p = event.payload ?? {}; const key = `${p.eventId}|${canonicalBookmaker(p.bookmaker)}|${String(p.outcomeKey ?? '').toLowerCase()}`;
    if (quoteKeys.has(key) && !events.some((item) => item.eventId === event.eventId)) events.push({ ...event, _file: file, _line: meta.line });
  }});
  return { events, diagnostics };
}

function quoteIdentity(observation) {
  return [observation.eventId, observation.bookmaker, observation.outcomeKey, observation.observedAt, observation.providerSourceTimestamp, observation.odds].join('|');
}

function normalizeQuoteObservation(observation = {}, sourceFile = null) {
  const eventId = observation.eventId ?? observation.providerEventId;
  const bookmaker = canonicalBookmaker(observation.bookmaker ?? observation.bookmakerName ?? observation.bookmakerSlug);
  const outcomeKey = observation.outcomeKey ?? observation.outcomeId;
  const observedAt = finite(observation.localReceivedTimestamp ?? observation.receivedTimestamp ?? observation.wsFrameReceivedTimestamp ?? observation.observedAt);
  const odds = finite(observation.odds);
  if (!eventId || !outcomeKey || bookmaker === 'UNKNOWN' || observedAt === null || odds === null) return null;
  return {
    eventId: String(eventId), bookmaker, outcomeKey: String(outcomeKey).trim().toLowerCase(), odds, observedAt,
    providerSourceTimestamp: finite(observation.providerSourceTimestamp ?? observation.sourceTimestamp),
    wsFrameReceivedTimestamp: finite(observation.wsFrameReceivedTimestamp ?? observation.frameReceivedAt),
    oddsChanged: observation.oddsChanged === true, sourceTimestampChanged: observation.sourceTimestampChanged === true,
    sourceFile
  };
}

async function readSoakQuoteObservations(root, wantedKeys = new Set()) {
  if (!existsSync(root)) return { observations: [], diagnostics: [] };
  const observations = []; const diagnostics = []; const identities = new Set();
  for (const entry of readdirSync(root, { withFileTypes: true }).filter((item) => item.isFile() && item.name.endsWith('.jsonl')).sort((left, right) => left.name.localeCompare(right.name))) {
    const file = join(root, entry.name);
    await scanJsonl(file, { onRecord: async (sample) => {
      for (const raw of sample?.health?.services?.bookmaker?.recentWinnerQuoteObservations ?? []) {
        const observation = normalizeQuoteObservation(raw, file);
        if (!observation) continue;
        const key = `${observation.eventId}|${observation.bookmaker}|${observation.outcomeKey}`;
        if (wantedKeys.size && !wantedKeys.has(key)) continue;
        const identity = quoteIdentity(observation);
        if (identities.has(identity)) continue;
        identities.add(identity); observations.push(observation);
      }
    }, onMalformed: async (issue) => diagnostics.push({ file, line: issue.line, reason: issue.final ? 'PARTIAL_FINAL_JSON' : 'MALFORMED_JSON' }) });
  }
  return { observations: observations.sort((left, right) => left.observedAt - right.observedAt), diagnostics };
}

function v2Rows(events, legacySignals) {
  const attempts = new Map(); const sends = new Map(); const manual = new Map(); const quotes = new Map(); const issues = emptyDataQuality();
  for (const event of events) {
    const signalId = event?.payload?.signalId;
    if (event.eventType === 'BOOKMAKER_QUOTE_VERSION') quotes.set(event.eventId, event);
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
    const quote = attempt?.payload?.bookmakerQuoteEventId ? quotes.get(attempt.payload.bookmakerQuoteEventId) ?? null : null;
    if (!snapshot && !attempt) issues.missingSignalSnapshots.push({ signalId, source: 'V2' });
    for (const event of results) {
      const payload = event.payload ?? {}; const result = payload.result ?? {};
      const verification = {
        signalId, observedAt: finite(payload.manualObservedAt ?? event.recordedAt), actualBookmakerOdds: finite(payload.actualBookmakerOdds ?? result.actualBookmakerOdds),
        status: result.status ?? null, verificationRawRoiPct: finite(result.verificationRawRoiPct), signalRawRoiPct: finite(result.signalRawRoiPct),
        roiDecayPct: finite(result.roiDecayPct ?? result.roiDecayPctPoints), survived: typeof result.survived === 'boolean' ? result.survived : (typeof result.arbSurvived === 'boolean' ? result.arbSurvived : null),
        manualDelayMs: finite(result.manualDelayMs)
      };
      const signal = {
        ...(snapshot ?? {}), signalId, signalCreatedAt: finite(snapshot?.signalCreatedAt ?? attempt?.recordedAt ?? payload.at), telegramAttemptAt: finite(snapshot?.telegramAttemptAt ?? attempt?.recordedAt), telegramSentAt: finite(snapshot?.telegramSentAt ?? sent?.recordedAt),
        candidateId: snapshot?.candidateId ?? attempt?.payload?.candidateId ?? payload.candidateId ?? null,
        eventId: snapshot?.eventId ?? attempt?.payload?.eventId ?? quote?.payload?.eventId ?? null,
        outcomeKey: snapshot?.outcomeKey ?? attempt?.payload?.outcomeKey ?? quote?.payload?.outcomeKey ?? null,
        bookmakerQuoteEventId: snapshot?.bookmakerQuoteEventId ?? attempt?.payload?.bookmakerQuoteEventId ?? null,
        bookmaker: snapshot?.bookmaker ?? attempt?.payload?.bookmaker ?? quote?.payload?.bookmaker ?? null, phase: snapshot?.phase ?? payload.phase ?? attempt?.payload?.phase ?? null, discipline: snapshot?.discipline ?? attempt?.payload?.discipline ?? null,
        rawRoiPct: finite(snapshot?.rawRoiPct ?? attempt?.payload?.rawArbRoiPct), bookmakerOdds: finite(snapshot?.bookmakerOdds ?? attempt?.payload?.signalBookmakerOdds ?? result.signalBookmakerOdds ?? quote?.payload?.odds),
        bookmakerProviderTimestamp: finite(snapshot?.bookmakerProviderTimestamp ?? attempt?.payload?.providerSourceTimestamp ?? quote?.payload?.providerSourceTimestamp ?? quote?.payload?.sourceTimestamp),
        bookmakerReceivedAt: finite(snapshot?.bookmakerReceivedAt ?? attempt?.payload?.localObservedTimestamp ?? quote?.payload?.localObservedTimestamp ?? quote?.payload?.receivedTimestamp)
      };
      const row = normalizeRow({ signal, verification, signalId, source: 'V2', attempt, sent });
      if (!Number.isFinite(row.signalOdds) || !Number.isFinite(row.actualOdds)) issues.v2Incomplete.push({ signalId, reason: 'MISSING_ODDS' });
      rows.push(row);
    }
  }
  return { rows, issues, pipelineEvents: { attempts, sends, quotes } };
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
    eventId: signal.eventId ?? signal.providerEventId ?? signal.bookmakerEventId ?? null,
    outcomeKey: signal.outcomeKey ?? signal.bookmakerOutcomeKey ?? signal.bookmakerOutcomeId ?? null,
    bookmaker: canonicalBookmaker(signal.bookmaker), discipline: signal.discipline ?? null, phase: canonicalPhase(signal.phase),
    signalAt, sentAt, observedAt, signalOdds, actualOdds, absoluteOddsDelta: absoluteDelta,
    absoluteOddsDifference: absoluteDelta === null ? null : Math.abs(absoluteDelta), relativeOddsDeltaPct: relativeDeltaPct,
    relativeOddsDifferencePct: relativeDeltaPct === null ? null : Math.abs(relativeDeltaPct), direction,
    oddsDifferenceBucket: relativeDeltaPct === null ? 'UNKNOWN' : differenceBucket(Math.abs(relativeDeltaPct), direction),
    manualDelayMs: signalAt !== null && observedAt !== null ? Math.max(0, observedAt - signalAt) : null,
    manualOpenDelayFromSentMs: sentAt !== null && observedAt !== null ? Math.max(0, observedAt - sentAt) : finite(verification.manualDelayMs),
    providerSourceTimestamp: quoteSourceTimestamp,
    signalQuoteAgeMs: quoteSourceTimestamp !== null && signalAt !== null && signalAt >= quoteSourceTimestamp ? signalAt - quoteSourceTimestamp : null,
    signalRawRoiPct: signalRawRoi, verificationRawRoiPct: verificationRoi,
    roiDecayPctPoints: finite(verification.roiDecayPct ?? verification.roiDecayPctPoints) ?? (signalRawRoi !== null && verificationRoi !== null ? verificationRoi - signalRawRoi : null),
    arbSurvived: survived, verificationStatus: verification.status ?? null
  };
}

function quoteLinkKey(row) {
  if (!row.eventId || !row.outcomeKey || row.bookmaker === 'UNKNOWN') return null;
  return [String(row.eventId), row.bookmaker, String(row.outcomeKey).trim().toLowerCase()].join('|');
}

function nearManualLevel(odds, actualOdds) {
  if (!Number.isFinite(odds) || !Number.isFinite(actualOdds) || actualOdds <= 0) return null;
  const difference = Math.abs((odds / actualOdds - 1) * 100);
  if (difference <= EPSILON * 100) return 'EXACT';
  if (difference <= 1) return 'WITHIN_1_PCT';
  if (difference <= 2) return 'WITHIN_2_PCT';
  return null;
}

function nearestObservation(observations, targetAt) {
  const candidates = observations.filter((observation) => Math.abs(observation.observedAt - targetAt) <= POST_SIGNAL_WINDOW_TOLERANCE_MS);
  if (!candidates.length) return null;
  return candidates.sort((left, right) => Math.abs(left.observedAt - targetAt) - Math.abs(right.observedAt - targetAt) || left.observedAt - right.observedAt)[0];
}

function postSignalEvolution(rows, quoteObservations = []) {
  const byLink = new Map();
  for (const quote of quoteObservations) {
    const key = [quote.eventId, quote.bookmaker, quote.outcomeKey].join('|');
    const list = byLink.get(key) ?? [];
    list.push(quote); byLink.set(key, list);
  }
  for (const list of byLink.values()) list.sort((left, right) => left.observedAt - right.observedAt);
  const records = rows.map((row) => {
    const key = quoteLinkKey(row);
    const post = key && Number.isFinite(row.signalAt) ? (byLink.get(key) ?? []).filter((quote) => quote.observedAt >= row.signalAt) : [];
    const timeline = post.map((quote) => ({
      observedAt: quote.observedAt, offsetMs: quote.observedAt - row.signalAt, odds: quote.odds,
      providerSourceTimestamp: quote.providerSourceTimestamp, oddsChanged: quote.oddsChanged,
      sourceTimestampChanged: quote.sourceTimestampChanged,
      oddsChangedFromSignal: Math.abs(quote.odds - row.signalOdds) > EPSILON,
      sourceTimestampChangedFromSignal: Number.isFinite(quote.providerSourceTimestamp) && Number.isFinite(row.providerSourceTimestamp) && quote.providerSourceTimestamp !== row.providerSourceTimestamp,
      manualMatchLevel: nearManualLevel(quote.odds, row.actualOdds)
    }));
    const firstChanged = timeline.find((quote) => quote.oddsChangedFromSignal) ?? null;
    const firstSourceTimestampChange = timeline.find((quote) => quote.sourceTimestampChangedFromSignal) ?? null;
    const firstManualApproach = timeline.find((quote) => quote.manualMatchLevel !== null) ?? null;
    const firstManualExact = timeline.find((quote) => quote.manualMatchLevel === 'EXACT') ?? null;
    const windows = Object.fromEntries(POST_SIGNAL_WINDOWS_MS.map((offsetMs) => {
      const quote = nearestObservation(post, row.signalAt + offsetMs);
      return [offsetMs, quote ? { observedAt: quote.observedAt, offsetMs: quote.observedAt - row.signalAt, odds: quote.odds, providerSourceTimestamp: quote.providerSourceTimestamp, oddsChanged: Math.abs(quote.odds - row.signalOdds) > EPSILON, sourceTimestampChanged: Number.isFinite(quote.providerSourceTimestamp) && Number.isFinite(row.providerSourceTimestamp) && quote.providerSourceTimestamp !== row.providerSourceTimestamp } : null];
    }));
    let classification;
    if (row.direction === 'SAME') classification = 'MANUAL_ODDS_ALREADY_MATCHED_SIGNAL';
    else if (!post.length) classification = 'NO_POST_SIGNAL_HISTORY';
    else if (firstManualApproach && Number.isFinite(row.observedAt) && firstManualApproach.observedAt <= row.observedAt) classification = 'PROVIDER_CAUGHT_UP_BEFORE_MANUAL_CHECK';
    else if (firstManualApproach) classification = 'PROVIDER_CAUGHT_UP_AFTER_MANUAL_CHECK';
    else classification = 'PROVIDER_REMAINED_DIFFERENT';
    return {
      signalId: row.signalId, candidateId: row.candidateId, eventId: row.eventId, outcomeKey: row.outcomeKey, bookmaker: row.bookmaker,
      phase: row.phase, signalOdds: row.signalOdds, actualOdds: row.actualOdds, signalAt: row.signalAt,
      signalQuoteAgeMs: row.signalQuoteAgeMs, manualObservedAt: row.observedAt, manualVerificationDelayMs: row.manualDelayMs,
      exactLinkAvailable: key !== null, postSignalHistoryAvailable: post.length > 0, classification,
      firstPostSignalObservationAt: timeline[0]?.observedAt ?? null,
      firstChangedOddsAt: firstChanged?.observedAt ?? null, firstChangedOdds: firstChanged?.odds ?? null,
      timeToFirstOddsChangeMs: firstChanged?.offsetMs ?? null,
      firstSourceTimestampChangeAt: firstSourceTimestampChange?.observedAt ?? null,
      timeToFirstSourceTimestampChangeMs: firstSourceTimestampChange?.offsetMs ?? null,
      firstProviderApproachAt: firstManualApproach?.observedAt ?? null,
      firstProviderApproachLevel: firstManualApproach?.manualMatchLevel ?? null,
      timeFromSignalToProviderMatchMs: firstManualExact?.offsetMs ?? null,
      providerReachedManualExactly: firstManualExact !== null,
      providerApproachedManualWithin2Pct: firstManualApproach !== null,
      windows, timeline
    };
  });
  const byBookmaker = {};
  for (const bookmaker of BOOKMAKERS) {
    const selected = records.filter((record) => record.bookmaker === bookmaker);
    const history = selected.filter((record) => record.postSignalHistoryAvailable);
    const changedWithin = (offsetMs) => history.filter((record) => Number.isFinite(record.timeToFirstOddsChangeMs) && record.timeToFirstOddsChangeMs <= offsetMs).length;
    const exact = selected.filter((record) => record.classification === 'MANUAL_ODDS_ALREADY_MATCHED_SIGNAL').length;
    const before = selected.filter((record) => record.classification === 'PROVIDER_CAUGHT_UP_BEFORE_MANUAL_CHECK').length;
    const after = selected.filter((record) => record.classification === 'PROVIDER_CAUGHT_UP_AFTER_MANUAL_CHECK').length;
    const different = selected.filter((record) => record.classification === 'PROVIDER_REMAINED_DIFFERENT').length;
    byBookmaker[bookmaker] = {
      verifiedSignals: selected.length, exactLinkAvailable: selected.filter((record) => record.exactLinkAvailable).length,
      postSignalHistoryAvailable: history.length, originalExactMatch: { count: exact, pct: percent(exact, selected.length) },
      providerChangedWithin: Object.fromEntries([2_000, 5_000, 10_000, 30_000, 60_000].map((offsetMs) => {
        const count = changedWithin(offsetMs); return [offsetMs, { count, pct: percent(count, history.length) }];
      })),
      providerMatchedManualExactly: { count: selected.filter((record) => record.providerReachedManualExactly).length, pct: percent(selected.filter((record) => record.providerReachedManualExactly).length, history.length) },
      providerApproachedManualWithin2Pct: { count: selected.filter((record) => record.providerApproachedManualWithin2Pct).length, pct: percent(selected.filter((record) => record.providerApproachedManualWithin2Pct).length, history.length) },
      providerCaughtUpBeforeManual: { count: before, pct: percent(before, selected.length) }, providerCaughtUpAfterManual: { count: after, pct: percent(after, selected.length) },
      providerRemainedDifferent: { count: different, pct: percent(different, selected.length) }, noPostSignalHistory: selected.filter((record) => record.classification === 'NO_POST_SIGNAL_HISTORY').length,
      medianTimeToFirstOddsChangeMs: percentile(history.map((record) => record.timeToFirstOddsChangeMs), 0.5), medianTimeToProviderManualConvergenceMs: percentile(history.map((record) => record.timeFromSignalToProviderMatchMs), 0.5)
    };
  }
  const classifications = Object.fromEntries(['PROVIDER_CAUGHT_UP_BEFORE_MANUAL_CHECK', 'PROVIDER_CAUGHT_UP_AFTER_MANUAL_CHECK', 'PROVIDER_REMAINED_DIFFERENT', 'NO_POST_SIGNAL_HISTORY', 'MANUAL_ODDS_ALREADY_MATCHED_SIGNAL'].map((name) => [name, records.filter((record) => record.classification === name).length]));
  const linkable = records.filter((record) => record.exactLinkAvailable).length;
  return {
    source: 'Persisted paper-soak recentWinnerQuoteObservations only; no provider or bookmaker requests.',
    windowToleranceMs: POST_SIGNAL_WINDOW_TOLERANCE_MS, windowOffsetsMs: POST_SIGNAL_WINDOWS_MS,
    coverage: { verifiedSignals: records.length, exactSignalLinks: linkable, postSignalHistoryAvailable: records.filter((record) => record.postSignalHistoryAvailable).length, noExactSignalLink: records.length - linkable },
    legacyCoverage: linkable ? (records.some((record) => record.postSignalHistoryAvailable) ? 'AVAILABLE_FOR_EXACT_LINKED_SIGNALS' : 'NO_POST_SIGNAL_HISTORY_FOR_LINKED_SIGNALS') : 'INSUFFICIENT_EXACT_SIGNAL_LINKAGE',
    classifications, byBookmaker, records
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

export function buildVerificationReport({ calibrationState = {}, evidenceEvents = [], evidenceDiagnostics = [], quoteObservations = [], quoteObservationDiagnostics = [], session = null } = {}) {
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
  const journalQuoteObservations = evidenceEvents.filter((event) => event.eventType === 'BOOKMAKER_QUOTE_VERSION').map((event) => normalizeQuoteObservation({ ...(event.payload ?? {}), observedAt: event.recordedAt }, event._file ?? null)).filter(Boolean);
  const normalizedQuoteObservations = [...quoteObservations, ...journalQuoteObservations].map((observation) => normalizeQuoteObservation(observation)).filter(Boolean);
  const evolution = postSignalEvolution(valid, normalizedQuoteObservations);
  const selectedSources = { v2Rows: v2.rows.length, legacyRows: legacy.rows.length, usedV2: uniqueRows.filter((row) => row.source === 'V2').length, usedLegacy: uniqueRows.filter((row) => row.source === 'LEGACY').length };
  return {
    reportVersion: 1, dataSource: { primary: selectedSources.usedV2 ? 'Evidence Journal V2 (preferred) with legacy snapshot enrichment where available' : 'CalibrationStore legacy snapshots: data/calibration/signals.json', ...selectedSources, sessionLinkage: session && v2.rows.length ? 'AVAILABLE_V2_ONLY' : 'UNAVAILABLE' },
    interpretation: 'Manual verification measures the combined observed result after provider timing, ArbPulse processing, Telegram preparation/delivery, and human reaction time. It does not directly measure API-Sport or bookmaker API latency.',
    totals: { totalSignals: Object.keys(legacy.signals).length, manualVerificationRecords: allRows.length, validManualVerifications: valid.length, excludedAmbiguousSignals: allRows.length - uniqueRows.length, automaticVerificationsIgnored: issues.ignoredAutomaticVerifications },
    dataQuality: { ...issues, evidenceDiagnostics, quoteObservationDiagnostics, sampleSize: sampleClass(valid.length), outlierRule: outliers.rule, outlierThresholdRawRoiPct: outliers.threshold, outliers: rows.filter((row) => row.outlier).map((row) => ({ signalId: row.signalId, signalRawRoiPct: row.signalRawRoiPct })) },
    summary: metrics(valid), byBookmaker: grouped(valid, (row) => row.bookmaker, BOOKMAKERS), byPhase: grouped(valid, (row) => row.phase, PHASES), bookmakerByPhase: bookmakerPhase(valid),
    byManualDelay: bucketed(valid, (row) => delayBucket(row.manualDelayMs), ['0_TO_2_SEC', '2_TO_5_SEC', '5_TO_10_SEC', '10_TO_20_SEC', '20_TO_60_SEC', '60_PLUS_SEC', 'UNKNOWN']),
    bySignalQuoteAge: bucketed(valid, (row) => quoteAgeBucket(row.signalQuoteAgeMs), ['0_TO_2_SEC', '2_TO_5_SEC', '5_TO_15_SEC', '15_TO_30_SEC', '30_TO_60_SEC', '60_PLUS_SEC', 'UNKNOWN']),
    byBookmakerQuoteAge: Object.fromEntries(BOOKMAKERS.map((bookmaker) => [bookmaker, bucketed(valid.filter((row) => row.bookmaker === bookmaker), (row) => quoteAgeBucket(row.signalQuoteAgeMs), ['0_TO_2_SEC', '2_TO_5_SEC', '5_TO_15_SEC', '15_TO_30_SEC', '30_TO_60_SEC', '60_PLUS_SEC', 'UNKNOWN'])])),
    sourceAgeCoverage: { validManualVerifications: valid.length, withSourceAge: valid.filter((row) => Number.isFinite(row.signalQuoteAgeMs)).length, withoutSourceAge: valid.filter((row) => !Number.isFinite(row.signalQuoteAgeMs)).length },
    sourceAgeComparison: { overall: sourceAgeSplit(valid), PARI: sourceAgeSplit(valid.filter((row) => row.bookmaker === 'PARI')), MelBet: sourceAgeSplit(valid.filter((row) => row.bookmaker === 'MelBet')) },
    sourceAgeAssociation: { overall: spearman(valid), PARI: spearman(valid.filter((row) => row.bookmaker === 'PARI')), MelBet: spearman(valid.filter((row) => row.bookmaker === 'MelBet')), interpretation: 'Descriptive association only. Quote source age and manual verification delay are distinct fields and neither establishes provider or bookmaker latency.' },
    largeMismatchCases: valid.filter((row) => row.relativeOddsDifferencePct > 5).map((row) => ({ signalId: row.signalId, bookmaker: row.bookmaker, signalOdds: row.signalOdds, actualOdds: row.actualOdds, relativeOddsDifferencePct: row.relativeOddsDifferencePct, relativeOddsDeltaPct: row.relativeOddsDeltaPct, signalQuoteAgeMs: row.signalQuoteAgeMs, manualVerificationDelayMs: row.manualDelayMs })).sort((left, right) => right.relativeOddsDifferencePct - left.relativeOddsDifferencePct),
    exactMatchCases: valid.filter((row) => row.direction === 'SAME').map((row) => ({ signalId: row.signalId, bookmaker: row.bookmaker, signalOdds: row.signalOdds, actualOdds: row.actualOdds, signalQuoteAgeMs: row.signalQuoteAgeMs, manualVerificationDelayMs: row.manualDelayMs })).sort((left, right) => (left.signalQuoteAgeMs ?? Infinity) - (right.signalQuoteAgeMs ?? Infinity)),
    postSignalQuoteEvolution: evolution,
    allSamples: metrics(valid), withoutFlaggedOutliers: metrics(valid.filter((row) => !row.outlier)), alertPipelineTiming: pipelineTiming(evidenceEvents), rows
  };
}

export async function loadVerificationInputs({ calibrationFile = resolve('data/calibration/signals.json'), evidenceRoot = resolve('data/evidence'), soakRoot = resolve('data/paper-soak'), session = null } = {}) {
  let calibrationState = {};
  if (existsSync(calibrationFile)) { try { calibrationState = JSON.parse(readFileSync(calibrationFile, 'utf8')); } catch { calibrationState = {}; } }
  const evidence = await readV2Events(evidenceRoot, session);
  const wantedKeys = new Set(Object.values(calibrationState?.signals ?? {}).filter((signal) => signal?.eventId && signal?.outcomeKey).map((signal) => `${signal.eventId}|${canonicalBookmaker(signal.bookmaker)}|${String(signal.outcomeKey).toLowerCase()}`));
  const quotes = await readSoakQuoteObservations(soakRoot, wantedKeys);
  return { calibrationState, evidenceEvents: evidence.events, evidenceDiagnostics: evidence.diagnostics, quoteObservations: quotes.observations, quoteObservationDiagnostics: quotes.diagnostics, session };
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
    '', 'POST-SIGNAL QUOTE EVOLUTION', `source: ${report.postSignalQuoteEvolution.source}`, `LEGACY_QUOTE_EVOLUTION_COVERAGE: ${report.postSignalQuoteEvolution.legacyCoverage}`, `exact signal links: ${report.postSignalQuoteEvolution.coverage.exactSignalLinks}/${report.postSignalQuoteEvolution.coverage.verifiedSignals}`, `post-signal history: ${report.postSignalQuoteEvolution.coverage.postSignalHistoryAvailable}`, `window tolerance: ${report.postSignalQuoteEvolution.windowToleranceMs}ms`, ...['PARI', 'MelBet'].map((name) => { const metric = report.postSignalQuoteEvolution.byBookmaker[name]; return `${name}: history=${metric.postSignalHistoryAvailable}/${metric.verifiedSignals}; changed<=2s=${countPct(metric.providerChangedWithin[2000])}; changed<=5s=${countPct(metric.providerChangedWithin[5000])}; exact provider/manual=${countPct(metric.providerMatchedManualExactly)}; beforeManual=${countPct(metric.providerCaughtUpBeforeManual)}; remainedDifferent=${countPct(metric.providerRemainedDifferent)}; noHistory=${metric.noPostSignalHistory}`; }),
    '', 'PARI LARGE MISMATCH POST-SIGNAL TIMELINES', ...report.postSignalQuoteEvolution.records.filter((row) => row.bookmaker === 'PARI' && row.signalId && report.largeMismatchCases.some((item) => item.signalId === row.signalId)).map((row) => `${row.signalId}: ${row.classification}; firstChange=${pretty(row.timeToFirstOddsChangeMs)}ms; providerExactManual=${row.providerReachedManualExactly ? 'YES' : 'NO'}; timeline=${row.timeline.length ? row.timeline.map((quote) => `+${quote.offsetMs}ms:${quote.odds}`).join(', ') : 'N/A'}`),
    '', 'LARGE MISMATCH CASES (>5%)', ...(report.largeMismatchCases.length ? report.largeMismatchCases.map((row) => `${row.bookmaker} ${row.signalId}: ${row.signalOdds} -> ${row.actualOdds}; ${pretty(row.relativeOddsDeltaPct)}%; sourceAge=${pretty(row.signalQuoteAgeMs)}ms; manualDelay=${pretty(row.manualVerificationDelayMs)}ms`) : ['none']),
    '', 'EXACT MATCH CASES', ...(report.exactMatchCases.length ? report.exactMatchCases.map((row) => `${row.bookmaker} ${row.signalId}: odds=${row.signalOdds}; sourceAge=${pretty(row.signalQuoteAgeMs)}ms; manualDelay=${pretty(row.manualVerificationDelayMs)}ms`) : ['none']),
    '', 'ROI SURVIVAL', `verification ROI eligible: ${report.summary.arbSurvived.eligible}`, `ROI > 0%: ${report.summary.arbSurvived.roiAbove0}`, `ROI >= 0.5%: ${report.summary.arbSurvived.roiAtLeast0_5}`, `ROI >= 1%: ${report.summary.arbSurvived.roiAtLeast1}`,
    '', 'ALERT PIPELINE TIMING', report.alertPipelineTiming.status,
    '', 'LIMITATIONS', report.interpretation
  ];
  return output.join('\n');
}
