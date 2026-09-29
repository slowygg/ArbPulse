import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DURATION_MS = 24 * 60 * 60_000;
export const DEFAULT_INTERVAL_MS = 3_000;
export const PAPER_BANKROLL_RUB = 20_000;
export const ACTIVE_BOOKMAKERS = new Set(['BetBoom', 'MelBet', 'PARI', 'Marathon']);

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const finite = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
const counterDelta = (current, baseline) => {
  const value = finite(current) ?? 0;
  const start = finite(baseline) ?? 0;
  return value >= start ? value - start : value;
};

function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1));
  return sorted[index];
}

export function isUnverifiedCandidate(candidate) {
  return candidate?.bookmaker?.orientationVerified !== true
    || String(candidate?.status ?? '').toUpperCase() === 'UNVERIFIED_MAPPING'
    || String(candidate?.blockReason ?? '').toUpperCase() === 'UNVERIFIED_MAPPING';
}

export function normalizeCandidate(candidate, observedAt = Date.now()) {
  const unverified = isUnverifiedCandidate(candidate);
  const bookmakerTimestamp = finite(candidate?.observedTimestamps?.bookmaker);
  const polymarketTimestamp = finite(candidate?.observedTimestamps?.polymarket);
  const executable = !unverified && candidate?.status === 'EXECUTABLE' && candidate?.actionable !== false;
  const capitalRequiredRub = finite(candidate?.totalCapitalRequired ?? candidate?.deployedRub ?? candidate?.capitalRequiredRub);
  return {
    candidateId: String(candidate?.id ?? candidate?.matchKey ?? ''),
    firstSeenAt: finite(candidate?.firstSeenAt ?? candidate?.firstSeen) ?? observedAt,
    lastSeenAt: finite(candidate?.lastSeenAt ?? candidate?.lastSeen) ?? observedAt,
    lifetimeMs: finite(candidate?.lifetimeMs),
    discipline: candidate?.discipline ?? null,
    phase: candidate?.phase ?? null,
    teamA: candidate?.homeTeam ?? null,
    teamB: candidate?.awayTeam ?? null,
    bookmaker: candidate?.bookmaker?.name ?? null,
    bookmakerSelection: candidate?.bookmaker?.outcome ?? null,
    bookmakerOdds: finite(candidate?.bookmaker?.odds),
    polymarketSelection: candidate?.polymarket?.outcome ?? null,
    polymarketPrice: finite(candidate?.bestAsk ?? candidate?.vwap),
    rawRoiPct: finite(candidate?.rawArbRoiPct),
    bookmakerQuoteAgeMs: bookmakerTimestamp === null ? null : Math.max(0, observedAt - bookmakerTimestamp),
    polymarketBookAgeMs: polymarketTimestamp === null ? null : Math.max(0, observedAt - polymarketTimestamp),
    polymarketLiquidity: finite(candidate?.availableLiquidityUsdc),
    orientationVerified: !unverified,
    blockReason: unverified ? 'UNVERIFIED_MAPPING' : (candidate?.blockReason ?? candidate?.status ?? null),
    actionable: executable,
    capitalRequiredRub,
    executableProfit: executable ? finite(candidate?.executableGuaranteedProfit ?? candidate?.potentialProfitRub) : null,
    guaranteedProfit: executable ? finite(candidate?.executableGuaranteedProfit ?? candidate?.potentialProfitRub) : null,
    guaranteedRoiPct: executable ? finite(candidate?.executableGuaranteedRoiPct) : null,
    alertAttempted: null,
    alertSent: null,
    alertFailed: null
  };
}

function emptySummary(startedAt, sessionId) {
  return {
    sessionId,
    startedAt,
    lastSampleAt: startedAt,
    endedAt: null,
    durationMs: 0,
    uptimeMs: 0,
    downtimeMs: 0,
    downtimePeriods: [],
    runtimeErrors: 0,
    samples: 0,
    providerExtraRequests: 0,
    paperMode: true,
    liveTradingEnabled: false,
    autoExecution: false,
    bankroll: {
      initialRub: PAPER_BANKROLL_RUB,
      theoreticalCandidates: 0,
      potentialTurnoverRub: 0,
      potentialRawRoiPct: { min: null, average: null, median: null, p75: null, p90: null, max: null },
      verifiedExecutableTrades: 0,
      simulatedGuaranteedPnlRub: 0
    },
    providers: { apiSport: {}, polymarket: {} },
    matching: {},
    candidates: {
      totalObservations: 0, candidateObservations: 0, uniqueCandidateIds: 0, uniqueCandidates: 0, theoretical: 0, blocked: 0,
      shadowUniqueCandidates: 0, shadowPotentialCapitalRequirement: 0,
      unverifiedMapping: 0, verifiedActionable: 0, candidatesPerHour: 0, candidatesPer24h: 0
    },
    rawRoiPct: { min: null, average: null, median: null, p75: null, p90: null, max: null },
    candidateLifetimeMs: { median: null, p75: null, p90: null, max: null },
    byBookmaker: {}, byDiscipline: {}, byPhase: {}, reconciliation: { bookmaker: true, discipline: true, phase: true, unknownBookmaker: 0, unknownDiscipline: 0, unknownPhase: 0 },
    telegram: { configured: false, alertsAttempted: 0, alertsSent: 0, alertsFailed: 0 },
    _candidateIds: {}, _rawRois: [], _lifetimes: [], _lastTelegramAttemptAt: null, _lastTelegramSuccessAt: null, _lastTelegramError: null
  };
}

export function createSoakAggregator({ sessionId = 'paper-soak', startedAt = Date.now(), runtimeBaseline = {} } = {}) {
  const summary = emptySummary(startedAt, sessionId);
  summary.runtimeBaseline = runtimeBaseline;
  summary._baseline = runtimeBaseline;
  summary._lastTelegramAttemptAt = runtimeBaseline.telegram?.lastAttemptAt ?? null;
  summary._lastTelegramSuccessAt = runtimeBaseline.telegram?.lastSuccessAt ?? null;
  summary._lastTelegramError = runtimeBaseline.telegram?.lastError ?? null;
  return summary;
}

function updateStats(stats, values) {
  const finiteValues = values.filter(Number.isFinite);
  if (!finiteValues.length) return { min: null, average: null, median: null, p75: null, p90: null, max: null };
  return {
    min: Math.min(...finiteValues), average: finiteValues.reduce((sum, value) => sum + value, 0) / finiteValues.length,
    median: percentile(finiteValues, 0.5), p75: percentile(finiteValues, 0.75), p90: percentile(finiteValues, 0.9), max: Math.max(...finiteValues)
  };
}

export function updateAggregator(summary, sample, observedAt = Date.now()) {
  summary.lastSampleAt = observedAt;
  summary.samples += 1;
  summary.durationMs = Math.max(0, observedAt - summary.startedAt);
  const online = sample?.health?.services?.bookmaker?.connected === true || sample?.health?.services?.polymarket?.connected === true;
  if (online) summary.uptimeMs += sample.sampleIntervalMs ?? 0;
  if (sample?.error) {
    summary.runtimeErrors += 1;
    if (!summary.downtimePeriods.length || summary.downtimePeriods.at(-1).endedAt) summary.downtimePeriods.push({ startedAt: observedAt, endedAt: null });
  } else if (summary.downtimePeriods.at(-1)?.endedAt === null) {
    summary.downtimePeriods.at(-1).endedAt = observedAt;
  }
  summary.downtimeMs = summary.downtimePeriods.reduce((total, period) => total + (period.endedAt ?? observedAt) - period.startedAt, 0);
  const health = sample.health ?? {};
  const api = health.services?.bookmaker ?? {};
  const poly = health.services?.polymarket ?? {};
  summary.providers.apiSport = {
    status: api.status ?? null,
    restRequestsSession: counterDelta(api.restRequestsSession, summary._baseline.apiSport?.restRequestsSession),
    restRequestsToday: counterDelta(api.restRequestsToday, summary._baseline.apiSport?.restRequestsToday),
    wsFrames: counterDelta(api.wsFrames, summary._baseline.apiSport?.wsFrames),
    wsOddsDeltas: counterDelta(api.wsOddsDeltas, summary._baseline.apiSport?.wsOddsDeltas),
    freshQuotes: finite(api.bookmakerCoverage ? Object.values(api.bookmakerCoverage).reduce((sum, item) => sum + (finite(item.freshQuotes) ?? 0), 0) : null),
    staleQuotes: finite(sample.funnel?.current?.counts?.bookmakerQuotesStale) ?? 0, lastWsUpdateAt: api.lastWsUpdateAt ?? null
  };
  summary.providers.polymarket = { status: poly.status ?? null, freshBooks: finite(poly.freshBookCount) ?? 0, staleBooks: finite(poly.staleBookCount) ?? 0, lastBookUpdateAt: poly.lastOrderBookUpdateAt ?? null };
  summary.matching = { ...(sample.funnel?.current?.counts ?? {}) };
  const candidates = Array.isArray(sample.opportunities) ? sample.opportunities : [];
  for (const raw of candidates) {
    if (!ACTIVE_BOOKMAKERS.has(raw?.bookmaker?.name)) continue;
    const candidate = normalizeCandidate(raw, observedAt);
    if (!candidate.candidateId) continue;
    summary.candidates.totalObservations += 1;
    summary.candidates.candidateObservations += 1;
    const previous = summary._candidateIds[candidate.candidateId];
    if (previous) {
      candidate.sessionFirstSeenAt = previous.sessionFirstSeenAt;
      candidate.sessionLastSeenAt = observedAt;
      candidate.sessionObservedLifetimeMs = Math.max(0, observedAt - previous.sessionFirstSeenAt);
      summary._candidateIds[candidate.candidateId] = candidate;
      continue;
    }
    candidate.sessionFirstSeenAt = observedAt;
    candidate.sessionLastSeenAt = observedAt;
    candidate.sessionObservedLifetimeMs = 0;
    summary._candidateIds[candidate.candidateId] = candidate;
    summary._rawRois.push(candidate.rawRoiPct);
    summary._lifetimes.push(candidate.sessionObservedLifetimeMs);
    if (candidate.orientationVerified) summary.candidates.verifiedActionable += candidate.actionable ? 1 : 0;
    else {
      summary.candidates.theoretical += 1;
      summary.candidates.blocked += 1;
      summary.candidates.shadowUniqueCandidates += 1;
      summary.bankroll.theoreticalCandidates += 1;
      if (Number.isFinite(candidate.capitalRequiredRub)) summary.candidates.shadowPotentialCapitalRequirement += candidate.capitalRequiredRub;
    }
    if (String(candidate.blockReason).toUpperCase() === 'UNVERIFIED_MAPPING') summary.candidates.unverifiedMapping += 1;
    for (const [bucket, value] of [['byBookmaker', candidate.bookmaker], ['byDiscipline', candidate.discipline], ['byPhase', candidate.phase]]) {
      if (value) summary[bucket][value] = (summary[bucket][value] ?? 0) + 1;
      else summary.reconciliation[bucket === 'byBookmaker' ? 'unknownBookmaker' : bucket === 'byDiscipline' ? 'unknownDiscipline' : 'unknownPhase'] += 1;
    }
    if (Number.isFinite(candidate.capitalRequiredRub)) summary.bankroll.potentialTurnoverRub += candidate.capitalRequiredRub;
    if (candidate.actionable) {
      summary.bankroll.verifiedExecutableTrades += 1;
      summary.bankroll.simulatedGuaranteedPnlRub += candidate.guaranteedProfit ?? 0;
    }
  }
  summary.candidates.uniqueCandidateIds = Object.keys(summary._candidateIds).length;
  summary.candidates.uniqueCandidates = summary.candidates.uniqueCandidateIds;
  summary.bankroll.theoreticalCandidates = summary.candidates.theoretical;
  const hours = Math.max(summary.durationMs / 3_600_000, 1 / 3_600_000);
  summary.candidates.candidatesPerHour = summary.candidates.uniqueCandidateIds / hours;
  summary.candidates.candidatesPer24h = summary.candidates.candidatesPerHour * 24;
  summary.rawRoiPct = updateStats(summary, summary._rawRois);
  summary.bankroll.potentialRawRoiPct = summary.rawRoiPct;
  summary.candidateLifetimeMs = updateStats(summary, Object.values(summary._candidateIds).map((item) => item.sessionObservedLifetimeMs));
  summary.reconciliation.bookmaker = Object.values(summary.byBookmaker).reduce((sum, value) => sum + value, 0) + summary.reconciliation.unknownBookmaker === summary.candidates.uniqueCandidateIds;
  summary.reconciliation.discipline = Object.values(summary.byDiscipline).reduce((sum, value) => sum + value, 0) + summary.reconciliation.unknownDiscipline === summary.candidates.uniqueCandidateIds;
  summary.reconciliation.phase = Object.values(summary.byPhase).reduce((sum, value) => sum + value, 0) + summary.reconciliation.unknownPhase === summary.candidates.uniqueCandidateIds;
  const notifications = health.services?.notifications ?? {};
  summary.telegram.configured = notifications.configured === true;
  if (notifications.lastAttemptAt && notifications.lastAttemptAt !== summary._lastTelegramAttemptAt) summary.telegram.alertsAttempted += 1;
  if (notifications.lastSuccessAt && notifications.lastSuccessAt !== summary._lastTelegramSuccessAt) summary.telegram.alertsSent += 1;
  if (notifications.lastError && notifications.lastError !== summary._lastTelegramError) summary.telegram.alertsFailed += 1;
  summary._lastTelegramAttemptAt = notifications.lastAttemptAt ?? summary._lastTelegramAttemptAt;
  summary._lastTelegramSuccessAt = notifications.lastSuccessAt ?? summary._lastTelegramSuccessAt;
  summary._lastTelegramError = notifications.lastError ?? summary._lastTelegramError;
  return summary;
}

export function publicSummary(summary) {
  const { _candidateIds, _rawRois, _lifetimes, _baseline, _lastTelegramAttemptAt, _lastTelegramSuccessAt, _lastTelegramError, ...safe } = summary;
  return { ...safe, candidates: { ...safe.candidates, uniqueCandidateIds: Object.keys(_candidateIds ?? {}).length } };
}

function localFiles(root = resolve('data', 'paper-soak')) {
  mkdirSync(root, { recursive: true });
  return root;
}

function sessionId(now = Date.now()) { return new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14); }
function latestSession(root) {
  if (!existsSync(root)) return null;
  const files = readdirSync(root).filter((file) => file.endsWith('.jsonl')).sort();
  return files.at(-1) ? join(root, files.at(-1)) : null;
}

async function readRuntime(baseUrl) {
  const get = async (path) => {
    const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`runtime HTTP ${response.status}`);
    return response.json();
  };
  const [health, funnel, opportunities] = await Promise.all([
    get('/api/health'), get('/api/diagnostics/funnel'), get('/api/opportunities')
  ]);
  return { health, funnel, opportunities: opportunities.opportunities ?? [] };
}

export async function runSoak({ baseUrl = process.env.ARBPULSE_RUNTIME_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8789}`, durationMs = DEFAULT_DURATION_MS, intervalMs = DEFAULT_INTERVAL_MS, root = resolve('data', 'paper-soak'), now = Date.now, requestedSessionId = null } = {}) {
  const startedAt = now();
  const id = requestedSessionId ?? sessionId(startedAt);
  const directory = localFiles(root);
  const jsonlPath = join(directory, `${id}.jsonl`);
  const summaryPath = join(directory, `${id}-summary.json`);
  let baselineRuntime = {};
  try {
    const baseline = await readRuntime(baseUrl);
    baselineRuntime = {
      apiSport: {
        restRequestsSession: baseline.health?.services?.bookmaker?.restRequestsSession ?? 0,
        restRequestsToday: baseline.health?.services?.bookmaker?.restRequestsToday ?? 0,
        wsFrames: baseline.health?.services?.bookmaker?.wsFrames ?? 0,
        wsOddsDeltas: baseline.health?.services?.bookmaker?.wsOddsDeltas ?? 0
      },
      telegram: {
        lastAttemptAt: baseline.health?.services?.notifications?.lastAttemptAt ?? null,
        lastSuccessAt: baseline.health?.services?.notifications?.lastSuccessAt ?? null,
        lastError: baseline.health?.services?.notifications?.lastError ?? null
      }
    };
  } catch { /* The first normal sample will record downtime; baseline remains zero-safe. */ }
  let summary = createSoakAggregator({ sessionId: id, startedAt, runtimeBaseline: baselineRuntime });
  appendFileSync(jsonlPath, `${JSON.stringify({ type: 'session', sessionId: id, startedAt, durationMs, intervalMs, bankrollRub: PAPER_BANKROLL_RUB, providerExtraRequests: 0, runtimeBaseline: baselineRuntime })}\n`);
  let previousAt = startedAt;
  while (now() - startedAt < durationMs) {
    const sampleAt = now();
    try {
      const runtime = await readRuntime(baseUrl);
      const eligible = runtime.opportunities.filter((item) => ACTIVE_BOOKMAKERS.has(item.bookmaker?.name));
      summary = updateAggregator(summary, { ...runtime, opportunities: eligible, sampleIntervalMs: sampleAt - previousAt }, sampleAt);
      appendFileSync(jsonlPath, `${JSON.stringify({ type: 'sample', observedAt: sampleAt, health: runtime.health, funnel: runtime.funnel, opportunities: eligible.map((item) => normalizeCandidate(item, sampleAt)) })}\n`);
    } catch (error) {
      summary = updateAggregator(summary, { error: String(error.message).slice(0, 200), sampleIntervalMs: sampleAt - previousAt }, sampleAt);
      appendFileSync(jsonlPath, `${JSON.stringify({ type: 'downtime', observedAt: sampleAt, error: 'RUNTIME_UNAVAILABLE' })}\n`);
    }
    previousAt = sampleAt;
    writeFileSync(summaryPath, JSON.stringify(publicSummary(summary), null, 2));
    await sleep(Math.max(1_000, intervalMs));
  }
  summary.endedAt = now();
  summary.durationMs = summary.endedAt - summary.startedAt;
  writeFileSync(summaryPath, JSON.stringify(publicSummary(summary), null, 2));
  return { id, jsonlPath, summaryPath, summary: publicSummary(summary) };
}

export function loadLatestSummary(root = resolve('data', 'paper-soak')) {
  const file = latestSession(root);
  if (!file) return null;
  const summaryPath = file.replace(/\.jsonl$/, '-summary.json');
  return existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, 'utf8')) : null;
}

export function loadSessionSummary(sessionIdValue, root = resolve('data', 'paper-soak')) {
  const path = join(root, `${sessionIdValue}-summary.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function readFirstJsonLine(path) {
  const descriptor = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(16 * 1024);
    const bytes = readSync(descriptor, buffer, 0, buffer.length, 0);
    const first = buffer.subarray(0, bytes).toString('utf8').split(/\r?\n/).find(Boolean);
    return first ? JSON.parse(first) : {};
  } finally {
    closeSync(descriptor);
  }
}

export function formatSessionStatus(sessionIdValue, root = resolve('data', 'paper-soak'), { now = Date.now(), staleAfterMs = 30_000 } = {}) {
  const file = join(root, `${sessionIdValue}.jsonl`);
  if (!existsSync(file)) return { status: 'STOPPED', sessionId: sessionIdValue, recorderAlive: null, dataPath: file };
  const session = readFirstJsonLine(file);
  const summary = loadSessionSummary(sessionIdValue, root);
  const stat = statSync(file);
  const lastSampleAt = summary?.lastSampleAt ?? null;
  const lastProgressAt = Math.max(Number(lastSampleAt) || 0, stat.mtimeMs || 0) || null;
  const staleForMs = lastProgressAt === null ? null : Math.max(0, now - lastProgressAt);
  const running = !summary?.endedAt;
  const stale = running && staleForMs !== null && staleForMs > staleAfterMs;
  return {
    status: !running ? 'STOPPED' : stale ? 'STALE' : 'RUNNING',
    sessionId: session.sessionId ?? sessionIdValue,
    elapsedMs: (lastSampleAt ?? now) - (session.startedAt ?? now),
    samples: summary?.samples ?? 0,
    lastSampleAt,
    lastProgressAt,
    staleForMs,
    staleReason: stale ? 'NO_JSONL_OR_SAMPLE_PROGRESS' : null,
    recorderAlive: null,
    dataPath: file
  };
}

export function formatStatus(root = resolve('data', 'paper-soak'), options = {}) {
  const file = latestSession(root);
  if (!file) return { status: 'STOPPED', sessionId: null };
  return formatSessionStatus(basename(file, '.jsonl'), root, options);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const command = process.argv[2] ?? 'soak';
  const root = resolve(process.env.PAPER_SOAK_DATA_DIR ?? 'data/paper-soak');
  if (command === 'report') console.log(JSON.stringify(loadLatestSummary(root) ?? { status: 'NO_SESSION' }, null, 2));
  else if (command === 'status') console.log(JSON.stringify(formatStatus(root), null, 2));
  else runSoak({ root, requestedSessionId: process.env.PAPER_SOAK_SESSION_ID ?? null }).then((result) => console.log(JSON.stringify({ status: 'STOPPED', ...result }, null, 2))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
