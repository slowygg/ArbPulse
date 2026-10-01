import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EvidenceStoreMaintenance, buildDiagnosticRolloverPlan } from '../storage/evidence_store_maintenance.js';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'arbpulse-retention-'));
  const file = join(directory, 'hot.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE quotes (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, source_timestamp INTEGER NOT NULL, received_timestamp INTEGER NOT NULL, processed_timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE orderbooks (id INTEGER PRIMARY KEY AUTOINCREMENT, market_id TEXT NOT NULL, source_timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE opportunities (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
    CREATE TABLE executions (id TEXT PRIMARY KEY, plan TEXT NOT NULL);
    CREATE TABLE app_preferences (preference_key TEXT PRIMARY KEY, preference_value TEXT NOT NULL, updated_at INTEGER NOT NULL);
  `);
  const quote = db.prepare('INSERT INTO quotes (source, source_timestamp, received_timestamp, processed_timestamp, payload) VALUES (?, ?, ?, ?, ?)');
  const book = db.prepare('INSERT INTO orderbooks (market_id, source_timestamp, payload) VALUES (?, ?, ?)');
  for (let id = 1; id <= 5; id += 1) {
    quote.run('PARI', id, id, id, JSON.stringify({ quoteEventId: `Q-${id}`, providerEventId: 'EVT-1', odds: id }));
    book.run('PM-1', id, JSON.stringify({ polymarketBookEventId: `B-${id}`, tokenId: 'PM-1', asks: [{ price: 0.4, shares: 10 }] }));
  }
  db.prepare('INSERT INTO opportunities (id, snapshot) VALUES (?, ?)').run('ARB-1', JSON.stringify({ orientationEvidence: 'MANUAL_EVENT_VERIFICATION' }));
  db.prepare('INSERT INTO executions (id, plan) VALUES (?, ?)').run('PAPER-1', JSON.stringify({ status: 'PAPER' }));
  db.prepare('INSERT INTO app_preferences (preference_key, preference_value, updated_at) VALUES (?, ?, ?)').run('marathon_orientation', JSON.stringify({ observationId: 'ORIENT-1' }), 1);
  return { directory, file, db };
}

function runToCompletion(maintenance) {
  let result;
  for (let index = 0; index < 50; index += 1) {
    result = maintenance.runSlice({ now: 1_000 + index });
    if (result.status === 'COMPLETE' || result.status === 'NOT_DUE') return result;
  }
  throw new Error('maintenance did not finish');
}

test('diagnostic rollover is bounded while protected runtime and orientation evidence stays hot', () => {
  const { directory, file, db } = fixture();
  try {
    const maintenance = new EvidenceStoreMaintenance({ database: db, databaseFile: file, directory: join(directory, 'archive'), limits: { maxQuoteRows: 2, maxOrderbookRows: 2, batchSize: 1 } });
    const result = runToCompletion(maintenance);
    assert.equal(result.status, 'COMPLETE');
    assert.equal(db.prepare('SELECT count(*) AS n FROM quotes').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM orderbooks').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM opportunities').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM executions').get().n, 1);
    assert.equal(db.prepare("SELECT preference_value FROM app_preferences WHERE preference_key = 'marathon_orientation'").get().preference_value.includes('ORIENT-1'), true);
    assert.equal(maintenance.plan().needsRollover, false);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('archive preserves immutable IDs and V2 quote linkage before source rows are deleted', () => {
  const { directory, file, db } = fixture();
  try {
    const archiveDirectory = join(directory, 'archive');
    const maintenance = new EvidenceStoreMaintenance({ database: db, databaseFile: file, directory: archiveDirectory, limits: { maxQuoteRows: 2, maxOrderbookRows: 2, batchSize: 2 } });
    runToCompletion(maintenance);
    // Completed state is removed; select the only archive through its status data.
    const archiveName = readdirSync(archiveDirectory).find((name) => name.endsWith('.sqlite'));
    const archive = new DatabaseSync(join(archiveDirectory, archiveName), { readOnly: true });
    assert.deepEqual(archive.prepare('SELECT id, payload FROM quotes ORDER BY id').all().map((row) => [row.id, JSON.parse(row.payload).quoteEventId]), [[1, 'Q-1'], [2, 'Q-2'], [3, 'Q-3']]);
    assert.equal(archive.prepare('SELECT count(*) AS n FROM orderbooks').get().n, 3);
    archive.close();
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('interrupted copy resumes without losing or duplicating diagnostic evidence', () => {
  const { directory, file, db } = fixture();
  try {
    const options = { database: db, databaseFile: file, directory: join(directory, 'archive'), limits: { maxQuoteRows: 2, maxOrderbookRows: 2, batchSize: 1 } };
    const first = new EvidenceStoreMaintenance(options);
    assert.equal(first.runSlice({ now: 1 }).status, 'COPYING');
    assert.equal(db.prepare('SELECT count(*) AS n FROM quotes').get().n, 5, 'source remains intact before verification/deletion');
    const resumed = new EvidenceStoreMaintenance(options);
    runToCompletion(resumed);
    assert.equal(db.prepare('SELECT count(*) AS n FROM quotes').get().n, 2);
    const archiveName = readdirSync(join(directory, 'archive')).find((name) => name.endsWith('.sqlite'));
    const archive = new DatabaseSync(join(directory, 'archive', archiveName), { readOnly: true });
    assert.equal(archive.prepare('SELECT count(*) AS n FROM quotes').get().n, 3);
    archive.close();
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('planning and retention are external maintenance work, never an implicit realtime scan action', () => {
  const { directory, file, db } = fixture();
  try {
    const maintenance = new EvidenceStoreMaintenance({ database: db, databaseFile: file, directory: join(directory, 'archive'), limits: { maxQuoteRows: 2, maxOrderbookRows: 2 } });
    const plan = buildDiagnosticRolloverPlan(db, { maxQuoteRows: 2, maxOrderbookRows: 2 });
    assert.equal(plan.needsRollover, true);
    assert.equal(db.prepare('SELECT count(*) AS n FROM quotes').get().n, 5, 'planning is read-only');
    assert.equal(maintenance.status().retentionStatus, 'OPT_IN_REQUIRED');
    assert.equal(db.prepare('SELECT count(*) AS n FROM orderbooks').get().n, 5);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('only completed diagnostic archives expire; hot protected evidence remains untouched', () => {
  const { directory, file, db } = fixture();
  try {
    const archiveDirectory = join(directory, 'archive');
    const maintenance = new EvidenceStoreMaintenance({ database: db, databaseFile: file, directory: archiveDirectory, limits: { maxQuoteRows: 2, maxOrderbookRows: 2, batchSize: 2, archiveRetentionDays: 1 } });
    const completed = runToCompletion(maintenance);
    const manifestFile = join(archiveDirectory, `${completed.rolloverId}.json`);
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, completedAt: 1 }), 'utf8');
    const next = maintenance.runSlice({ now: 3 * 24 * 60 * 60_000 });
    assert.deepEqual(next.pruned, [completed.rolloverId]);
    assert.equal(existsSync(join(archiveDirectory, `${completed.rolloverId}.sqlite`)), false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM opportunities').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM app_preferences').get().n, 1);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});
