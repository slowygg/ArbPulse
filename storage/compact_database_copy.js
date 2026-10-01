import { existsSync, mkdirSync, renameSync, rmSync, statSync, statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_COMPACT_COPY_LIMITS = Object.freeze({
  quotes: 250_000,
  orderbooks: 250_000,
  batchSize: 500,
  minimumFreeAfterBytes: 4 * 1024 ** 3
});

const RAW_TABLES = new Set(['quotes', 'orderbooks']);
const schemaOrder = Object.freeze({ table: 0, index: 1, trigger: 2 });

const quoteIdentifier = (value) => `"${String(value).replaceAll('"', '""')}"`;
const asPositiveInteger = (value, fallback) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
};
const fileMetadata = (file) => existsSync(file) ? { bytes: statSync(file).size, modifiedAtMs: statSync(file).mtimeMs } : null;

function userSchema(database) {
  return database.prepare(`SELECT type, name, tbl_name AS tableName, sql
    FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, name`).all();
}

function tableNames(database) {
  return userSchema(database).filter((entry) => entry.type === 'table').map((entry) => entry.name);
}

function tableColumns(database, table) {
  return database.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all().map((column) => column.name);
}

function tableCount(database, table) {
  return Number(database.prepare(`SELECT count(*) AS count FROM ${quoteIdentifier(table)}`).get()?.count ?? 0);
}

function rawSelection(database, table, limit) {
  const newest = database.prepare(`SELECT id FROM ${quoteIdentifier(table)} ORDER BY id DESC LIMIT 1`).get();
  if (!newest) return { total: 0, retained: 0, boundaryId: null, newestId: null };
  // For the normal large-table case, the boundary lookup walks only the
  // retained tail of the primary-key index. Avoid COUNT(*) over multi-GB
  // history before beginning a compact copy.
  const boundary = database.prepare(`SELECT id FROM ${quoteIdentifier(table)} ORDER BY id DESC LIMIT 1 OFFSET ?`).get(limit - 1);
  if (boundary) return { total: null, retained: limit, boundaryId: Number(boundary.id), newestId: Number(newest.id) };
  const total = tableCount(database, table);
  const retained = total;
  if (!retained) return { total, retained: 0, boundaryId: null, newestId: null };
  const first = database.prepare(`SELECT id FROM ${quoteIdentifier(table)} ORDER BY id ASC LIMIT 1`).get();
  return { total, retained, boundaryId: Number(first.id), newestId: Number(newest.id) };
}

function sourceSnapshot(database, sourceFile) {
  const tables = Object.fromEntries(tableNames(database).map((table) => [table, RAW_TABLES.has(table)
    ? (() => { const row = database.prepare(`SELECT min(id) AS minId, max(id) AS maxId FROM ${quoteIdentifier(table)}`).get(); return { minId: row.minId ?? null, maxId: row.maxId ?? null }; })()
    : tableCount(database, table)]));
  return {
    file: fileMetadata(sourceFile),
    wal: fileMetadata(`${sourceFile}-wal`),
    shm: fileMetadata(`${sourceFile}-shm`),
    dataVersion: Number(database.prepare('PRAGMA data_version').get()?.data_version ?? 0),
    tables
  };
}

function insertStatement(database, table, columns) {
  return database.prepare(`INSERT INTO ${quoteIdentifier(table)} (${columns.map(quoteIdentifier).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
}

function copyRows({ source, target, table, where = '', parameters = [], batchSize, onProgress }) {
  const columns = tableColumns(source, table);
  const insert = insertStatement(target, table, columns);
  let copied = 0;
  let batch = [];
  const flush = () => {
    if (!batch.length) return;
    target.exec('BEGIN');
    try {
      for (const row of batch) insert.run(...columns.map((column) => row[column]));
      target.exec('COMMIT');
    } catch (error) {
      try { target.exec('ROLLBACK'); } catch {}
      throw error;
    }
    copied += batch.length;
    onProgress?.({ table, copied });
    batch = [];
  };
  const statement = source.prepare(`SELECT * FROM ${quoteIdentifier(table)} ${where} ORDER BY id ASC`);
  for (const row of statement.iterate(...parameters)) {
    batch.push(row);
    if (batch.length >= batchSize) flush();
  }
  flush();
  return copied;
}

function copyFullTable({ source, target, table, batchSize, onProgress }) {
  const columns = tableColumns(source, table);
  const insert = insertStatement(target, table, columns);
  let copied = 0;
  let batch = [];
  const flush = () => {
    if (!batch.length) return;
    target.exec('BEGIN');
    try {
      for (const row of batch) insert.run(...columns.map((column) => row[column]));
      target.exec('COMMIT');
    } catch (error) {
      try { target.exec('ROLLBACK'); } catch {}
      throw error;
    }
    copied += batch.length;
    onProgress?.({ table, copied });
    batch = [];
  };
  for (const row of source.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).iterate()) {
    batch.push(row);
    if (batch.length >= batchSize) flush();
  }
  flush();
  return copied;
}

function copySequences(source, target) {
  const hasSequence = source.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get()?.found === 1;
  if (!hasSequence) return;
  const rows = source.prepare('SELECT name, seq FROM sqlite_sequence').all();
  const insert = target.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)');
  for (const row of rows) insert.run(row.name, row.seq);
}

function sampleIds(database, table, maximum = 100) {
  const count = tableCount(database, table);
  if (!count) return [];
  const step = Math.max(1, Math.floor(count / maximum));
  const rows = database.prepare(`SELECT id FROM ${quoteIdentifier(table)} ORDER BY id ASC`).all();
  const ids = [];
  for (let index = 0; index < rows.length && ids.length < maximum; index += step) ids.push(rows[index].id);
  if (ids.at(-1) !== rows.at(-1).id && ids.length < maximum) ids.push(rows.at(-1).id);
  return ids;
}

function equalRows(left, right) {
  if (!left || !right) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

function volumeEstimate(database, table, retainedRows) {
  if (!retainedRows) return { averagePayloadBytes: 0, estimatedBytes: 0 };
  const sample = database.prepare(`SELECT avg(length(payload)) AS payloadBytes FROM (
    SELECT payload FROM ${quoteIdentifier(table)} ORDER BY id DESC LIMIT 1000
  )`).get();
  const averagePayloadBytes = Number(sample?.payloadBytes ?? 0);
  // Payload alone understates SQLite record headers, page fragmentation, and indexes.
  return { averagePayloadBytes, estimatedBytes: Math.ceil(retainedRows * (averagePayloadBytes + 160) * 1.35) };
}

export function estimateCompactCopy(database, { quotes = DEFAULT_COMPACT_COPY_LIMITS.quotes, orderbooks = DEFAULT_COMPACT_COPY_LIMITS.orderbooks } = {}) {
  const selections = {
    quotes: rawSelection(database, 'quotes', asPositiveInteger(quotes, DEFAULT_COMPACT_COPY_LIMITS.quotes)),
    orderbooks: rawSelection(database, 'orderbooks', asPositiveInteger(orderbooks, DEFAULT_COMPACT_COPY_LIMITS.orderbooks))
  };
  const quoteEstimate = volumeEstimate(database, 'quotes', selections.quotes.retained);
  const orderbookEstimate = volumeEstimate(database, 'orderbooks', selections.orderbooks.retained);
  const nonRawPayloadBytes = tableNames(database).filter((table) => !RAW_TABLES.has(table)).reduce((total, table) => {
    const payloadColumns = tableColumns(database, table).filter((column) => /snapshot|plan|payload|value/i.test(column));
    if (!payloadColumns.length) return total + tableCount(database, table) * 256;
    const expressions = payloadColumns.map((column) => `coalesce(sum(length(${quoteIdentifier(column)})), 0)`).join(' + ');
    return total + Number(database.prepare(`SELECT ${expressions} AS bytes FROM ${quoteIdentifier(table)}`).get()?.bytes ?? 0);
  }, 0);
  const nonRawEstimatedBytes = Math.ceil(nonRawPayloadBytes * 1.5 + 64 * 1024 ** 2);
  const estimatedBytes = quoteEstimate.estimatedBytes + orderbookEstimate.estimatedBytes + nonRawEstimatedBytes + 128 * 1024 ** 2;
  return {
    selections,
    samples: { quotes: quoteEstimate, orderbooks: orderbookEstimate },
    nonRawEstimatedBytes,
    estimatedBytes,
    safetyMarginBytes: DEFAULT_COMPACT_COPY_LIMITS.minimumFreeAfterBytes
  };
}

export function availableBytesAt(file) {
  const stats = statfsSync(dirname(resolve(file)));
  return Number(stats.bavail) * Number(stats.bsize);
}

/**
 * Creates a new database from a SQLite-consistent, read-only source snapshot.
 * The source is never opened writable; the output is atomically renamed only
 * after the compact database has passed integrity and referential checks.
 */
export function createCompactDatabaseCopy({ sourceFile, targetFile, quotes = DEFAULT_COMPACT_COPY_LIMITS.quotes, orderbooks = DEFAULT_COMPACT_COPY_LIMITS.orderbooks, batchSize = DEFAULT_COMPACT_COPY_LIMITS.batchSize, freeBytes = null, onProgress } = {}) {
  const sourcePath = resolve(sourceFile ?? 'data/arbpulse.sqlite');
  const targetPath = resolve(targetFile ?? 'data/arbpulse.compact-candidate.sqlite');
  if (!existsSync(sourcePath)) throw new Error(`Source database not found: ${sourcePath}`);
  if (sourcePath === targetPath) throw new Error('Source and target database paths must differ.');
  if (existsSync(targetPath)) throw new Error(`Refusing to overwrite existing target: ${targetPath}`);
  const temporaryPath = `${targetPath}.partial-${process.pid}-${Date.now()}`;
  if (existsSync(temporaryPath)) throw new Error(`Temporary target already exists: ${temporaryPath}`);

  const source = new DatabaseSync(sourcePath, { readOnly: true });
  let target = null;
  try {
    source.exec('PRAGMA query_only = ON');
    const limits = {
      quotes: asPositiveInteger(quotes, DEFAULT_COMPACT_COPY_LIMITS.quotes),
      orderbooks: asPositiveInteger(orderbooks, DEFAULT_COMPACT_COPY_LIMITS.orderbooks),
      batchSize: asPositiveInteger(batchSize, DEFAULT_COMPACT_COPY_LIMITS.batchSize)
    };
    const estimate = estimateCompactCopy(source, limits);
    const available = freeBytes ?? availableBytesAt(targetPath);
    if (available - estimate.estimatedBytes < DEFAULT_COMPACT_COPY_LIMITS.minimumFreeAfterBytes) {
      throw new Error(`Insufficient free space: available=${available}, estimated=${estimate.estimatedBytes}, requiredFreeAfter=${DEFAULT_COMPACT_COPY_LIMITS.minimumFreeAfterBytes}`);
    }
    const before = sourceSnapshot(source, sourcePath);
    const schema = userSchema(source);
    mkdirSync(dirname(targetPath), { recursive: true });
    target = new DatabaseSync(temporaryPath);
    target.exec('PRAGMA foreign_keys = OFF; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
    for (const entry of schema.filter((entry) => entry.type === 'table')) target.exec(`${entry.sql};`);

    const copied = {};
    for (const table of tableNames(source)) {
      if (RAW_TABLES.has(table)) continue;
      copied[table] = copyFullTable({ source, target, table, batchSize: limits.batchSize, onProgress });
    }
    for (const table of ['quotes', 'orderbooks']) {
      const selection = estimate.selections[table];
      copied[table] = selection.retained
        ? copyRows({ source, target, table, where: 'WHERE id >= ?', parameters: [selection.boundaryId], batchSize: limits.batchSize, onProgress })
        : 0;
    }
    copySequences(source, target);
    for (const entry of schema.filter((entry) => entry.type === 'index')) target.exec(`${entry.sql};`);
    for (const entry of schema.filter((entry) => entry.type === 'trigger')) target.exec(`${entry.sql};`);
    target.exec('PRAGMA foreign_keys = ON;');
    target.close(); target = null;

    const validation = validateCompactDatabaseCopy({ sourceFile: sourcePath, candidateFile: temporaryPath, limits });
    if (!validation.integrity.ok || !validation.foreignKeys.ok || !validation.schema.ok || !validation.protectedTables.ok || !validation.rawRetention.ok || !validation.rawSamples.ok) {
      throw new Error(`Candidate validation failed: ${JSON.stringify(validation)}`);
    }
    const after = sourceSnapshot(source, sourcePath);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Source changed while compact candidate was being created.');
    renameSync(temporaryPath, targetPath);
    return { sourcePath, targetPath, limits, estimate, availableBytes: available, copied, sourceBefore: before, sourceAfter: after, validation };
  } catch (error) {
    if (target) target.close();
    if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true });
    throw error;
  } finally {
    source.close();
  }
}

export function validateCompactDatabaseCopy({ sourceFile, candidateFile, limits = {} } = {}) {
  const source = new DatabaseSync(resolve(sourceFile), { readOnly: true });
  const candidate = new DatabaseSync(resolve(candidateFile), { readOnly: true });
  try {
    const safeLimits = {
      quotes: asPositiveInteger(limits.quotes, DEFAULT_COMPACT_COPY_LIMITS.quotes),
      orderbooks: asPositiveInteger(limits.orderbooks, DEFAULT_COMPACT_COPY_LIMITS.orderbooks)
    };
    const sourceSchema = userSchema(source);
    const candidateSchema = userSchema(candidate);
    const schema = { ok: JSON.stringify(sourceSchema) === JSON.stringify(candidateSchema), sourceEntries: sourceSchema.length, candidateEntries: candidateSchema.length };
    const protectedTables = tableNames(source).filter((table) => !RAW_TABLES.has(table)).map((table) => ({ table, source: tableCount(source, table), candidate: tableCount(candidate, table) }));
    const protectedResult = { ok: protectedTables.every((entry) => entry.source === entry.candidate), tables: protectedTables };
    const rawRetention = {};
    const rawSamples = {};
    for (const table of ['quotes', 'orderbooks']) {
      const selection = rawSelection(source, table, safeLimits[table]);
      const candidateCount = tableCount(candidate, table);
      const candidateRange = candidate.prepare(`SELECT min(id) AS minId, max(id) AS maxId FROM ${quoteIdentifier(table)}`).get();
      rawRetention[table] = {
        expectedCount: selection.retained, candidateCount, expectedMinId: selection.boundaryId, expectedMaxId: selection.newestId,
        candidateMinId: candidateRange.minId === null ? null : Number(candidateRange.minId), candidateMaxId: candidateRange.maxId === null ? null : Number(candidateRange.maxId)
      };
      rawRetention[table].ok = rawRetention[table].expectedCount === candidateCount
        && rawRetention[table].expectedMinId === rawRetention[table].candidateMinId
        && rawRetention[table].expectedMaxId === rawRetention[table].candidateMaxId;
      const ids = sampleIds(candidate, table);
      rawSamples[table] = { checked: ids.length, ok: ids.every((id) => equalRows(
        source.prepare(`SELECT * FROM ${quoteIdentifier(table)} WHERE id = ?`).get(id),
        candidate.prepare(`SELECT * FROM ${quoteIdentifier(table)} WHERE id = ?`).get(id)
      )) };
    }
    const integrityRows = candidate.prepare('PRAGMA integrity_check').all();
    const integrity = { ok: integrityRows.length === 1 && String(Object.values(integrityRows[0])[0]).toLowerCase() === 'ok', rows: integrityRows };
    const foreignRows = candidate.prepare('PRAGMA foreign_key_check').all();
    const foreignKeys = { ok: foreignRows.length === 0, rows: foreignRows };
    const executionReferences = tableNames(candidate).includes('executions') && tableNames(candidate).includes('opportunities')
      ? candidate.prepare('SELECT count(*) AS count FROM executions e LEFT JOIN opportunities o ON o.id = e.opportunity_id WHERE o.id IS NULL').get().count
      : 0;
    return {
      schema, integrity, foreignKeys, protectedTables: protectedResult,
      rawRetention: { ok: Object.values(rawRetention).every((entry) => entry.ok), tables: rawRetention },
      rawSamples: { ok: Object.values(rawSamples).every((entry) => entry.ok), tables: rawSamples },
      executionReferences: { unresolved: Number(executionReferences), ok: Number(executionReferences) === 0 }
    };
  } finally {
    candidate.close(); source.close();
  }
}
