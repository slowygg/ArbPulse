import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, writeFile, statfs, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { summarizeShadowReport } from '../opportunities/shadow_report.js';

const args = Object.fromEntries(process.argv.slice(2).map((v) => v.replace(/^--/, '').split('=')));
const durationMs = Math.min(30 * 60_000, Math.max(10_000, Number(args['duration-ms']) || 10 * 60_000));
const port = Number(args.port) || 8787;
const mode = args.mode ?? 'validation';
if (!['smoke', 'validation'].includes(mode)) throw new Error('Unsupported validation mode.');
const minFreeBytes = 8 * 1024 ** 3;
const startedAt = Date.now();
const id = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
const dir = resolve('data', 'reports');
const base = `http://127.0.0.1:${port}`;
const report = { startedAt, mode, durationMsRequested: durationMs, runtimePid: null, stopReason: null, samples: [], final: null, safety: null, diagnosticTimings: [] };
let child;
const local = async (path) => {
  const started = performance.now();
  const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`Local ${path}: ${response.status}`);
  const payload = await response.json();
  report.diagnosticTimings.push({ path, ms: performance.now() - started });
  return payload;
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
try {
  const disk = await statfs(resolve('data'));
  report.diskBefore = Number(disk.bavail) * Number(disk.bsize);
  if (report.diskBefore <= minFreeBytes) throw new Error('DISK_LOW');
  await new Promise((done, fail) => {
    const socket = createServer(); socket.once('error', () => fail(new Error('PORT_CONFLICT')));
    socket.listen(port, '127.0.0.1', () => socket.close(done));
  });
  await mkdir(dir, { recursive: true });
  const log = await open(resolve(dir, `shadow-validation-${id}.log`), 'wx');
  child = spawn(process.execPath, [...(args['cpu-profile'] === 'true' ? ['--cpu-prof', `--cpu-prof-dir=${dir}`] : []), 'app/main.js'], {
    cwd: process.cwd(), windowsHide: true,
    env: { ...process.env, PORT: String(port), ARBPULSE_ALERTS_ENABLED: 'false', ARBPULSE_PAPER_MODE: 'true', ARBPULSE_LIVE_TRADING_ENABLED: 'false', ARBPULSE_AUTO_EXECUTION: 'false' },
    stdio: ['ignore', log.fd, log.fd, 'ipc']
  });
  report.runtimePid = child.pid;
  await log.close(); // Child owns its inherited log handles; close the parent copy.
  let healthy = false;
  for (let i = 0; i < 30; i++) {
    if (child.exitCode !== null) throw new Error('RUNTIME_EXIT');
    await sleep(1000);
    try {
      const h = await local('/api/health'), s = h.runtime?.safety, t = h.services?.notifications;
      if (!s?.paperMode || s.liveTradingEnabled !== false || s.autoExecution !== false || t?.hardDisabled !== true || t.deliveryEnabled !== false || t.telegramInbound?.polling !== false) throw new Error('SAFETY_GATE_FAILED');
      report.safety = { ...s, telegram: t, providers: { bookmaker: h.services.bookmaker.status, polymarket: h.services.polymarket.status }, journal: h.services.evidenceJournal };
      healthy = true; break;
    } catch (error) { if (error.message === 'SAFETY_GATE_FAILED') throw error; }
  }
  if (!healthy) throw new Error('STARTUP_TIMEOUT');
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('RUNTIME_EXIT');
    const [r, h, storage, preparation] = await Promise.all([local('/api/shadow/report'), local('/api/health'), local('/api/diagnostics/storage'), local('/api/preparation/summary')]);
    report.final = r; report.storage = storage; report.health = h;
    report.preparation = preparation;
    if (mode === 'validation' && preparation.matchedLiveEvents > 0 && preparation.preparedLiveEvents === 0) { report.stopReason = 'OPERATOR_PREPARATION_REQUIRED'; break; }
    report.samples.push({ at: Date.now(), counts: r.counts, events: r.events.map((e) => ({ bookmaker: e.bookmaker, providerEventId: e.providerEventId, state: e.state, bookmakerFresh: e.bookmakerFresh, polymarketFresh: e.polymarketFresh })), freeBytes: storage.freeBytes });
    if (storage.storagePressure || storage.freeBytes <= minFreeBytes) { report.stopReason = 'DISK_LOW'; break; }
    const s = h.runtime.safety, t = h.services.notifications;
    if (!s.paperMode || s.liveTradingEnabled || s.autoExecution || !t.hardDisabled || t.deliveryEnabled || t.telegramInbound.polling || t.lastAttemptAt) throw new Error('SAFETY_GATE_FAILED');
    const independent = new Set(r.traces.filter((trace) => trace.shadow).map((trace) => trace.entry.preparedIdentity.preparationId + ':' + trace.entry.bookmakerOutcomeKey));
    if (mode === 'validation' && independent.size >= 5) { report.stopReason = 'FIVE_INDEPENDENT_SHADOWS'; break; }
    await sleep(5000);
  }
  report.stopReason ??= 'DURATION_COMPLETE';
} catch (error) {
  report.stopReason = error.message;
} finally {
  if (child && child.exitCode === null) {
    const stopped = new Promise((done) => child.once('exit', done));
    if (child.connected) child.send({ type: 'paper-validation-stop' });
    let drainTimer;
    await Promise.race([stopped, new Promise((done) => { drainTimer = setTimeout(done, 60000); })]);
    clearTimeout(drainTimer);
    if (child.exitCode === null) { child.kill(); report.forcedStop = true; await stopped; }
  }
  report.endedAt = Date.now(); report.runtimeStopped = !child || child.exitCode !== null || child.signalCode !== null;
  if (report.final) report.summary = summarizeShadowReport(report.final);
  const disk = await statfs(resolve('data')); report.diskAfter = Number(disk.bavail) * Number(disk.bsize);
  await mkdir(dir, { recursive: true });
  const file = resolve(dir, `shadow-validation-${id}.json`);
  await writeFile(file, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ file, runtimePid: report.runtimePid, durationMs: report.endedAt - startedAt, stopReason: report.stopReason, runtimeStopped: report.runtimeStopped, counts: report.final?.counts, timings: report.final?.timings?.length, diskBefore: report.diskBefore, diskAfter: report.diskAfter }));
}
