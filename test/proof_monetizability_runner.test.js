import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { classifyProofRun, gracefulStopChild, recordPollResult, resolveProofDurationMs } from '../scripts/proof-runner-control.js';
import { createProofAccumulator, finalizeProofReport } from '../scripts/proof-monetizability-report.js';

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
