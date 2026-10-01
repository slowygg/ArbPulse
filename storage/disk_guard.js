import { existsSync, statSync, statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const numeric = (value) => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0;

export function fileBytes(file) {
  try { return existsSync(file) ? statSync(file).size : 0; } catch { return 0; }
}

/** Read-only disk pressure signal; it never deletes or mutates files. */
export class StoragePressureGuard {
  constructor({ path = resolve('data', 'arbpulse.sqlite'), thresholdBytes = 3 * 1024 ** 3, checkIntervalMs = 5_000, now = () => Date.now(), statfs = statfsSync } = {}) {
    this.path = path;
    this.root = dirname(path);
    this.thresholdBytes = Math.max(0, Number(thresholdBytes) || 0);
    this.checkIntervalMs = Math.max(250, Number(checkIntervalMs) || 5_000);
    this.now = now;
    this.statfs = statfs;
    this.lastCheckAt = 0;
    this.lastStatus = null;
  }

  refresh(force = false) {
    const checkedAt = this.now();
    if (!force && this.lastStatus && checkedAt - this.lastCheckAt < this.checkIntervalMs) return this.lastStatus;
    try {
      const fs = this.statfs(this.root);
      const freeBytes = numeric(fs?.bavail) * numeric(fs?.bsize);
      this.lastCheckAt = checkedAt;
      this.lastStatus = { storagePressure: this.thresholdBytes > 0 && freeBytes < this.thresholdBytes, freeBytes, thresholdBytes: this.thresholdBytes, checkedAt, status: 'AVAILABLE', reason: freeBytes < this.thresholdBytes ? 'FREE_SPACE_BELOW_THRESHOLD' : null };
    } catch (error) {
      this.lastCheckAt = checkedAt;
      this.lastStatus = { storagePressure: false, freeBytes: null, thresholdBytes: this.thresholdBytes, checkedAt, status: 'UNAVAILABLE', reason: String(error?.message ?? error).slice(0, 160) };
    }
    return this.lastStatus;
  }

  isUnderPressure() { return this.refresh().storagePressure === true; }

  getStatus({ evidenceFile = null, archiveDirectory = null, extra = {} } = {}) {
    return {
      ...this.refresh(), databasePath: this.path, databaseBytes: fileBytes(this.path), walBytes: fileBytes(`${this.path}-wal`), shmBytes: fileBytes(`${this.path}-shm`),
      evidenceFile: evidenceFile ? { path: evidenceFile, bytes: fileBytes(evidenceFile) } : null,
      archiveDirectory: archiveDirectory ? { path: archiveDirectory } : null, ...extra
    };
  }
}
