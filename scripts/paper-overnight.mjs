import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { OvernightSupervisor, buildOvernightReport, latestOvernightRun } from '../overnight/supervisor.js';
import { formatSessionStatus } from './paper-soak.mjs';

const args = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.startsWith('--')).map((arg) => {
  const [key, value = 'true'] = arg.slice(2).split('='); return [key, value];
}));
const command = process.argv.find((arg) => ['run', 'status', 'report'].includes(arg)) ?? 'run';
const root = resolve(process.env.ARBPULSE_OVERNIGHT_DATA_DIR ?? 'data/overnight');
const soakRoot = resolve(process.env.PAPER_SOAK_DATA_DIR ?? 'data/paper-soak');
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };

function currentStatus() {
  const current = latestOvernightRun(root);
  if (!current?.manifest) return { status: 'NO_RUN' };
  const manifest = current.manifest;
  const soak = manifest.soak?.currentSessionId ? formatSessionStatus(manifest.soak.currentSessionId, soakRoot) : null;
  const started = Number.isFinite(manifest.startedAt);
  return {
    runId: manifest.runId, status: manifest.status, elapsedMs: started ? Date.now() - manifest.startedAt : 0,
    remainingMs: started ? Math.max(0, manifest.requestedDurationMs - (Date.now() - manifest.startedAt)) : manifest.requestedDurationMs,
    supervisorPid: manifest.supervisorPid ?? null,
    runtime: { alive: alive(manifest.runtime?.currentPid), healthy: (manifest.runtime?.consecutiveHealthFailures ?? 1) === 0, pid: manifest.runtime?.currentPid ?? null, restartCount: manifest.runtime?.restartCount ?? 0 },
    soak: { alive: alive(manifest.soak?.currentPid), healthy: soak?.status === 'RUNNING', pid: manifest.soak?.currentPid ?? null, sessionId: manifest.soak?.currentSessionId ?? null, samples: soak?.samples ?? 0, lastSampleAt: soak?.lastSampleAt ?? null, restartCount: manifest.soak?.restartCount ?? 0 },
    safety: manifest.safety ?? null, lastError: manifest.lastError ?? null, dataPath: current.path
  };
}

if (command === 'status') console.log(JSON.stringify(currentStatus(), null, 2));
else if (command === 'report') {
  const runId = args.run;
  const current = runId ? { path: join(root, runId, 'manifest.json'), manifest: existsSync(join(root, runId, 'manifest.json')) ? JSON.parse(readFileSync(join(root, runId, 'manifest.json'), 'utf8')) : null } : latestOvernightRun(root);
  if (!current?.manifest) throw new Error('Overnight run not found.');
  console.log(JSON.stringify(buildOvernightReport(current.manifest, { soakRoot }), null, 2));
} else {
  const hours = Number(args.hours ?? 24);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 72) throw new Error('--hours must be between 0 and 72.');
  const supervisor = new OvernightSupervisor({ root, soakRoot, requestedDurationMs: Math.round(hours * 3_600_000), port: Number(args.port ?? process.env.PORT ?? 8789) });
  process.once('SIGINT', () => { void supervisor.stop(); });
  process.once('SIGTERM', () => { void supervisor.stop(); });
  console.log(JSON.stringify(await supervisor.start(), null, 2));
}
