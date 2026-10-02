import { appendFile, mkdir } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildEvent } from './schema.js';

const EPHEMERAL_EVENT_TYPES = new Set(['RUNTIME_HEALTH', 'EVENT_MATCH_UPDATED', 'MARKET_MATCH_UPDATED', 'CANDIDATE_UPDATED', 'RAW_ARB_UPDATED']);

export class EvidenceJournalWriter {
  constructor({ file, maxQueue = 1000, maxEphemeralBytes = 256 * 1024 * 1024, diskGuard = null } = {}) {
    this.file = file; this.maxQueue = maxQueue; this.maxEphemeralBytes = Math.max(0, Number(maxEphemeralBytes) || 0); this.diskGuard = diskGuard;
    this.queue = []; this.writing = false; this.inFlightCount = 0; this.seq = 0; this.rowsWritten = 0; this.bytesWritten = existsSync(file) ? statSync(file).size : 0;
    this.droppedEvents = 0; this.suppressedEvents = 0; this.suppressionReasons = {}; this.lastWriteAt = null; this.lastError = null;
  }

  append(input) {
    if (this.queue.length >= this.maxQueue) {
      // Critical transition evidence takes the slot of queued telemetry under
      // saturation. Never grow the queue to preserve it.
      const disposable = !EPHEMERAL_EVENT_TYPES.has(input.eventType)
        ? this.queue.findIndex((event, index) => index >= this.inFlightCount && EPHEMERAL_EVENT_TYPES.has(event.eventType)) : -1;
      if (disposable >= 0) { this.queue.splice(disposable, 1); this.suppressedEvents++; this.suppressionReasons.CRITICAL_PRIORITY = (this.suppressionReasons.CRITICAL_PRIORITY ?? 0) + 1; }
      else { this.droppedEvents++; return false; }
    }
    const event = buildEvent({ ...input, seq: input.seq ?? (++this.seq) });
    this.seq = Math.max(this.seq, event.seq);
    const ephemeral = EPHEMERAL_EVENT_TYPES.has(event.eventType);
    const diskPressure = this.diskGuard?.isUnderPressure?.() === true;
    const overFileCap = this.maxEphemeralBytes > 0 && this.bytesWritten >= this.maxEphemeralBytes;
    if (ephemeral && (diskPressure || overFileCap)) {
      const reason = diskPressure ? 'STORAGE_PRESSURE' : 'EPHEMERAL_FILE_CAP';
      this.suppressedEvents++; this.suppressionReasons[reason] = (this.suppressionReasons[reason] ?? 0) + 1; return false;
    }
    this.queue.push(event); void this.flush(); return event;
  }

  async flush() {
    if (this.writing || !this.queue.length) return;
    this.writing = true;
    try {
      await mkdir(dirname(this.file), { recursive: true });
      while (this.queue.length) {
        // One bounded append avoids opening the Windows file once per event.
        // Keep the prefix in the queue until success, including on write failure.
        const batch = this.queue.slice(0, 128);
        this.inFlightCount = batch.length;
        const lines = batch.map((event) => JSON.stringify(event) + '\n').join('');
        await appendFile(this.file, lines);
        this.queue.splice(0, batch.length);
        this.inFlightCount = 0;
        this.rowsWritten += batch.length;
        this.bytesWritten += Buffer.byteLength(lines);
        this.lastWriteAt = batch.at(-1).recordedAt;
      }
      this.lastError = null;
    } catch (error) { this.lastError = String(error.message ?? error); }
    finally { this.inFlightCount = 0; this.writing = false; }
  }

  async close({ timeoutMs = 10_000 } = {}) {
    let timer;
    try {
      await Promise.race([
        (async () => { await this.flush(); while (this.writing) await new Promise((resolve) => setTimeout(resolve, 5));
          if (this.queue.length) throw new Error(`Evidence drain failed: ${this.lastError ?? 'unwritten queue'}`); })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Evidence drain timeout; unwritten queue retained.')), timeoutMs); })
      ]);
    } finally { clearTimeout(timer); }
  }
  metrics() { return { queueDepth: this.queue.length, rowsWritten: this.rowsWritten, bytesWritten: this.bytesWritten, droppedEvents: this.droppedEvents, suppressedEvents: this.suppressedEvents, suppressionReasons: { ...this.suppressionReasons }, storagePressure: this.diskGuard?.refresh?.() ?? null, lastWriteAt: this.lastWriteAt, lastError: this.lastError }; }
}
