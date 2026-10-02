import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StoragePressureGuard } from '../storage/disk_guard.js';
import { EvidenceJournalWriter } from '../evidence/writer.js';
import { LiveEvidenceJournal } from '../evidence/live_journal.js';
import { readJournal } from '../evidence/reader.js';

test('storage guard reports pressure without mutating files', () => {
  const guard = new StoragePressureGuard({ path: 'data/arbpulse.sqlite', thresholdBytes: 200, statfs: () => ({ bavail: 100, bsize: 1 }), now: () => 10_000 });
  const status = guard.getStatus();
  assert.equal(status.storagePressure, true);
  assert.equal(status.freeBytes, 100);
  assert.equal(status.thresholdBytes, 200);
});

test('critical shadow evidence evicts queued telemetry without growing the bounded queue', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'shadow-priority-'));
  const writer = new EvidenceJournalWriter({ file: join(directory, 'journal.jsonl'), maxQueue: 2 });
  writer.writing = true; // Simulate a busy writer so the queue can saturate.
  writer.append({ eventType: 'RUNTIME_HEALTH', sessionId: 's', payload: {} });
  writer.append({ eventType: 'EVENT_PREPARED', sessionId: 's', payload: {} });
  assert.ok(writer.append({ eventType: 'SHADOW_EXECUTION', sessionId: 's', payload: {} }));
  assert.deepEqual(writer.queue.map((e) => e.eventType), ['EVENT_PREPARED', 'SHADOW_EXECUTION']);
  assert.equal(writer.metrics().queueDepth, 2);
  assert.equal(writer.metrics().suppressionReasons.CRITICAL_PRIORITY, 1);
  writer.writing = false;
  await writer.close();
});

test('writer suppresses ephemeral telemetry under pressure but preserves critical evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-pressure-'));
  const file = join(directory, 'journal.jsonl');
  const guard = new StoragePressureGuard({ path: file, thresholdBytes: 200, statfs: () => ({ bavail: 100, bsize: 1 }) });
  const writer = new EvidenceJournalWriter({ file, diskGuard: guard });
  assert.equal(writer.append({ eventType: 'RUNTIME_HEALTH', sessionId: 's', payload: {} }), false);
  assert.ok(writer.append({ eventType: 'SESSION_STARTED', sessionId: 's', payload: {} }));
  await writer.close();
  const text = await readFile(file, 'utf8');
  assert.match(text, /SESSION_STARTED/);
  assert.doesNotMatch(text, /RUNTIME_HEALTH/);
  assert.equal(writer.metrics().suppressionReasons.STORAGE_PRESSURE, 1);
});

test('bounded journal batches preserve every critical ID, order and shutdown marker', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'shadow-drain-'));
  const file = join(directory, 'journal.jsonl');
  const writer = new EvidenceJournalWriter({ file, maxQueue: 1000 });
  for (let i = 0; i < 700; i++) writer.append({ eventType: 'SHADOW_CHECKPOINT', eventId: `C${i}`, sessionId: 's', payload: { index: i } });
  writer.append({ eventType: 'SESSION_STOPPED', sessionId: 's', payload: {} });
  await writer.close();
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 701);
  assert.deepEqual(rows.slice(0, 700).map((e) => e.eventId), Array.from({ length: 700 }, (_, i) => `C${i}`));
  assert.equal(rows.at(-1).eventType, 'SESSION_STOPPED');
  assert.equal(writer.metrics().queueDepth, 0);
  assert.equal(writer.metrics().droppedEvents, 0);
});

test('unchanged lifecycle snapshots with only age changes are deduplicated', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-dedupe-'));
  let now = 10_000;
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'dedupe', directory, now: () => now });
  const candidate = {
    id: 'candidate-1', eventId: 'event-1', marketId: 'market-1', phase: 'LIVE', status: 'UNVERIFIED_MAPPING',
    homeTeam: 'Alpha', awayTeam: 'Bravo', rawArbRoiPct: 4,
    bookmaker: { name: 'PARI', slug: 'pari', outcome: 'Alpha', outcomeKey: 'w1', odds: 2.1 },
    polymarket: { tokenId: 'token-1', outcome: 'Bravo', asks: [{ price: 0.44, size: 20 }] },
    sourceTimestamps: { bookmaker: 9_995, polymarket: 9_996 }, observedTimestamps: { bookmaker: 9_995, polymarket: 9_996 }
  };
  journal.observeOpportunities([candidate], { now });
  now += 1_000;
  journal.observeOpportunities([candidate], { now });
  await journal.close();
  const text = await readFile(join(directory, 'dedupe.jsonl'), 'utf8');
  assert.equal((text.match(/CANDIDATE_UPDATED/g) ?? []).length, 0);
});

test('semantic lifecycle evidence keeps material calculator and blocker transitions but ignores volatile PM receipt time', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-semantic-'));
  let now = 10_000;
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'semantic', directory, now: () => now });
  const base = {
    id: 'candidate-semantic', eventId: 'event-semantic', marketId: 'market-semantic', phase: 'LIVE', status: 'UNVERIFIED_MAPPING', calculationState: 'EXECUTABLE',
    homeTeam: 'Alpha', awayTeam: 'Bravo', rawArbRoiPct: 4.2, availableLiquidityUsdc: 100,
    bookmaker: { name: 'MelBet', slug: 'melbet', outcome: 'Alpha', outcomeKey: 'w1', odds: 2.1 },
    polymarket: { tokenId: 'token-semantic', outcome: 'Bravo', asks: [{ price: 0.44, size: 100 }], vwap: 0.44 },
    sourceTimestamps: { bookmaker: 9_995, polymarket: 9_996 }, observedTimestamps: { bookmaker: 10_000, polymarket: 10_000 },
    workingCapitalRub: 2000, bookmakerStakeRub: 1000, polymarketShares: 20, polymarketCostUsd: 8.8, polymarketCostRub: 733, guaranteedProfitRub: 80, previewRoiPct: 4
  };
  journal.observeOpportunities([base], { now });
  now += 1_000;
  // Only receipt/age telemetry moved. No lifecycle, blocked, or PM evidence is added.
  journal.observeOpportunities([{ ...base, observedTimestamps: { bookmaker: 10_001, polymarket: 10_001 } }], { now });
  now += 1_000;
  // A materially different executable PM price must retain a new calculation snapshot.
  journal.observeOpportunities([{ ...base, polymarket: { ...base.polymarket, asks: [{ price: 0.45, size: 100 }], vwap: 0.45 } }], { now });
  now += 1_000;
  // The transition out of the orientation block is evidence even with unchanged odds.
  journal.observeOpportunities([{ ...base, status: 'EXECUTABLE', orientationVerified: true, orientationEvidence: 'MANUAL_EVENT_VERIFICATION' }], { now });
  await journal.close();
  const journalEvents = (await readJournal(join(directory, 'semantic.jsonl'))).events;
  const text = await readFile(join(directory, 'semantic.jsonl'), 'utf8');
  assert.equal(journalEvents.filter((event) => event.eventType === 'CANDIDATE_UPDATED').length, 2);
  assert.equal(journalEvents.filter((event) => event.eventType === 'CANDIDATE_BLOCKED').length, 1);
  assert.equal(journalEvents.filter((event) => event.eventType === 'POLYMARKET_BOOK_VERSION').length, 2);
  assert.match(text, /MANUAL_EVENT_VERIFICATION/);
  assert.match(text, /"status":"EXECUTABLE"/);
});

test('compact health records state changes immediately and otherwise samples periodically', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-health-'));
  let now = 10_000;
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'health', directory, now: () => now, healthIntervalMs: 30_000 });
  const health = { bookmaker: { status: 'ONLINE', connected: true, transportConnected: true, streamSubscribed: true, streamReady: true, bookmakerCoverage: { MelBet: { configured: true, quotes: 10, freshQuotes: 0 } } }, polymarket: { status: 'ONLINE', connected: true, transportConnected: true, dataStatus: 'FRESH', freshBookCount: 5, staleBookCount: 1 }, notifications: { alertsEnabled: false, hardDisabled: true, commandPolling: false, telegramInbound: { lockStatus: 'DISABLED' } } };
  journal.observeRuntimeHealth(health);
  now += 1_000; journal.observeRuntimeHealth({ ...health, bookmaker: { ...health.bookmaker, wsFrames: 999 } });
  now += 30_000; journal.observeRuntimeHealth(health);
  now += 1_000; journal.observeRuntimeHealth({ ...health, bookmaker: { ...health.bookmaker, status: 'OFFLINE', connected: false } });
  await journal.close();
  const journalEvents = (await readJournal(join(directory, 'health.jsonl'))).events;
  const text = await readFile(join(directory, 'health.jsonl'), 'utf8');
  assert.equal(journalEvents.filter((event) => event.eventType === 'RUNTIME_HEALTH').length, 3);
  assert.doesNotMatch(text, /wsFrames/);
  assert.match(text, /"status":"OFFLINE"/);
});

test('scoped refreshes do not repeatedly journal the same candidate disappearance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-disappeared-'));
  let now = 10_000;
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'disappeared', directory, now: () => now });
  const candidate = { id: 'candidate-gone', eventId: 'event-gone', marketId: 'market-gone', phase: 'LIVE', status: 'STALE', bookmaker: { name: 'PARI', slug: 'pari', odds: 2, outcomeKey: 'w1' }, polymarket: { tokenId: 'token-gone', asks: [{ price: 0.4, size: 10 }] }, sourceTimestamps: { bookmaker: 9_000, polymarket: 9_000 }, observedTimestamps: { bookmaker: 9_000, polymarket: 9_000 } };
  journal.observeOpportunities([candidate], { now });
  now += 1_000; journal.observeOpportunities([], { now });
  // A later scoped result can contain the candidate again, then omit it again.
  now += 1_000; journal.observeOpportunities([candidate], { now });
  now += 1_000; journal.observeOpportunities([], { now });
  await journal.close();
  const events = (await readJournal(join(directory, 'disappeared.jsonl'))).events;
  assert.equal(events.filter((event) => event.eventType === 'CANDIDATE_DISAPPEARED').length, 1);
});
