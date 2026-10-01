import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_DIAGNOSTIC_LIMITS = Object.freeze({
  maxQuoteRows: 250_000,
  maxOrderbookRows: 250_000,
  batchSize: 500,
  archiveRetentionDays: 30
});

const diagnosticTables = Object.freeze([
  { name: 'quotes', timestamp: 'processed_timestamp' },
  { name: 'orderbooks', timestamp: 'source_timestamp' }
]);

const number = (value, fallback) => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback;
const fileSize = (file) => existsSync(file) ? statSync(file).size : 0;
const statePath = (directory) => join(directory, 'maintenance-state.json');
const archivePath = (directory, rolloverId) => join(directory, `${rolloverId}.sqlite`);
const archiveManifestPath = (directory, rolloverId) => join(directory, `${rolloverId}.json`);

function atomicJson(file, value) {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8');
  renameSync(temporary, file);
}

function readJson(file) {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function tableMaxId(database, table) {
  return Number(database.prepare(`SELECT max(id) AS id FROM ${table}`).get()?.id ?? 0);
}

function tableMinId(database, table) {
  return Number(database.prepare(`SELECT min(id) AS id FROM ${table}`).get()?.id ?? 0);
}

function normalizedLimits(limits = {}) {
  return {
    maxQuoteRows: Math.max(1, Math.floor(number(limits.maxQuoteRows, DEFAULT_DIAGNOSTIC_LIMITS.maxQuoteRows))),
    maxOrderbookRows: Math.max(1, Math.floor(number(limits.maxOrderbookRows, DEFAULT_DIAGNOSTIC_LIMITS.maxOrderbookRows))),
    batchSize: Math.max(1, Math.min(10_000, Math.floor(number(limits.batchSize, DEFAULT_DIAGNOSTIC_LIMITS.batchSize)))),
    archiveRetentionDays: Math.max(1, Math.floor(number(limits.archiveRetentionDays, DEFAULT_DIAGNOSTIC_LIMITS.archiveRetentionDays)))
  };
}

export function buildDiagnosticRolloverPlan(database, limits = {}) {
  const safe = normalizedLimits(limits);
  const tables = diagnosticTables.map(({ name, timestamp }) => {
    const maxId = tableMaxId(database, name);
    const minId = tableMinId(database, name);
    const keepRows = name === 'quotes' ? safe.maxQuoteRows : safe.maxOrderbookRows;
    const cutoffId = Math.max(0, maxId - keepRows);
    const eligible = maxId && minId <= cutoffId ? cutoffId - minId + 1 : 0;
    return { table: name, timestamp, minId, maxId, keepRows, cutoffId, eligible };
  });
  return { limits: safe, tables, needsRollover: tables.some((table) => table.eligible > 0) };
}

function createArchive(file, manifest) {
  const archive = new DatabaseSync(file);
  archive.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS archive_manifest (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quotes (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_timestamp INTEGER NOT NULL,
      received_timestamp INTEGER NOT NULL, processed_timestamp INTEGER NOT NULL, payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orderbooks (
      id INTEGER PRIMARY KEY, market_id TEXT NOT NULL, source_timestamp INTEGER NOT NULL, payload TEXT NOT NULL
    );
  `);
  archive.prepare('INSERT OR REPLACE INTO archive_manifest (key, value) VALUES (?, ?)').run('manifest', JSON.stringify(manifest));
  archive.close();
}

function copyBatch(source, archive, table, cutoffId, nextId, batchSize) {
  const rows = source.prepare(`SELECT * FROM ${table} WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`).all(nextId, cutoffId, batchSize);
  if (!rows.length) return { copied: 0, nextId: cutoffId, complete: true };
  if (table === 'quotes') {
    const insert = archive.prepare('INSERT OR IGNORE INTO quotes (id, source, source_timestamp, received_timestamp, processed_timestamp, payload) VALUES (?, ?, ?, ?, ?, ?)');
    for (const row of rows) insert.run(row.id, row.source, row.source_timestamp, row.received_timestamp, row.processed_timestamp, row.payload);
  } else {
    const insert = archive.prepare('INSERT OR IGNORE INTO orderbooks (id, market_id, source_timestamp, payload) VALUES (?, ?, ?, ?)');
    for (const row of rows) insert.run(row.id, row.market_id, row.source_timestamp, row.payload);
  }
  return { copied: rows.length, nextId: rows.at(-1).id, complete: rows.length < batchSize || rows.at(-1).id >= cutoffId };
}

function deleteBatch(source, table, cutoffId, batchSize) {
  const rows = source.prepare(`SELECT id FROM ${table} WHERE id <= ? ORDER BY id LIMIT ?`).all(cutoffId, batchSize);
  if (!rows.length) return { deleted: 0, complete: true };
  const ids = rows.map((row) => row.id);
  source.prepare(`DELETE FROM ${table} WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  return { deleted: ids.length, complete: false };
}

/**
 * Bounded archival for raw diagnostic rows only. It never touches opportunities,
 * executions, preferences, manual calibration, or Evidence V2 JSONL files.
 * Copy is resumable and source deletion begins only after the archive is complete.
 */
export class EvidenceStoreMaintenance {
  constructor({ database, databaseFile = resolve('data/arbpulse.sqlite'), directory = resolve('data/evidence-archive'), limits = {} } = {}) {
    if (!database) throw new Error('A SQLite database is required.');
    this.database = database;
    this.databaseFile = databaseFile;
    this.directory = directory;
    this.limits = normalizedLimits(limits);
  }

  plan() { return buildDiagnosticRolloverPlan(this.database, this.limits); }

  status() {
    const archives = (existsSync(this.directory) ? readdirSync(this.directory, { withFileTypes: true }) : [])
      .filter((entry) => entry.isFile() && entry.name.endsWith('.sqlite'))
      .map((entry) => join(this.directory, entry.name));
    const manifests = (existsSync(this.directory) ? readdirSync(this.directory, { withFileTypes: true }) : [])
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => readJson(join(this.directory, entry.name)))
      .filter(Boolean)
      .sort((left, right) => Number(right.completedAt ?? right.createdAt ?? 0) - Number(left.completedAt ?? left.createdAt ?? 0));
    const pageSize = Number(this.database.prepare('PRAGMA page_size').get()?.page_size ?? 0);
    const pageCount = Number(this.database.prepare('PRAGMA page_count').get()?.page_count ?? 0);
    const freelist = Number(this.database.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
    return {
      databaseBytes: fileSize(this.databaseFile), walBytes: fileSize(`${this.databaseFile}-wal`), shmBytes: fileSize(`${this.databaseFile}-shm`),
      logicalDatabaseBytes: pageSize * pageCount, reclaimableBytes: pageSize * freelist,
      archiveCount: archives.length, archiveBytes: archives.reduce((total, file) => total + fileSize(file), 0),
      retentionStatus: 'OPT_IN_REQUIRED', activeRollover: readJson(statePath(this.directory)), lastRollover: manifests[0] ?? null,
      oldestHotRecord: Object.fromEntries(diagnosticTables.map(({ name, timestamp }) => [name, this.database.prepare(`SELECT ${timestamp} AS timestamp FROM ${name} ORDER BY id ASC LIMIT 1`).get()?.timestamp ?? null])),
      nextRollover: this.plan()
    };
  }

  pruneExpiredArchives({ now = Date.now() } = {}) {
    if (!existsSync(this.directory)) return { pruned: [] };
    const cutoff = now - this.limits.archiveRetentionDays * 24 * 60 * 60_000;
    const pruned = [];
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const manifestFile = join(this.directory, entry.name);
      const manifest = readJson(manifestFile);
      if (manifest?.status !== 'COMPLETE' || Number(manifest.completedAt ?? 0) >= cutoff) continue;
      const file = archivePath(this.directory, manifest.rolloverId);
      // Only completed diagnostic-only archives are eligible. An interrupted
      // archive is never pruned and remains resumable.
      for (const target of [file, `${file}-wal`, `${file}-shm`, manifestFile]) if (existsSync(target)) unlinkSync(target);
      pruned.push(manifest.rolloverId);
    }
    return { pruned };
  }

  runSlice({ now = Date.now() } = {}) {
    mkdirSync(this.directory, { recursive: true });
    const path = statePath(this.directory);
    let state = readJson(path);
    if (!state) {
      const plan = this.plan();
      if (!plan.needsRollover) return { status: 'NOT_DUE', plan, ...this.pruneExpiredArchives({ now }) };
      const rolloverId = `diagnostic-${new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
      state = { schemaVersion: 1, rolloverId, createdAt: now, status: 'COPYING', limits: plan.limits, tables: Object.fromEntries(plan.tables.filter((table) => table.eligible > 0).map((table) => [table.table, { cutoffId: table.cutoffId, nextId: 0, copied: 0, deleted: 0, completeCopy: false, completeDelete: false }])) };
      const manifest = { schemaVersion: 1, rolloverId, status: 'COPYING', createdAt: now, sourceDatabase: this.databaseFile, tables: state.tables };
      createArchive(archivePath(this.directory, rolloverId), manifest);
      atomicJson(archiveManifestPath(this.directory, rolloverId), manifest);
      atomicJson(path, state);
    }
    const archive = new DatabaseSync(archivePath(this.directory, state.rolloverId));
    try {
      for (const [table, progress] of Object.entries(state.tables)) {
        if (!progress.completeCopy) {
          const result = copyBatch(this.database, archive, table, progress.cutoffId, progress.nextId, state.limits.batchSize);
          progress.nextId = result.nextId; progress.copied += result.copied; progress.completeCopy = result.complete;
          atomicJson(path, state);
          return { status: 'COPYING', table, ...result, rolloverId: state.rolloverId };
        }
      }
      state.status = 'DELETING';
      for (const [table, progress] of Object.entries(state.tables)) {
        if (!progress.completeDelete) {
          const result = deleteBatch(this.database, table, progress.cutoffId, state.limits.batchSize);
          progress.deleted += result.deleted; progress.completeDelete = result.complete;
          atomicJson(path, state);
          return { status: 'DELETING', table, ...result, rolloverId: state.rolloverId };
        }
      }
      state.status = 'COMPLETE'; state.completedAt = now;
      const manifest = { ...state, archive: archivePath(this.directory, state.rolloverId) };
      atomicJson(archiveManifestPath(this.directory, state.rolloverId), manifest);
      unlinkSync(path);
      const prune = this.pruneExpiredArchives({ now });
      return { status: 'COMPLETE', rolloverId: state.rolloverId, manifest, ...prune };
    } finally { archive.close(); }
  }
}
