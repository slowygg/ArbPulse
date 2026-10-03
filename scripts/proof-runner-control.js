export const MAX_PROOF_DURATION_MS = 4 * 60 * 60_000;
export const MAX_CONSECUTIVE_POLL_FAILURES = 3;

export function resolveProofDurationMs(rawValue) {
  const value = Number(rawValue);
  return Math.min(MAX_PROOF_DURATION_MS, Math.max(60_000, value || MAX_PROOF_DURATION_MS));
}

export function recordPollResult(failures, endpoint, succeeded) {
  const next = { ...failures, [endpoint]: succeeded ? 0 : (failures[endpoint] ?? 0) + 1 };
  return { failures: next, exhausted: next[endpoint] >= MAX_CONSECUTIVE_POLL_FAILURES };
}

export function classifyProofRun(stopReason, pass) {
  if (stopReason === 'BUSINESS_GATE_PASS') return pass
    ? { status: 'COMPLETE', result: 'PASS', primaryBlocker: null }
    : { status: 'INCOMPLETE', result: 'INCOMPLETE', primaryBlocker: 'BUSINESS_GATE_EVIDENCE_INCOMPLETE' };
  if (stopReason === 'DURATION_COMPLETE') return pass
    ? { status: 'COMPLETE', result: 'PASS', primaryBlocker: null }
    : { status: 'COMPLETE', result: 'FAIL', primaryBlocker: 'NO_READY_TO_ACT_CASES' };
  if (stopReason === 'SAFETY_GATE_FAILED' || stopReason === 'STORAGE_PRESSURE' || stopReason === 'DISK_FREE_BELOW_8_GIB')
    return { status: 'SAFETY_STOP', result: 'INCOMPLETE', primaryBlocker: stopReason };
  return { status: 'INCOMPLETE', result: 'INCOMPLETE', primaryBlocker: stopReason ?? 'RUN_NOT_COMPLETED' };
}

export async function gracefulStopChild(child, { timeoutMs = 60_000, onForcedStop = () => {} } = {}) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolveExit => child.once('exit', resolveExit));
  if (child.connected) child.send({ type: 'paper-validation-stop' });
  let timedOut = false;
  let timeout;
  const timeoutPromise = new Promise(resolveTimeout => {
    timeout = setTimeout(() => { timedOut = true; resolveTimeout(); }, timeoutMs);
  });
  await Promise.race([exited, timeoutPromise]);
  clearTimeout(timeout);
  if (timedOut && child.exitCode === null) {
    child.kill();
    onForcedStop();
    await exited;
  }
}
