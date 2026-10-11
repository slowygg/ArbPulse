import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const TERMINAL = new Set(['FILLED', 'REJECTED']);
const clone = (value) => value == null ? value : structuredClone(value);

function keyOf(canaryId, ticketId) {
  return `${String(canaryId ?? '')}|${String(ticketId ?? '')}`;
}

/**
 * Small append-only safety ledger for real PM canary submission intents.
 * Every row is synchronously flushed before control returns, so INTENT_CREATED
 * is durable before an external order call can begin.
 */
export class CanaryIntentStore {
  constructor({ file = resolve('data/evidence/real-pm-canary-intents.jsonl'), now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.byIntent = new Map();
    this.byCanaryTicket = new Map();
    this.load();
  }

  load() {
    if (!existsSync(this.file)) return;
    const text = readFileSync(this.file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (!row?.intentId || !row?.canaryId || !row?.ticketId) continue;
        this.byIntent.set(String(row.intentId), row);
        this.byCanaryTicket.set(keyOf(row.canaryId, row.ticketId), String(row.intentId));
      } catch {
        // A torn final line is treated as unresolved evidence, never as proof
        // that retrying an external submit is safe.
        this.loadError = 'MALFORMED_INTENT_LEDGER';
      }
    }
  }

  append(row) {
    mkdirSync(dirname(this.file), { recursive: true });
    const descriptor = openSync(this.file, 'a');
    try {
      writeSync(descriptor, `${JSON.stringify(row)}\n`, null, 'utf8');
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    this.byIntent.set(String(row.intentId), row);
    this.byCanaryTicket.set(keyOf(row.canaryId, row.ticketId), String(row.intentId));
    return clone(row);
  }

  create(intent) {
    if (!intent?.intentId || !intent?.canaryId || !intent?.ticketId) throw new Error('INVALID_CANARY_INTENT');
    const existing = this.find(intent.canaryId, intent.ticketId);
    if (existing) return { created: false, intent: existing };
    const row = { ...clone(intent), status: intent.status ?? 'INTENT_CREATED', recordedAt: this.now(), sequence: 1 };
    return { created: true, intent: this.append(row) };
  }

  update(intentId, patch = {}) {
    const previous = this.byIntent.get(String(intentId));
    if (!previous) throw new Error('CANARY_INTENT_NOT_FOUND');
    const row = {
      ...clone(previous),
      ...clone(patch),
      intentId: previous.intentId,
      canaryId: previous.canaryId,
      ticketId: previous.ticketId,
      recordedAt: this.now(),
      sequence: Number(previous.sequence ?? 0) + 1
    };
    return this.append(row);
  }

  get(intentId) { return clone(this.byIntent.get(String(intentId)) ?? null); }

  find(canaryId, ticketId) {
    const intentId = this.byCanaryTicket.get(keyOf(canaryId, ticketId));
    return intentId ? this.get(intentId) : null;
  }

  unresolved() {
    return [...this.byIntent.values()]
      .filter((row) => !TERMINAL.has(String(row.status ?? '').toUpperCase()))
      .map((row) => clone(row));
  }

  status() {
    return {
      available: !this.loadError,
      blocker: this.loadError ?? null,
      records: this.byIntent.size,
      unresolved: this.unresolved().length
    };
  }
}
