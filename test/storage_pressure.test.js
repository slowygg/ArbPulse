import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StoragePressureGuard } from '../storage/disk_guard.js';
import { EvidenceJournalWriter } from '../evidence/writer.js';
import { LiveEvidenceJournal } from '../evidence/live_journal.js';

test('storage guard reports pressure without mutating files', () => {
  const guard = new StoragePressureGuard({ path: 'data/arbpulse.sqlite', thresholdBytes: 200, statfs: () => ({ bavail: 100, bsize: 1 }), now: () => 10_000 });
  const status = guard.getStatus();
  assert.equal(status.storagePressure, true);
  assert.equal(status.freeBytes, 100);
  assert.equal(status.thresholdBytes, 200);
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
