import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCompactDatabaseCopy, validateCompactDatabaseCopy } from '../storage/compact_database_copy.js';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'arbpulse-compact-copy-'));
  const sourceFile = join(directory, 'source.sqlite');
  const targetFile = join(directory, 'candidate.sqlite');
  const db = new DatabaseSync(sourceFile);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE opportunities (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
    CREATE TABLE executions (id TEXT PRIMARY KEY, opportunity_id TEXT NOT NULL, plan TEXT NOT NULL, FOREIGN KEY (opportunity_id) REFERENCES opportunities(id));
    CREATE TABLE diagnostics (diagnostic_key TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
    CREATE TABLE app_preferences (preference_key TEXT PRIMARY KEY, preference_value TEXT NOT NULL);
    CREATE TABLE quotes (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, source_timestamp INTEGER NOT NULL, received_timestamp INTEGER NOT NULL, processed_timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE orderbooks (id INTEGER PRIMARY KEY AUTOINCREMENT, market_id TEXT NOT NULL, source_timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE INDEX quotes_source_idx ON quotes(source, source_timestamp);
    CREATE TRIGGER diagnostics_insert AFTER INSERT ON diagnostics BEGIN UPDATE diagnostics SET snapshot = NEW.snapshot WHERE diagnostic_key = NEW.diagnostic_key; END;
  `);
  db.prepare('INSERT INTO opportunities (id, snapshot) VALUES (?, ?)').run('ARB-1', JSON.stringify({ marathonOrientation: 'MANUAL_EVENT_VERIFICATION' }));
  db.prepare('INSERT INTO executions (id, opportunity_id, plan) VALUES (?, ?, ?)').run('PAPER-1', 'ARB-1', JSON.stringify({ paperMode: true }));
  db.prepare('INSERT INTO diagnostics (diagnostic_key, snapshot) VALUES (?, ?)').run('D-1', JSON.stringify({ kind: 'diagnostic' }));
  db.prepare('INSERT INTO app_preferences (preference_key, preference_value) VALUES (?, ?)').run('marathon_orientation', JSON.stringify({ observationId: 'ORIENT-1' }));
  const quote = db.prepare('INSERT INTO quotes (source, source_timestamp, received_timestamp, processed_timestamp, payload) VALUES (?, ?, ?, ?, ?)');
  const orderbook = db.prepare('INSERT INTO orderbooks (market_id, source_timestamp, payload) VALUES (?, ?, ?)');
  for (let id = 1; id <= 6; id += 1) {
    quote.run('PARI', id, id + 10, id + 20, JSON.stringify({ quoteEventId: `Q-${id}`, retained: id >= 4 }));
    orderbook.run('PM-1', id, JSON.stringify({ polymarketBookEventId: `B-${id}`, retained: id >= 4 }));
  }
  db.close();
  return { directory, sourceFile, targetFile };
}

function compact(options) {
  return createCompactDatabaseCopy({ quotes: 3, orderbooks: 3, freeBytes: 10 * 1024 ** 3, ...options });
}

test('compact-copy preserves protected evidence, exact schema, IDs, sequences, and newest diagnostic rows', () => {
  const { directory, sourceFile, targetFile } = fixture();
  try {
    const before = statSync(sourceFile);
    const result = compact({ sourceFile, targetFile });
    const after = statSync(sourceFile);
    assert.deepEqual(result.sourceBefore.tables.quotes, { minId: 1, maxId: 6 });
    assert.equal(result.copied.quotes, 3);
    assert.equal(result.validation.integrity.ok, true);
    assert.equal(result.validation.foreignKeys.ok, true);
    assert.equal(result.validation.schema.ok, true);
    assert.equal(result.validation.protectedTables.ok, true);
    assert.equal(result.validation.rawRetention.ok, true);
    assert.equal(result.validation.rawSamples.ok, true);
    assert.equal(before.size, after.size, 'source file is never modified');
    const source = new DatabaseSync(sourceFile, { readOnly: true });
    const candidate = new DatabaseSync(targetFile, { readOnly: true });
    assert.deepEqual(candidate.prepare('SELECT id FROM quotes ORDER BY id').all().map((row) => row.id), [4, 5, 6]);
    assert.deepEqual(candidate.prepare('SELECT id FROM orderbooks ORDER BY id').all().map((row) => row.id), [4, 5, 6]);
    assert.equal(candidate.prepare('SELECT count(*) AS count FROM opportunities').get().count, 1);
    assert.equal(candidate.prepare('SELECT count(*) AS count FROM executions').get().count, 1);
    assert.equal(candidate.prepare("SELECT preference_value FROM app_preferences WHERE preference_key = 'marathon_orientation'").get().preference_value.includes('ORIENT-1'), true);
    assert.equal(candidate.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'quotes'").get().seq, source.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'quotes'").get().seq);
    assert.equal(candidate.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND name = 'quotes_source_idx'").get().found, 1);
    assert.equal(candidate.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'trigger' AND name = 'diagnostics_insert'").get().found, 1);
    candidate.close(); source.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('compact-copy refuses an existing target without touching its contents', () => {
  const { directory, sourceFile, targetFile } = fixture();
  try {
    writeFileSync(targetFile, 'do not overwrite');
    assert.throws(() => compact({ sourceFile, targetFile }), /Refusing to overwrite existing target/);
    assert.equal(readFileSync(targetFile, 'utf8'), 'do not overwrite');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('interrupted compact-copy removes only its partial output and leaves source intact', () => {
  const { directory, sourceFile, targetFile } = fixture();
  try {
    const before = statSync(sourceFile);
    assert.throws(() => compact({ sourceFile, targetFile, onProgress: () => { throw new Error('intentional interruption'); } }), /intentional interruption/);
    const after = statSync(sourceFile);
    assert.equal(existsSync(targetFile), false);
    assert.equal(before.size, after.size);
    const source = new DatabaseSync(sourceFile, { readOnly: true });
    assert.equal(source.prepare('SELECT count(*) AS count FROM quotes').get().count, 6);
    assert.equal(source.prepare('SELECT count(*) AS count FROM opportunities').get().count, 1);
    source.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('validator detects a candidate whose retained raw rows are not the newest source rows', () => {
  const { directory, sourceFile, targetFile } = fixture();
  try {
    compact({ sourceFile, targetFile });
    const candidate = new DatabaseSync(targetFile);
    candidate.prepare('DELETE FROM quotes WHERE id = ?').run(6);
    candidate.close();
    const validation = validateCompactDatabaseCopy({ sourceFile, candidateFile: targetFile, limits: { quotes: 3, orderbooks: 3 } });
    assert.equal(validation.rawRetention.ok, false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
