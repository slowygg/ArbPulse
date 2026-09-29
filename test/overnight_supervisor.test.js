import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireSupervisorLock, buildOvernightReport, OvernightReason, OvernightSupervisor } from '../overnight/supervisor.js';
import { formatSessionStatus } from '../scripts/paper-soak.mjs';

class FakeChild extends EventEmitter {
  constructor(pid, alive) { super(); this.pid = pid; this.exitCode = null; this.alive = alive; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); alive.add(pid); }
  kill(signal = 'SIGTERM') { if (this.exitCode !== null) return false; this.alive.delete(this.pid); this.exitCode = 0; queueMicrotask(() => this.emit('exit', 0, signal)); return true; }
}

function tempRoot() { return mkdtempSync(join(tmpdir(), 'arbpulse-overnight-')); }
function healthy({ pid, port, telegram = false, journalError = null } = {}) {
  return {
    mode: 'paper', runtime: { safety: { paperMode: true, liveTradingEnabled: false, autoExecution: false } },
    services: { notifications: telegram ? { configured: true, telegramInbound: { enabled: true, polling: true, ownerPid: pid, ownerPort: port, lockStatus: 'OWNED' } } : { configured: false }, evidenceJournal: journalError ? { status: 'DEGRADED', lastError: journalError } : { status: 'HEALTHY' } }
  };
}

function createHarness(overrides = {}) {
  const root = tempRoot(); const alive = new Set(); const children = []; const timers = [];
  let pid = 6000;
  const spawn = (_command, _args, options) => { const child = new FakeChild(++pid, alive); child.spawnOptions = options; children.push(child); return child; };
  const supervisor = new OvernightSupervisor({
    cwd: overrides.cwd ?? root, root: join(root, 'overnight'), soakRoot: join(root, 'paper-soak'), port: 9789,
    requestedDurationMs: 60_000, healthIntervalMs: 5_000, unhealthyWindowMs: 5_000, healthFailureThreshold: 2,
    minimumFreeBytes: 1, criticalFreeBytes: 1, maxRuntimeRestarts: 2, spawn, isAlive: (value) => alive.has(value),
    portInUse: async () => false, diskFree: () => 10 ** 9, healthCheck: async () => healthy({ pid: supervisor.runtime?.pid, port: 9789 }),
    timer: (fn, ms) => { const entry = { fn, ms, cancelled: false }; timers.push(entry); return entry; }, clearTimer: (entry) => { entry.cancelled = true; },
    ...overrides
  });
  return { root, alive, children, timers, supervisor };
}

test('future overnight run owns only its spawned runtime and soak, with persistent manifest and heartbeat', async () => {
  const harness = createHarness();
  const result = await harness.supervisor.start();
  assert.equal(result.status, 'RUNNING');
  assert.equal(harness.children.length, 2);
  assert.equal(existsSync(join(harness.supervisor.directory, 'manifest.json')), true);
  assert.equal(existsSync(join(harness.supervisor.directory, 'heartbeat.json')), true);
  assert.equal(harness.children[0].spawnOptions.windowsHide, true);
  assert.equal(harness.supervisor.manifest.soak.segments.length, 1);
  harness.children[0].stdout.emit('data', Buffer.alloc(3 * 1024 * 1024));
  assert.ok(statSync(join(harness.supervisor.directory, 'runtime.out.log')).size <= 2 * 1024 * 1024);
  await harness.supervisor.stop();
});

test('future runner fails closed before spawn when the requested port is occupied', async () => {
  const harness = createHarness({ portInUse: async () => true });
  const result = await harness.supervisor.start();
  assert.equal(result.status, 'FAILED');
  assert.equal(harness.supervisor.manifest.terminationReason, OvernightReason.PORT_CONFLICT);
  assert.equal(harness.children.length, 0);
});

test('paper safety and telegram ownership gates block soak startup', async () => {
  const harness = createHarness({ healthCheck: async () => ({ mode: 'live', runtime: { safety: { paperMode: false, liveTradingEnabled: true, autoExecution: false } }, services: { notifications: { configured: false } } }) });
  await harness.supervisor.start();
  assert.equal(harness.supervisor.manifest.terminationReason, OvernightReason.SAFETY_GATE_FAILED);
  assert.equal(harness.children.length, 1);
  const telegramHarness = createHarness({ healthCheck: async () => healthy({ pid: 9999, port: 9789, telegram: true }) });
  await telegramHarness.supervisor.start();
  assert.equal(telegramHarness.supervisor.manifest.terminationReason, OvernightReason.TELEGRAM_LOCK_CONFLICT);
  assert.equal(telegramHarness.children.length, 1);
});

test('live supervisor lock blocks a second controller and recovers a stale lock', () => {
  const root = tempRoot(); const file = join(root, 'overnight.lock');
  const owner = acquireSupervisorLock({ file, runId: 'one', port: 9789, pid: 111, isAlive: (pid) => pid === 111 });
  const blocked = acquireSupervisorLock({ file, runId: 'two', port: 9789, pid: 222, isAlive: (pid) => pid === 111 });
  assert.equal(owner.acquired, true); assert.equal(blocked.acquired, false); assert.equal(blocked.status, 'BLOCKED');
  const recovered = acquireSupervisorLock({ file, runId: 'two', port: 9789, pid: 222, isAlive: () => false });
  assert.equal(recovered.acquired, true); assert.equal(recovered.status, 'STALE_RECOVERED'); recovered.release();
});

test('one transient health failure does not restart an owned runtime', async () => {
  let calls = 0;
  const harness = createHarness({ healthCheck: async () => { calls += 1; if (calls === 2) throw new Error('temporary localhost timeout'); return healthy({ pid: harness.supervisor.runtime?.pid, port: 9789 }); } });
  await harness.supervisor.start();
  await harness.supervisor.tickLoop();
  assert.equal(harness.supervisor.manifest.runtime.restartCount, 0);
  assert.equal(harness.children.length, 2);
  await harness.supervisor.stop();
});

test('owned runtime exit restarts with bounded backoff and crashes fail closed', async () => {
  const harness = createHarness();
  await harness.supervisor.start();
  const original = harness.children[0];
  original.exitCode = 1; harness.alive.delete(original.pid);
  await harness.supervisor.onRuntimeExit(original, 1, null);
  assert.equal(harness.supervisor.manifest.runtime.restartCount, 1);
  await harness.supervisor.onRuntimeExit(original, 1, null);
  assert.equal(harness.supervisor.manifest.runtime.restartCount, 1);
  const restart = harness.timers.find((entry) => entry.ms === 1_000 && !entry.cancelled);
  restart.fn(); await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(harness.children.length, 3);
  harness.supervisor.maxRuntimeRestarts = 0;
  const replacement = harness.children.at(-1); replacement.exitCode = 1; harness.alive.delete(replacement.pid);
  await harness.supervisor.onRuntimeExit(replacement, 1, null);
  assert.equal(harness.supervisor.manifest.terminationReason, OvernightReason.RUNTIME_CRASH_LOOP);
});

test('a dead soak creates a linked new segment without rewriting the old one', async () => {
  const harness = createHarness(); await harness.supervisor.start();
  const oldSoak = harness.children[1]; oldSoak.exitCode = 1; harness.alive.delete(oldSoak.pid);
  await harness.supervisor.onSoakExit(oldSoak, 1, null);
  assert.equal(harness.supervisor.manifest.soak.segments.length, 2);
  assert.equal(harness.supervisor.manifest.soak.segments[0].reason, OvernightReason.SOAK_EXIT);
  assert.notEqual(harness.supervisor.manifest.soak.segments[0].sessionId, harness.supervisor.manifest.soak.segments[1].sessionId);
  await harness.supervisor.stop();
});

test('stale soak metadata is detected without trusting a RUNNING-like session header', () => {
  const root = tempRoot(); const id = 'old';
  mkdirSync(root, { recursive: true }); writeFileSync(join(root, `${id}.jsonl`), `${JSON.stringify({ sessionId: id, startedAt: 1 })}\n`);
  writeFileSync(join(root, `${id}-summary.json`), JSON.stringify({ sessionId: id, samples: 2, lastSampleAt: 2, endedAt: null }));
  const status = formatSessionStatus(id, root, { now: Date.now() + 10_000, staleAfterMs: 1 });
  assert.equal(status.status, 'STALE'); assert.equal(status.staleReason, 'NO_JSONL_OR_SAMPLE_PROGRESS');
});

test('critical disk stops only owned children and evidence journal degradation is non-fatal', async () => {
  let free = 1_000_000_000;
  const harness = createHarness({ criticalFreeBytes: 100, diskFree: () => free, healthCheck: async () => healthy({ pid: harness.supervisor.runtime?.pid, port: 9789, journalError: 'queue write failed' }) });
  await harness.supervisor.start();
  free = 10;
  await harness.supervisor.tickLoop();
  assert.equal(harness.supervisor.manifest.terminationReason, OvernightReason.DISK_LOW);
  assert.equal(harness.children.every((child) => !harness.alive.has(child.pid)), true);
});

test('overnight report derives downtime from recorded exit and restart evidence', () => {
  const report = buildOvernightReport({ runId: 'r', startedAt: 0, endedAt: 100, status: 'COMPLETE', runtime: { restartCount: 1 }, soak: { restartCount: 0, segments: [] }, events: [{ type: 'RUNTIME_STARTED', at: 0 }, { type: 'RUNTIME_EXIT', at: 20 }, { type: 'RUNTIME_STARTED', at: 40 }] });
  assert.equal(report.runtimeDowntimeMs, 20); assert.equal(report.runtimeUptimeMs, 80); assert.equal(report.samples, 0);
});

test('future runner passes a Cyrillic working directory to direct Node child spawning', async () => {
  const root = tempRoot(); const cyrillic = join(root, 'ночной запуск'); mkdirSync(cyrillic);
  const harness = createHarness({ cwd: cyrillic }); await harness.supervisor.start();
  assert.equal(harness.children[0].spawnOptions.cwd, cyrillic); await harness.supervisor.stop();
});
