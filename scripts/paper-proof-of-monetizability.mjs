import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, open, stat, statfs, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createProofAccumulator, finalizeProofReport, ingestProofEvent, registerPlanCheckpoint, simulateBankSizes, updateProviderDiagnostics } from './proof-monetizability-report.js';
import { gracefulStopChild, resolveProofDurationMs, recordPollResult } from './proof-runner-control.js';

const args = Object.fromEntries(process.argv.slice(2).map(x => { const [k, ...v] = x.replace(/^--/, '').split('='); return [k, v.join('=')]; }));
const durationMs = resolveProofDurationMs(args['duration-ms']);
const port = Math.max(1, Math.min(65535, Number(args.port) || 8787));
const minFreeBytes = 8 * 1024 ** 3, startedAt = Date.now();
const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-'), reportDir = resolve('data', 'reports');
const base = 'http://127.0.0.1:' + port, acc = createProofAccumulator(startedAt, durationMs);
let child, journalPath, diskBefore = null, lastHealthSampleAt = 0, lastPrepAt = 0, cursor = 0, partial = '', decoder = new StringDecoder('utf8');
let checkpointJobs = [], scheduledPlans = new Set(), tailHandle = null, pollFailures = {};
let interrupted = null;
process.once('SIGINT', () => { interrupted = 'SIGINT'; });
process.once('SIGTERM', () => { interrupted = 'SIGTERM'; });
const sleep = ms => new Promise(done => setTimeout(done, ms));
const local = async path => {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('LOCAL_' + path.replaceAll('/', '_') + '_' + response.status);
  return response.json();
};
async function checkFree() {
  const fs = await statfs(resolve('data'));
  return Number(fs.bavail) * Number(fs.bsize);
}
function safeHealth(h) {
  const s = h?.runtime?.safety, t = h?.services?.notifications;
  return s?.paperMode === true && s.liveTradingEnabled === false && s.autoExecution === false
    && t?.hardDisabled === true && t.deliveryEnabled === false && t.telegramInbound?.polling === false
    && t.commandPolling === false && t.lastAttemptAt == null && t.lastSuccessAt == null;
}
function processLine(line) {
  if (!line.trim()) return;
  try {
    const e = JSON.parse(line);
    ingestProofEvent(acc, e);
    if (e.eventType === 'READY_TO_ACT') schedulePlanCheckpoints(e.payload);
  } catch {
    acc.evidenceReadErrors = (acc.evidenceReadErrors ?? 0) + 1;
    acc.safetyViolations.push('EVIDENCE_PARSE_FAILURE');
    throw new Error('MALFORMED_EVIDENCE_JOURNAL_ROW');
  }
}
async function readJournalTail() {
  if (!journalPath) return;
  try {
    const info = await stat(journalPath);
    if (!tailHandle) tailHandle = await open(journalPath, 'r');
    while (cursor < info.size) {
      const length = Math.min(256 * 1024, info.size - cursor), buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await tailHandle.read(buffer, 0, length, cursor);
      if (!bytesRead) break;
      cursor += bytesRead;
      const text = partial + decoder.write(buffer.subarray(0, bytesRead));
      const split = text.lastIndexOf('\n');
      if (split < 0) { partial = text; continue; }
      const complete = text.slice(0, split);
      partial = text.slice(split + 1);
      for (const line of complete.split('\n')) processLine(line);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
function schedulePlanCheckpoints(plan) {
  if (!plan?.shadowId || scheduledPlans.has(plan.shadowId) || scheduledPlans.size >= 4096) return;
  scheduledPlans.add(plan.shadowId);
  const readyAt = Number(plan.T_READY_TO_ACT ?? plan.createdAt);
  if (!Number.isFinite(readyAt)) return;
  for (const offsetMs of [100, 250, 500, 1000, 2000]) {
    const timer = setTimeout(async () => {
      try {
        const report = await local('/api/shadow/report');
        const trace = (report.traces ?? []).find(t => t.shadow?.shadowId === plan.shadowId);
        const currentPlan = trace?.readyPlan;
        registerPlanCheckpoint(acc, plan.shadowId, {
          requestedOffsetMs: offsetMs, elapsedMs: Date.now() - readyAt, observedAt: Date.now(),
          stillValid: currentPlan?.state === 'READY_TO_ACT'
            && currentPlan?.shadowId === plan.shadowId
            && (currentPlan?.originalReadyAt ?? currentPlan?.createdAt) === (plan.originalReadyAt ?? plan.createdAt)
            && trace.planState === 'READY_TO_ACT',
          bookmakerOdds: trace?.last?.bookmaker?.odds ?? null, pmVwap: trace?.last?.vwap ?? null,
          guaranteedProfitRub: trace?.last?.guaranteedProfitRub ?? null, roiPct: trace?.last?.previewRoiPct ?? null
        });
      } catch (error) {
        registerPlanCheckpoint(acc, plan.shadowId, { requestedOffsetMs: offsetMs, elapsedMs: Date.now() - readyAt,
          observedAt: Date.now(), stillValid: null, error: error.message });
      }
    }, Math.max(0, readyAt + offsetMs - Date.now()));
    checkpointJobs.push(timer);
  }
}
function sampleState(h, p, storage, settings) {
  acc.latestHealth = { safety: h.runtime?.safety, telegram: h.services?.notifications };
  const live = (p.events ?? []).filter(e => e.phase === 'LIVE');
  const prepared = live.filter(e => e.orientationVerified === true);
  acc.observedBookmakerLivePairs ??= new Set();
  acc.observedPmLivePairs ??= new Set();
  for (const e of live) acc.observedBookmakerLivePairs.add(e.bookmakerSlug + ':' + e.providerEventId);
  for (const e of live.filter(e => e.polymarketEventId && e.polymarketMarketId)) acc.observedPmLivePairs.add(e.polymarketEventId + ':' + e.polymarketMarketId);
  const current = { bookmakerLiveEventsObserved: acc.observedBookmakerLivePairs.size,
    polymarketMatchedLiveEvents: acc.observedPmLivePairs.size,
    preparedLiveCoverage: { matched: live.length, prepared: prepared.length, coveragePct: live.length ? prepared.length * 100 / live.length : null } };
  for (const e of live) if (!e.orientationVerified) acc.missed.unpreparedOrientationPairs.add(e.bookmakerSlug + ':' + e.providerEventId + ':' + e.marketId);
  acc.observation = current;
  acc.latestPreparation = p;
  acc.samples.push({ at: Date.now(), ...current, freshPreparedLive: prepared.filter(e => e.bookmakerFresh && e.polymarketFresh).length,
    storagePressure: storage.storagePressure, freeBytes: storage.freeBytes,
    providers: { bookmaker: h.services?.bookmaker?.status, polymarket: h.services?.polymarket?.status },
    journalFailures: h.services?.evidenceJournal?.failures, journalDrops: h.services?.evidenceJournal?.droppedEvents,
    telegram: { delivery: h.services?.notifications?.deliveryEnabled, polling: h.services?.notifications?.telegramInbound?.polling } });
  acc.latestSettings = settings;
}
async function gracefulStop() {
  await gracefulStopChild(child, { onForcedStop: () => { acc.forcedStop = true; } });
}

try {
  diskBefore = await checkFree();
  if (diskBefore <= minFreeBytes) throw new Error('DISK_FREE_BELOW_8_GIB');
  await new Promise((resolveListen, reject) => {
    const server = createServer(); server.once('error', () => reject(new Error('PORT_CONFLICT')));
    server.listen(port, '127.0.0.1', () => server.close(resolveListen));
  });
  await mkdir(reportDir, { recursive: true });
  const log = await open(resolve(reportDir, 'proof-of-monetizability-' + stamp + '.log'), 'wx');
  child = spawn(process.execPath, ['app/main.js'], {
    cwd: process.cwd(), windowsHide: true,
    env: { ...process.env, PORT: String(port), ARBPULSE_ALERTS_ENABLED: 'false', ARBPULSE_PAPER_MODE: 'true',
      ARBPULSE_LIVE_TRADING_ENABLED: 'false', ARBPULSE_AUTO_EXECUTION: 'false' },
    stdio: ['ignore', log.fd, log.fd, 'ipc']
  });
  acc.runtimePid = child.pid;
  await log.close();
  let ready = false, startupEnd = Date.now() + 120_000;
  while (!ready && Date.now() < startupEnd) {
    if (child.exitCode !== null) throw new Error('RUNTIME_EXITED_DURING_START');
    await sleep(1000);
    try {
      const h = await local('/api/health');
      if (!safeHealth(h)) throw new Error('SAFETY_GATE_FAILED');
      if (h.services?.bookmaker?.status === 'ONLINE' && h.services?.polymarket?.status === 'ONLINE'
        && h.services?.evidenceJournal?.active === true && h.services?.evidenceJournal?.failures === 0) {
        journalPath = resolve('data', 'evidence', h.services.evidenceJournal.sessionId + '.jsonl');
        acc.latestHealth = { safety: h.runtime.safety, telegram: h.services.notifications };
        updateProviderDiagnostics(acc, { bookmaker: h.services?.bookmaker, polymarket: h.services?.polymarket }, Date.now());
        ready = true;
      }
    } catch (error) { if (error.message === 'SAFETY_GATE_FAILED') throw error; }
  }
  if (!ready) throw new Error('STARTUP_HEALTH_TIMEOUT');
  let initialSettings = null;
  try { initialSettings = await local('/api/settings'); } catch { /* Settings are informational; runtime safety is checked separately. */ }
  const deadline = startedAt + durationMs;
  while (Date.now() < deadline && !interrupted) {
    if (child.exitCode !== null) throw new Error('RUNTIME_EXITED');
    await readJournalTail();
    if (acc.evidenceTruncated) { acc.stopReason = 'EVIDENCE_CAPTURE_LIMIT'; break; }
    const freeBytes = await checkFree();
    if (freeBytes <= minFreeBytes) { acc.stopReason = 'DISK_FREE_BELOW_8_GIB'; break; }
    if (Date.now() - lastHealthSampleAt >= 5000) {
      lastHealthSampleAt = Date.now();
      const results = await Promise.allSettled([local('/api/health'), local('/api/preparation/summary'), local('/api/diagnostics/storage')]);
      const healthResult = results[0];
      if (healthResult.status === 'rejected') {
        const tracked = recordPollResult(pollFailures, 'health', false);
        pollFailures = tracked.failures;
        if (tracked.exhausted) { acc.stopReason = 'RUNNER_HEALTH_POLL_TIMEOUT'; break; }
        await sleep(100);
        continue;
      }
      const h = healthResult.value;
      if (!safeHealth(h)) { acc.safetyViolations.push('SAFETY_STATE_CHANGED'); throw new Error('SAFETY_GATE_FAILED'); }
      const providerState = updateProviderDiagnostics(acc, {
        bookmaker: h.services?.bookmaker,
        polymarket: h.services?.polymarket
      }, Date.now());
      if (providerState.expired) { acc.stopReason = 'PROVIDER_OFFLINE'; break; }
      pollFailures = recordPollResult(pollFailures, 'health', true).failures;
      let otherPollFailed = false;
      for (const [index, endpoint] of [[1, 'preparation'], [2, 'storage']]) {
        const tracked = recordPollResult(pollFailures, endpoint, results[index].status === 'fulfilled');
        pollFailures = tracked.failures;
        if (tracked.exhausted) { acc.stopReason = 'RUNNER_' + endpoint.toUpperCase() + '_POLL_TIMEOUT'; otherPollFailed = true; break; }
        if (results[index].status === 'rejected') otherPollFailed = true;
      }
      if (otherPollFailed) {
        if (acc.stopReason) break;
        continue;
      }
      const p = results[1].value, storage = results[2].value;
      if (storage.storagePressure || storage.freeBytes <= minFreeBytes) { acc.stopReason = 'STORAGE_PRESSURE'; break; }
      if (h.services?.evidenceJournal?.failures || h.services?.evidenceJournal?.droppedEvents) throw new Error('EVIDENCE_JOURNAL_UNHEALTHY');
      let currentSettings = initialSettings;
      if (Date.now() - lastPrepAt > 60_000) {
        try { currentSettings = await local('/api/settings'); initialSettings = currentSettings; } catch { /* Keep last known settings; they are not a safety input. */ }
      }
      sampleState(h, p, storage, currentSettings);
      lastPrepAt = Date.now();
      acc.telegramActivity = (h.services.notifications.lastAttemptAt == null && h.services.notifications.lastSuccessAt == null
        && h.services.notifications.lastCommandAt == null) ? 0 : 1;
      if (acc.telegramActivity) { acc.safetyViolations.push('TELEGRAM_ACTIVITY'); throw new Error('SAFETY_GATE_FAILED'); }
    }
    if (acc.cases.size) {
      const interim = finalizeProofReport(acc, Date.now());
      if (interim.businessGate.pass) { acc.stopReason = 'BUSINESS_GATE_PASS'; break; }
    }
    await sleep(100);
  }
  acc.stopReason ??= interrupted ?? 'DURATION_COMPLETE';
} catch (error) {
  acc.stopReason = error.message;
} finally {
  for (const timer of checkpointJobs) clearTimeout(timer);
  await gracefulStop();
  try { await readJournalTail(); } catch { /* Preserve the report even when tail reading fails. */ }
  await tailHandle?.close();
  const endedAt = Date.now(), diskAfter = await checkFree().catch(() => null);
  const data = finalizeProofReport(acc, endedAt, { minFreeBytes, diskBefore, diskAfter });
  if (acc.latestSettings && data.opportunities.length) {
    const { calculateArbitrage } = await import('../arbitrage/calculator.js');
    for (const row of data.opportunities) if (row.ready) {
      const plan = acc.cases.get(row.shadowId)?.ready;
      row.bankSimulations = simulateBankSizes(plan, acc.latestSettings, calculateArbitrage);
    }
  }
  data.samples = acc.samples;
  data.latestPreparation = acc.latestPreparation ? { matchedLiveEvents: acc.latestPreparation.matchedLiveEvents,
    preparedLiveEvents: acc.latestPreparation.preparedLiveEvents, preparedCoveragePct: acc.latestPreparation.preparedCoveragePct } : null;
  data.latestSettings = acc.latestSettings ?? null;
  data.evidenceJournalPath = journalPath ?? null;
  data.runtimeStopped = !child || child.exitCode !== null;
  data.forcedStop = acc.forcedStop === true;
  const jsonFile = resolve(reportDir, 'proof-of-monetizability-' + stamp + '.json');
  const textFile = resolve(reportDir, 'proof-of-monetizability-' + stamp + '.txt');
  await writeFile(jsonFile, JSON.stringify(data, null, 2));
  const text = [
    'ARBPULSE PROOF OF MONETIZABILITY',
    'Duration: ' + Math.round(data.observationDurationMs / 1000) + ' sec (' + data.stopReason + ')',
    'Live matched/prepared: ' + data.observation.preparedLiveCoverage.matched + '/' + data.observation.preparedLiveCoverage.prepared,
    'Shadows / inline PASS / READY: ' + data.funnel.realShadows + ' / ' + data.funnel.inlineVerifyPass + ' / ' + data.funnel.readyToAct,
    'Independent READY / captureable: ' + data.funnel.independentReadyCases + ' / ' + data.funnel.captureableAssisted,
    'Shadow-to-READY ms: ' + JSON.stringify(data.speed.shadowToReadyMs.values),
    'READY lifetime ms: ' + JSON.stringify(data.readyLifetime.individualMs),
    'Small bank simulations: ' + data.opportunities.filter(x=>x.ready).map(x=>x.bankSimulations).filter(Boolean).length + ' READY cases',
    ...data.opportunities.filter(x=>x.ready).map(x=>'  ' + x.bookmaker + ' ' + x.providerEventId + ' ' + x.bookmakerSide + ' @ ' + x.odds
      + ' vs ' + x.pmHedge + ' VWAP ' + x.vwap + '; profit ' + x.guaranteedProfitRub + ' RUB; READY ' + x.readyLifetimeMs + ' ms; ' + x.exitReason
      + '; size simulations=' + JSON.stringify((x.bankSimulations ?? []).map(s=>[s.capitalRub,s.guaranteedProfitRub]))),
    'Gate: ' + data.businessGate.result + (data.businessGate.primaryBlocker ? ' — ' + data.businessGate.primaryBlocker : ''),
    'Safety: bookmaker bets=0, Polymarket orders=0, Telegram activity=' + data.safety.telegramActivity
  ].join('\n');
  await writeFile(textFile, text + '\n');
  console.log(JSON.stringify({ jsonFile, textFile, runtimePid: acc.runtimePid, runtimeStopped: data.runtimeStopped,
    observationDurationMs: data.observationDurationMs, stopReason: data.stopReason, gate: data.businessGate,
    shadows: data.funnel.realShadows, ready: data.funnel.readyToAct, captureable: data.funnel.captureableAssisted,
    diskBefore, diskAfter }));
}
