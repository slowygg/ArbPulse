import { appendFileSync, openSync, closeSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn as spawnChild } from 'node:child_process';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { formatSessionStatus, loadSessionSummary } from '../scripts/paper-soak.mjs';

export const OvernightReason = Object.freeze({
  PORT_CONFLICT: 'PORT_CONFLICT', SAFETY_GATE_FAILED: 'SAFETY_GATE_FAILED', TELEGRAM_LOCK_CONFLICT: 'TELEGRAM_LOCK_CONFLICT',
  RUNTIME_EXIT: 'RUNTIME_EXIT', RUNTIME_UNHEALTHY: 'RUNTIME_UNHEALTHY', RUNTIME_CRASH_LOOP: 'RUNTIME_CRASH_LOOP',
  SOAK_EXIT: 'SOAK_EXIT', SOAK_STALE: 'SOAK_STALE', DISK_LOW: 'DISK_LOW', SUPERVISOR_SHUTDOWN: 'SUPERVISOR_SHUTDOWN',
  DURATION_COMPLETE: 'DURATION_COMPLETE', UNKNOWN: 'UNKNOWN'
});

const GB = 1024 ** 3;
const MAX_CHILD_LOG_BYTES = 2 * 1024 * 1024;
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const nowId = (now) => new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const readJson = (path) => { try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; } catch { return null; } };
const processAlive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const defaultDiskFree = (path) => { const stat = statfsSync(path); return Number(stat.bavail) * Number(stat.bsize); };
const defaultPortInUse = (port) => new Promise((resolvePromise) => {
  const socket = createConnection({ host: '127.0.0.1', port });
  const done = (value) => { socket.removeAllListeners(); socket.destroy(); resolvePromise(value); };
  socket.once('connect', () => done(true)); socket.once('error', () => done(false)); socket.setTimeout(600, () => done(false));
});

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2));
  renameSync(temporary, path);
}

function boundedLogAppender(path, maxBytes = MAX_CHILD_LOG_BYTES) {
  mkdirSync(dirname(path), { recursive: true });
  let written = existsSync(path) ? Math.min(statSync(path).size, maxBytes) : 0;
  return (chunk) => {
    if (written >= maxBytes) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const retained = bytes.subarray(0, Math.max(0, maxBytes - written));
    if (!retained.length) return;
    appendFileSync(path, retained);
    written += retained.length;
  };
}

export function acquireSupervisorLock({ file, runId, port, pid = process.pid, startedAt = Date.now(), isAlive = processAlive } = {}) {
  const metadata = { pid, runId, port, startedAt };
  mkdirSync(dirname(file), { recursive: true });
  try {
    const descriptor = openSync(file, 'wx');
    writeFileSync(descriptor, JSON.stringify(metadata)); closeSync(descriptor);
    return { acquired: true, status: 'OWNED', metadata, release: () => { try { if (readJson(file)?.pid === pid) unlinkSync(file); } catch {} } };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const owner = readJson(file);
    if (owner?.pid && isAlive(owner.pid)) return { acquired: false, status: 'BLOCKED', owner };
    try { unlinkSync(file); const descriptor = openSync(file, 'wx'); writeFileSync(descriptor, JSON.stringify(metadata)); closeSync(descriptor); } catch { return { acquired: false, status: 'BLOCKED', owner: owner ?? null }; }
    return { acquired: true, status: 'STALE_RECOVERED', metadata, release: () => { try { if (readJson(file)?.pid === pid) unlinkSync(file); } catch {} } };
  }
}

function cleanChildExit(child) {
  return child?.exitCode !== null && child?.exitCode !== undefined;
}

function waitForChildExit(child, timeoutMs = 5_000) {
  if (!child || cleanChildExit(child)) return Promise.resolve();
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolvePromise();
    };
    const timeout = setTimeout(done, timeoutMs);
    child.once?.('exit', done);
  });
}

function defaultHealthCheck(port) {
  return async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
    if (!response.ok) throw new Error(`LOCAL_HEALTH_HTTP_${response.status}`);
    return response.json();
  };
}

function runtimeSafety(health, { pid, port }) {
  const safety = health?.runtime?.safety ?? health?.safety ?? {};
  const paper = health?.mode === 'paper' && safety.paperMode === true && safety.liveTradingEnabled === false && safety.autoExecution === false;
  if (!paper) return { ok: false, reason: OvernightReason.SAFETY_GATE_FAILED };
  const telegram = health?.services?.notifications ?? {};
  if (!telegram.configured) return { ok: true, telegram: 'NOT_CONFIGURED' };
  const inbound = telegram.telegramInbound ?? {};
  const lockOwned = inbound.enabled === true && inbound.polling === true && Number(inbound.ownerPid) === Number(pid) && Number(inbound.ownerPort) === Number(port) && inbound.lockStatus === 'OWNED';
  return lockOwned ? { ok: true, telegram: 'OWNED' } : { ok: false, reason: OvernightReason.TELEGRAM_LOCK_CONFLICT };
}

function appendEvent(manifest, event) {
  manifest.events = [...(manifest.events ?? []), event].slice(-200);
}

export class OvernightSupervisor {
  constructor({
    cwd = process.cwd(), root = resolve('data/overnight'), soakRoot = resolve('data/paper-soak'), port = 8789,
    requestedDurationMs = 24 * 60 * 60_000, healthIntervalMs = 10_000, healthFailureThreshold = 3,
    unhealthyWindowMs = 45_000, soakStaleAfterMs = 45_000, maxRuntimeRestarts = 3,
    minimumFreeBytes = 5 * GB, criticalFreeBytes = 2 * GB, runtimeArgs = ['app/main.js'], soakArgs = ['scripts/paper-soak.mjs', 'soak'],
    spawn = spawnChild, healthCheck = null, portInUse = defaultPortInUse, diskFree = defaultDiskFree, isAlive = processAlive,
    now = () => Date.now(), timer = setTimeout, clearTimer = clearTimeout, runId = null
  } = {}) {
    this.cwd = cwd; this.root = root; this.soakRoot = soakRoot; this.port = Number(port); this.requestedDurationMs = Number(requestedDurationMs);
    this.healthIntervalMs = Math.max(5_000, Number(healthIntervalMs) || 10_000); this.healthFailureThreshold = Math.max(2, Number(healthFailureThreshold) || 3);
    this.unhealthyWindowMs = Math.max(this.healthIntervalMs, Number(unhealthyWindowMs) || 45_000); this.soakStaleAfterMs = Math.max(10_000, Number(soakStaleAfterMs) || 45_000);
    this.maxRuntimeRestarts = Math.max(0, Number(maxRuntimeRestarts) || 0); this.minimumFreeBytes = minimumFreeBytes; this.criticalFreeBytes = criticalFreeBytes;
    this.runtimeArgs = runtimeArgs; this.soakArgs = soakArgs; this.spawn = spawn; this.healthCheck = healthCheck ?? defaultHealthCheck(this.port);
    this.portInUse = portInUse; this.diskFree = diskFree; this.isAlive = isAlive; this.now = now; this.timer = timer; this.clearTimer = clearTimer;
    this.runId = runId ?? `overnight-${nowId(this.now())}`; this.directory = join(this.root, this.runId); this.manifestPath = join(this.directory, 'manifest.json');
    this.heartbeatPath = join(this.directory, 'heartbeat.json'); this.lockPath = join(this.root, 'overnight-supervisor.lock');
    this.runtime = null; this.soak = null; this.heartbeatTimer = null; this.durationTimer = null; this.restartTimer = null; this.stopping = false; this.tickInFlight = false; this.lock = null;
    this.handledRuntimeExits = new WeakSet(); this.handledSoakExits = new WeakSet();
    this.manifest = this.newManifest();
  }

  newManifest() {
    return { schemaVersion: 1, runId: this.runId, supervisorPid: process.pid, startedAt: null, endedAt: null, status: 'PENDING', requestedDurationMs: this.requestedDurationMs,
      runtime: { port: this.port, currentPid: null, restartCount: 0, lastStartAt: null, lastExitAt: null, lastExitCode: null, lastExitSignal: null, lastKnownHealthAt: null, consecutiveHealthFailures: 0, lastFailureAt: null },
      soak: { currentPid: null, currentSessionId: null, segments: [], restartCount: 0, lastSampleAt: null, lastKnownFileSize: null, lastProgressAt: null, lastFailureAt: null },
      safety: { paperMode: null, liveTradingEnabled: null, autoExecution: null }, powerPolicy: 'NOT_MODIFIED_COMPUTER_MUST_REMAIN_AWAKE', terminationReason: null, lastError: null, events: [] };
  }

  persist() { atomicJson(this.manifestPath, this.manifest); }
  persistHeartbeat() {
    atomicJson(this.heartbeatPath, { supervisorPid: process.pid, status: this.manifest.status, updatedAt: this.now(), runtimePid: this.manifest.runtime.currentPid, runtimeHealthy: this.manifest.runtime.consecutiveHealthFailures === 0, soakPid: this.manifest.soak.currentPid, soakHealthy: this.manifest.soak.status ?? 'UNKNOWN', currentSessionId: this.manifest.soak.currentSessionId, lastSampleAt: this.manifest.soak.lastSampleAt, lastJsonlGrowthAt: this.manifest.soak.lastProgressAt, restartCounts: { runtime: this.manifest.runtime.restartCount, soak: this.manifest.soak.restartCount } });
  }
  event(type, details = {}) { appendEvent(this.manifest, { at: this.now(), type, ...details }); this.persist(); }

  async start() {
    mkdirSync(this.directory, { recursive: true });
    this.lock = acquireSupervisorLock({ file: this.lockPath, runId: this.runId, port: this.port, isAlive: this.isAlive });
    if (!this.lock.acquired) return this.fail(OvernightReason.PORT_CONFLICT, { lockOwner: this.lock.owner, startup: true });
    const free = this.diskFree(this.cwd);
    if (!Number.isFinite(free) || free < this.minimumFreeBytes) return this.fail(OvernightReason.DISK_LOW, { freeBytes: free, startup: true });
    if (await this.portInUse(this.port)) return this.fail(OvernightReason.PORT_CONFLICT, { port: this.port, startup: true });
    this.manifest.startedAt = this.now(); this.manifest.status = 'STARTING'; this.persist(); this.persistHeartbeat();
    this.launchRuntime();
    const health = await this.waitForHealthyRuntime();
    if (!health.ok) return this.fail(health.reason ?? OvernightReason.SAFETY_GATE_FAILED, { startup: true });
    this.launchSoak();
    this.manifest.status = 'RUNNING'; this.event('RUNNING');
    this.heartbeatTimer = this.timer(() => { void this.tickLoop(); }, this.healthIntervalMs);
    this.durationTimer = this.timer(() => { void this.stop(OvernightReason.DURATION_COMPLETE); }, this.requestedDurationMs);
    return this.status();
  }

  spawnToLogs(kind, args, environment = {}) {
    const outPath = join(this.directory, `${kind}.out.log`); const errPath = join(this.directory, `${kind}.err.log`);
    const out = boundedLogAppender(outPath); const err = boundedLogAppender(errPath);
    const child = this.spawn(process.execPath, args, { cwd: this.cwd, env: { ...process.env, ...environment }, windowsHide: true, detached: false, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on?.('data', out); child.stderr?.on?.('data', err);
    return child;
  }

  launchRuntime() {
    const child = this.spawnToLogs('runtime', this.runtimeArgs, { PORT: String(this.port) });
    this.runtime = child; this.manifest.runtime.currentPid = child.pid ?? null; this.manifest.runtime.lastStartAt = this.now(); this.event('RUNTIME_STARTED', { pid: child.pid ?? null });
    child.once?.('exit', (code, signal) => { void this.onRuntimeExit(child, code, signal); });
    child.once?.('error', (error) => { void this.onRuntimeExit(child, null, `SPAWN_ERROR:${String(error?.code ?? 'UNKNOWN')}`); });
  }

  async waitForHealthyRuntime() {
    const deadline = this.now() + Math.max(15_000, this.unhealthyWindowMs);
    while (!this.stopping && this.now() < deadline) {
      const check = await this.checkHealth();
      if (check.ok) return check;
      if ([OvernightReason.SAFETY_GATE_FAILED, OvernightReason.TELEGRAM_LOCK_CONFLICT].includes(check.reason)) return check;
      if (!this.runtime || cleanChildExit(this.runtime) || !this.isAlive(this.runtime.pid)) return { ok: false, reason: OvernightReason.RUNTIME_EXIT };
      await sleep(500);
    }
    return { ok: false, reason: this.manifest.runtime.consecutiveHealthFailures ? OvernightReason.RUNTIME_UNHEALTHY : OvernightReason.SAFETY_GATE_FAILED };
  }

  launchSoak() {
    const index = this.manifest.soak.segments.length + 1;
    const sessionId = `${nowId(this.now())}-${index}`;
    const child = this.spawnToLogs('soak', this.soakArgs, { PORT: String(this.port), ARBPULSE_RUNTIME_URL: `http://127.0.0.1:${this.port}`, PAPER_SOAK_SESSION_ID: sessionId });
    const segment = { sessionId, startedAt: this.now(), endedAt: null, reason: null, pid: child.pid ?? null, dataPath: join(this.soakRoot, `${sessionId}.jsonl`) };
    this.soak = child; this.manifest.soak.currentPid = child.pid ?? null; this.manifest.soak.currentSessionId = sessionId; this.manifest.soak.segments.push(segment); this.event('SOAK_STARTED', { pid: child.pid ?? null, sessionId });
    child.once?.('exit', (code, signal) => { void this.onSoakExit(child, code, signal); });
    child.once?.('error', (error) => { void this.onSoakExit(child, null, `SPAWN_ERROR:${String(error?.code ?? 'UNKNOWN')}`); });
  }

  async checkHealth() {
    if (!this.runtime || cleanChildExit(this.runtime) || !this.isAlive(this.runtime.pid)) return { ok: false, reason: OvernightReason.RUNTIME_EXIT };
    try {
      const health = await this.healthCheck(); const safety = runtimeSafety(health, { pid: this.runtime.pid, port: this.port });
      const values = health?.runtime?.safety ?? health?.safety ?? {};
      this.manifest.safety = { paperMode: values.paperMode === true, liveTradingEnabled: values.liveTradingEnabled === true, autoExecution: values.autoExecution === true };
      if (!safety.ok) return { ok: false, reason: safety.reason, health };
      this.manifest.runtime.lastKnownHealthAt = this.now(); this.manifest.runtime.consecutiveHealthFailures = 0; this.persist();
      return { ok: true, health };
    } catch (error) {
      this.manifest.runtime.consecutiveHealthFailures += 1; this.manifest.lastError = String(error?.message ?? error).slice(0, 300); this.persist();
      return { ok: false, reason: OvernightReason.RUNTIME_UNHEALTHY, error };
    }
  }

  async tickLoop() {
    if (this.stopping || this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      const free = this.diskFree(this.cwd);
      if (!Number.isFinite(free) || free < this.criticalFreeBytes) { await this.stop(OvernightReason.DISK_LOW); return; }
      const health = await this.checkHealth();
      if (!health.ok && health.reason === OvernightReason.TELEGRAM_LOCK_CONFLICT) { await this.stop(OvernightReason.TELEGRAM_LOCK_CONFLICT); return; }
      if (!health.ok && this.manifest.runtime.consecutiveHealthFailures >= this.healthFailureThreshold && this.now() - (this.manifest.runtime.lastKnownHealthAt ?? this.manifest.runtime.lastStartAt ?? this.now()) >= this.unhealthyWindowMs) {
        this.event(OvernightReason.RUNTIME_UNHEALTHY, { pid: this.runtime?.pid ?? null, failures: this.manifest.runtime.consecutiveHealthFailures });
        this.stopOwnedChild(this.runtime); // exit handler performs bounded restart.
      }
      this.monitorSoak(); this.persistHeartbeat();
    } finally {
      this.tickInFlight = false;
      if (!this.stopping) this.heartbeatTimer = this.timer(() => { void this.tickLoop(); }, this.healthIntervalMs);
    }
  }

  monitorSoak() {
    const id = this.manifest.soak.currentSessionId; if (!id || !this.soak) return;
    const status = formatSessionStatus(id, this.soakRoot, { now: this.now(), staleAfterMs: this.soakStaleAfterMs });
    this.manifest.soak.status = this.isAlive(this.soak.pid) ? (status.status === 'STALE' ? 'STALE' : 'HEALTHY') : 'DEAD';
    this.manifest.soak.samples = status.samples; this.manifest.soak.lastSampleAt = status.lastSampleAt; this.manifest.soak.lastProgressAt = status.lastProgressAt;
    try { this.manifest.soak.lastKnownFileSize = existsSync(status.dataPath) ? statSync(status.dataPath).size : null; } catch {}
    if (status.status === 'STALE' && this.isAlive(this.soak.pid)) { this.manifest.soak.lastFailureAt = this.now(); this.event(OvernightReason.SOAK_STALE, { sessionId: id, staleForMs: status.staleForMs }); void this.stopOwnedChild(this.soak); }
    this.persist();
  }

  async onRuntimeExit(child, code, signal) {
    if (child !== this.runtime || this.handledRuntimeExits.has(child)) return;
    this.handledRuntimeExits.add(child);
    this.manifest.runtime.lastExitAt = this.now(); this.manifest.runtime.lastExitCode = code ?? null; this.manifest.runtime.lastExitSignal = signal ?? null; this.manifest.runtime.currentPid = null;
    this.event(OvernightReason.RUNTIME_EXIT, { pid: child.pid ?? null, code: code ?? null, signal: signal ?? null, stdoutLog: 'runtime.out.log', stderrLog: 'runtime.err.log' });
    if (this.stopping) return;
    if (this.manifest.runtime.restartCount >= this.maxRuntimeRestarts) return this.fail(OvernightReason.RUNTIME_CRASH_LOOP, { pid: child.pid ?? null });
    const attempt = ++this.manifest.runtime.restartCount; const delay = Math.min(60_000, 1_000 * (2 ** Math.max(0, attempt - 1)));
    this.restartTimer = this.timer(() => { void (async () => { if (this.stopping) return; if (await this.portInUse(this.port)) this.fail(OvernightReason.PORT_CONFLICT, { port: this.port, during: 'runtime-restart' }); else this.launchRuntime(); })(); }, delay); this.persist();
  }

  async onSoakExit(child, code, signal) {
    if (child !== this.soak || this.handledSoakExits.has(child)) return;
    this.handledSoakExits.add(child);
    const segment = this.manifest.soak.segments.at(-1); if (segment && !segment.endedAt) { segment.endedAt = this.now(); segment.reason = this.stopping ? this.manifest.terminationReason : (this.manifest.soak.status === 'STALE' ? OvernightReason.SOAK_STALE : OvernightReason.SOAK_EXIT); segment.exitCode = code ?? null; segment.exitSignal = signal ?? null; }
    this.manifest.soak.currentPid = null; this.event(OvernightReason.SOAK_EXIT, { pid: child.pid ?? null, code: code ?? null, signal: signal ?? null, stdoutLog: 'soak.out.log', stderrLog: 'soak.err.log' });
    if (this.stopping) return;
    this.manifest.soak.restartCount += 1; this.launchSoak(); this.persist();
  }

  async stopOwnedChild(child, { graceMs = 5_000 } = {}) {
    if (!child || cleanChildExit(child)) return;
    try { child.kill?.('SIGTERM'); } catch {}
    await waitForChildExit(child, graceMs);
    if (!cleanChildExit(child) && this.isAlive(child.pid)) {
      try { child.kill?.('SIGKILL'); } catch {}
      await waitForChildExit(child, 1_000);
    }
  }
  async stop(reason = OvernightReason.SUPERVISOR_SHUTDOWN) {
    if (this.stopping) return this.status(); this.stopping = true; this.manifest.status = 'STOPPING'; this.manifest.terminationReason = reason; this.persist();
    if (this.heartbeatTimer) this.clearTimer(this.heartbeatTimer); if (this.durationTimer) this.clearTimer(this.durationTimer); if (this.restartTimer) this.clearTimer(this.restartTimer);
    await Promise.all([this.stopOwnedChild(this.soak), this.stopOwnedChild(this.runtime)]);
    this.manifest.status = reason === OvernightReason.DURATION_COMPLETE ? 'COMPLETE' : reason === OvernightReason.SUPERVISOR_SHUTDOWN ? 'STOPPED' : 'FAILED'; this.manifest.endedAt = this.now(); this.persist(); this.persistHeartbeat(); this.lock?.release?.();
    return this.status();
  }

  async fail(reason, details = {}) {
    this.stopping = true;
    if (this.heartbeatTimer) this.clearTimer(this.heartbeatTimer); if (this.durationTimer) this.clearTimer(this.durationTimer); if (this.restartTimer) this.clearTimer(this.restartTimer);
    await Promise.all([this.stopOwnedChild(this.soak), this.stopOwnedChild(this.runtime)]);
    this.manifest.status = 'FAILED'; this.manifest.terminationReason = reason; this.manifest.endedAt = this.now(); this.event(reason, details); this.persistHeartbeat(); this.lock?.release?.(); return this.status();
  }
  status() { const started = Number.isFinite(this.manifest.startedAt); return { runId: this.runId, status: this.manifest.status, elapsedMs: started ? this.now() - this.manifest.startedAt : 0, remainingMs: started ? Math.max(0, this.requestedDurationMs - (this.now() - this.manifest.startedAt)) : this.requestedDurationMs, supervisorPid: process.pid, runtime: { alive: Boolean(this.runtime?.pid && this.isAlive(this.runtime.pid)), healthy: this.manifest.runtime.consecutiveHealthFailures === 0, pid: this.manifest.runtime.currentPid, restartCount: this.manifest.runtime.restartCount }, soak: { alive: Boolean(this.soak?.pid && this.isAlive(this.soak.pid)), healthy: this.manifest.soak.status === 'HEALTHY', pid: this.manifest.soak.currentPid, sessionId: this.manifest.soak.currentSessionId, samples: this.manifest.soak.samples ?? 0, lastSampleAt: this.manifest.soak.lastSampleAt, restartCount: this.manifest.soak.restartCount }, safety: this.manifest.safety, lastError: this.manifest.lastError }; }
}

export function latestOvernightRun(root = resolve('data/overnight')) {
  if (!existsSync(root)) return null;
  const runs = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const runId = runs.at(-1);
  if (!runId) return null;
  const path = join(root, runId, 'manifest.json');
  return existsSync(path) ? { path, manifest: readJson(path) } : null;
}

export function buildOvernightReport(manifest, { soakRoot = resolve('data/paper-soak') } = {}) {
  const segments = (manifest?.soak?.segments ?? []).map((segment) => ({ ...segment, summary: loadSessionSummary(segment.sessionId, soakRoot) }));
  const samples = segments.reduce((total, segment) => total + (segment.summary?.samples ?? 0), 0);
  const wallClockDurationMs = Number.isFinite(manifest?.startedAt) ? (manifest?.endedAt ?? Date.now()) - manifest.startedAt : 0;
  const events = manifest?.events ?? [];
  const exits = events.filter((event) => event.type === OvernightReason.RUNTIME_EXIT).sort((a, b) => a.at - b.at);
  const starts = events.filter((event) => event.type === 'RUNTIME_STARTED').sort((a, b) => a.at - b.at);
  let runtimeDowntimeMs = 0;
  for (const exit of exits) {
    const nextStart = starts.find((start) => start.at >= exit.at);
    runtimeDowntimeMs += Math.max(0, (nextStart?.at ?? manifest?.endedAt ?? Date.now()) - exit.at);
  }
  return { runId: manifest?.runId ?? null, status: manifest?.status ?? 'NO_RUN', wallClockDurationMs, runtimeUptimeMs: Math.max(0, wallClockDurationMs - runtimeDowntimeMs), runtimeDowntimeMs, runtimeRestarts: manifest?.runtime?.restartCount ?? 0, soakRestarts: manifest?.soak?.restartCount ?? 0, segments, samples, dataGaps: events.filter((event) => [OvernightReason.RUNTIME_EXIT, OvernightReason.SOAK_EXIT, OvernightReason.SOAK_STALE].includes(event.type)), safety: manifest?.safety ?? null, failureTimeline: events, evidenceJournal: 'DECOUPLED_DEGRADED_DOES_NOT_STOP_RUN', note: 'Local evidence only; this report makes no profitability claim.' };
}
