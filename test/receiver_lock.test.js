import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireReceiverLock } from '../notifications/receiver_lock.js';

test('receiver lock blocks a live second owner and releases cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbpulse-lock-')); const file = join(dir, 'lock');
  const first = acquireReceiverLock({ file, pid: 101, runtimePort: 8789, startedAt: 1, isAlive: () => true });
  const second = acquireReceiverLock({ file, pid: 202, runtimePort: 8790, startedAt: 2, isAlive: () => true });
  assert.equal(first.status, 'OWNED'); assert.equal(second.status, 'BLOCKED'); assert.equal(second.owner.pid, 101); assert.equal(second.acquired, false); assert.equal(first.release(), true); assert.equal(existsSync(file), false); rmSync(dir, { recursive: true, force: true });
});

test('dead owner is recovered without killing any process', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbpulse-lock-')); const file = join(dir, 'lock');
  const old = acquireReceiverLock({ file, pid: 101, startedAt: 1, isAlive: () => true });
  const recovered = acquireReceiverLock({ file, pid: 202, startedAt: 2, isAlive: (pid) => pid !== 101 });
  assert.equal(old.acquired, true); assert.equal(recovered.status, 'STALE_RECOVERED'); assert.equal(recovered.metadata.pid, 202); recovered.release(); rmSync(dir, { recursive: true, force: true });
});
