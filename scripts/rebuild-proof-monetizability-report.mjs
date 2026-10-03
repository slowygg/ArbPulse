import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { calculateArbitrage } from '../arbitrage/calculator.js';
import { createProofAccumulator, finalizeProofReport, ingestProofEvent, registerPlanCheckpoint, simulateBankSizes } from './proof-monetizability-report.js';

const args = Object.fromEntries(process.argv.slice(2).map(value => {
  const [key, ...rest] = value.replace(/^--/, '').split('=');
  return [key, rest.join('=')];
}));
if (!args.journal || !args['source-report']) throw new Error('USAGE: --journal=<jsonl> --source-report=<json> [--output=<json>]');

const journalPath = resolve(args.journal);
const sourcePath = resolve(args['source-report']);
const source = JSON.parse(await readFile(sourcePath, 'utf8'));
const outputPath = resolve(args.output ?? sourcePath.replace(/\.json$/i, '.rebuilt.json'));
const textPath = outputPath.replace(/\.json$/i, '.txt');
const acc = createProofAccumulator(source.startedAt, source.durationMsRequested);
acc.runtimePid = source.runtimePid;
acc.stopReason = source.stopReason;
acc.observation = source.observation;
acc.providerDiagnostics = source.providerDiagnostics;
acc.safetyViolations = [...(source.safety?.violations ?? [])];
acc.telegramActivity = source.safety?.telegramActivity ?? 0;
acc.latestHealth = {
  safety: { paperMode: source.safety?.paperMode, liveTradingEnabled: source.safety?.liveTradingEnabled, autoExecution: source.safety?.autoExecution },
  telegram: { deliveryEnabled: source.safety?.telegramDelivery, telegramInbound: { polling: source.safety?.telegramPolling }, hardDisabled: source.safety?.telegramHardDisabled }
};

for await (const line of createInterface({ input: createReadStream(journalPath), crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  ingestProofEvent(acc, JSON.parse(line));
}

for (const row of source.opportunities ?? []) for (const checkpoint of row.planCheckpoints ?? [])
  registerPlanCheckpoint(acc, row.shadowId, checkpoint);

const data = finalizeProofReport(acc, source.endedAt, {
  minFreeBytes: source.disk?.minFreeBytes ?? null,
  diskBefore: source.disk?.beforeBytes ?? null,
  diskAfter: source.disk?.afterBytes ?? null
});
if (source.latestSettings) for (const row of data.opportunities) if (row.ready) {
  const plan = acc.cases.get(row.shadowId)?.ready;
  row.bankSimulations = simulateBankSizes(plan, source.latestSettings, calculateArbitrage);
}
data.samples = source.samples ?? [];
data.latestPreparation = source.latestPreparation ?? null;
data.latestSettings = source.latestSettings ?? null;
data.evidenceJournalPath = journalPath;
data.runtimeStopped = source.runtimeStopped;
data.forcedStop = source.forcedStop;
data.rebuiltFromReport = sourcePath;

await writeFile(outputPath, JSON.stringify(data, null, 2));
const text = [
  'ARBPULSE PROOF OF MONETIZABILITY — REBUILT FROM EVIDENCE',
  `Shadows / READY / captureable: ${data.funnel.realShadows} / ${data.funnel.readyToAct} / ${data.funnel.captureableAssisted}`,
  `READY lifetime ms: ${JSON.stringify(data.readyLifetime.individualMs)}`,
  `READY distribution: ${JSON.stringify(data.readyLifetime)}`,
  `Tracking complete: ${data.trackingComplete}`,
  `Stop: ${data.stopReason}; gate: ${data.businessGate.result} — ${data.businessGate.primaryBlocker ?? 'none'}`
].join('\n');
await writeFile(textPath, text + '\n');
console.log(JSON.stringify({ outputPath, textPath, shadows: data.funnel.realShadows, ready: data.funnel.readyToAct,
  captureable: data.funnel.captureableAssisted, readyLifetime: data.readyLifetime, trackingComplete: data.trackingComplete,
  stopReason: data.stopReason, gate: data.businessGate }));
