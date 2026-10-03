import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { classifyProofRun, gracefulStopChild, recordPollResult, resolveProofDurationMs } from '../scripts/proof-runner-control.js';
import { createProofAccumulator, finalizeProofReport, updateProviderDiagnostics } from '../scripts/proof-monetizability-report.js';

test('proof runner defaults to four hours and honors explicit bounded duration', () => {
  assert.equal(resolveProofDurationMs(undefined), 4 * 60 * 60_000);
  assert.equal(resolveProofDurationMs('90000'), 90_000);
  assert.equal(resolveProofDurationMs(String(5 * 60 * 60_000)), 4 * 60 * 60_000);
});

test('one transient polling timeout is retriable and a successful poll resets its streak', () => {
  const first = recordPollResult({}, 'health', false);
  assert.equal(first.exhausted, false);
  const recovered = recordPollResult(first.failures, 'health', true);
  assert.equal(recovered.failures.health, 0);
  assert.equal(recovered.exhausted, false);
});

test('repeated safety poll failures become technical incomplete, not a monetizability failure', () => {
  assert.equal(recordPollResult({ health: 2 }, 'health', false).exhausted, true);
  assert.deepEqual(classifyProofRun('RUNNER_HEALTH_POLL_TIMEOUT', false), {
    status: 'INCOMPLETE', result: 'INCOMPLETE', primaryBlocker: 'RUNNER_HEALTH_POLL_TIMEOUT'
  });
});

test('actual unsafe health is a safety stop and a complete zero-case run remains a business failure', () => {
  assert.deepEqual(classifyProofRun('SAFETY_GATE_FAILED', false), {
    status: 'SAFETY_STOP', result: 'INCOMPLETE', primaryBlocker: 'SAFETY_GATE_FAILED'
  });
  assert.deepEqual(classifyProofRun('DURATION_COMPLETE', false), {
    status: 'COMPLETE', result: 'FAIL', primaryBlocker: 'NO_READY_TO_ACT_CASES'
  });
  const acc = createProofAccumulator(1, 1000);
  acc.stopReason = 'RUNNER_HEALTH_POLL_TIMEOUT';
  const report = finalizeProofReport(acc, 10);
  assert.equal(report.runCompletion, 'INCOMPLETE');
  assert.equal(report.businessGate.primaryBlocker, 'RUNNER_HEALTH_POLL_TIMEOUT');
});

test('proof runner requests graceful stop and waits for runtime exit', async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  child.connected = true;
  child.send = message => {
    assert.deepEqual(message, { type: 'paper-validation-stop' });
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };
  child.kill = () => assert.fail('normal stop must not kill runtime');
  await gracefulStopChild(child, { timeoutMs: 10 });
  assert.equal(child.exitCode, 0);
});

test('provider diagnostics tolerate a recoverable outage and persist transition details', () => {
  const acc = createProofAccumulator(1, 10_000);
  updateProviderDiagnostics(acc, { bookmaker: { status: 'ONLINE' }, polymarket: { status: 'ONLINE', dataStatus: 'FRESH' } }, 1000);
  const degraded = updateProviderDiagnostics(acc, {
    bookmaker: { status: 'ONLINE' },
    polymarket: { status: 'ONLINE', dataStatus: 'SOURCE_DOWN', lastError: 'timeout' }
  }, 2000);
  assert.equal(degraded.expired, false);
  assert.equal(acc.providerDiagnostics.providers.polymarket.outage.reason, 'timeout');
  const recovered = updateProviderDiagnostics(acc, {
    bookmaker: { status: 'ONLINE' }, polymarket: { status: 'ONLINE', dataStatus: 'FRESH' }
  }, 3000);
  assert.equal(recovered.degraded, false);
  assert.deepEqual(acc.providerDiagnostics.outages[0], {
    provider: 'polymarket', offlineAt: 2000, lastFreshAt: 1000, reason: 'timeout', status: 'ONLINE',
    dataStatus: 'SOURCE_DOWN', recoverySucceeded: true,
    reconnectAt: 3000, outageDurationMs: 1000
  });
});

test('provider diagnostics expire only after the bounded outage tolerance', () => {
  const acc = createProofAccumulator(1, 10_000);
  updateProviderDiagnostics(acc, { bookmaker: { status: 'ONLINE' }, polymarket: { status: 'ONLINE' } }, 1000);
  assert.equal(updateProviderDiagnostics(acc, { bookmaker: { status: 'ONLINE' }, polymarket: { status: 'OFFLINE', lastError: 'down' } }, 2_000).expired, false);
  assert.equal(updateProviderDiagnostics(acc, { bookmaker: { status: 'ONLINE' }, polymarket: { status: 'OFFLINE', lastError: 'down' } }, 61_999).expired, false);
  assert.equal(updateProviderDiagnostics(acc, { bookmaker: { status: 'ONLINE' }, polymarket: { status: 'OFFLINE', lastError: 'down' } }, 62_000).expired, true);
});

test('provider outage remains INCOMPLETE even when numeric proof targets were already met', () => {
  assert.deepEqual(classifyProofRun('PROVIDER_OFFLINE', true), {
    status: 'INCOMPLETE', result: 'INCOMPLETE', primaryBlocker: 'PROVIDER_OFFLINE'
  });
  assert.deepEqual(classifyProofRun('DURATION_COMPLETE', true), {
    status: 'COMPLETE', result: 'PASS', primaryBlocker: null
  });
});
