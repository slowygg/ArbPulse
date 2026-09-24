import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(file = resolve('data', 'arbpulse.sqlite')) {
  mkdirSync(dirname(file), { recursive: true });
  const database = new DatabaseSync(file);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS opportunities (
      id TEXT PRIMARY KEY,
      match_key TEXT NOT NULL UNIQUE,
      event_id TEXT NOT NULL,
      market_id TEXT NOT NULL,
      status TEXT NOT NULL,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      peak_edge REAL NOT NULL,
      average_edge REAL NOT NULL,
      update_count INTEGER NOT NULL,
      snapshot TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS quotes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      source_timestamp INTEGER NOT NULL,
      received_timestamp INTEGER NOT NULL,
      processed_timestamp INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orderbooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      market_id TEXT NOT NULL,
      source_timestamp INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS executions (
      id TEXT PRIMARY KEY,
      opportunity_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      planned_amount REAL NOT NULL,
      actual_amount REAL,
      filled_amount REAL NOT NULL DEFAULT 0,
      realized_pnl REAL,
      error TEXT,
      plan TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS diagnostics (
      diagnostic_key TEXT PRIMARY KEY,
      bookmaker TEXT NOT NULL,
      event_id TEXT NOT NULL,
      status TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      check_count INTEGER NOT NULL DEFAULT 1,
      snapshot TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_preferences (
      preference_key TEXT PRIMARY KEY,
      preference_value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS diagnostics_last_seen_idx ON diagnostics(last_seen DESC);
  `);
  ensureOpportunityLifecycleColumns(database);
  return database;
}

function ensureOpportunityLifecycleColumns(database) {
  const columns = new Set(database.prepare('PRAGMA table_info(opportunities)').all().map((column) => column.name));
  const additions = [
    ['lifecycle_status', "TEXT NOT NULL DEFAULT 'NEW'"],
    ['max_executable', 'REAL NOT NULL DEFAULT 0'],
    ['executable_lifetime', 'INTEGER NOT NULL DEFAULT 0'],
    ['reason_disappeared', 'TEXT'],
    ['ever_executable', 'INTEGER NOT NULL DEFAULT 0'],
    ['peak_potential_profit', 'REAL NOT NULL DEFAULT 0']
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) database.exec(`ALTER TABLE opportunities ADD COLUMN ${name} ${definition}`);
  }
}
