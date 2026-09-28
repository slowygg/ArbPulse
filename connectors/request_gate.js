export function retryAfterMs(value, now = Date.now()) {
  if (!value) return 0;
  const seconds = Number(value);
  return Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now) || 0;
}

// A shared per-provider queue keeps discovery and preflight from racing the API quota.
export class RequestGate {
  constructor({ now = Date.now, minGapMs = 0, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    this.now = now;
    this.sleep = sleep;
    this.minGapMs = minGapMs;
    this.retryAt = 0;
    this.lastAttemptAt = null;
    this.failures = 0;
    this.pending = 0;
    this.inFlight = 0;
    this.tail = Promise.resolve();
  }

  get blocked() { return this.now() < this.retryAt; }

  run(operation) {
    this.pending += 1;
    const result = this.tail.then(async () => {
      if (this.blocked) throw new Error('Provider requests are paused until the next retry.');
      const wait = this.lastAttemptAt === null ? 0 : this.minGapMs - (this.now() - this.lastAttemptAt);
      if (wait > 0) await this.sleep(wait);
      this.lastAttemptAt = this.now();
      this.inFlight += 1;
      try {
        const value = await operation();
        this.failures = 0;
        this.retryAt = 0;
        return value;
      } catch (error) {
        this.failures += 1;
        const quota = /request limit exceeded|out of usage|daily.+limit|quota/i.test(error.message);
        const delay = Math.max(Number(error.retryAfterMs) || 0, quota ? 60 * 60_000 : Math.min(30_000 * 2 ** (this.failures - 1), 5 * 60_000));
        this.retryAt = this.now() + delay;
        throw error;
      } finally {
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    });
    result.finally(() => { this.pending = Math.max(0, this.pending - 1); }).catch(() => {});
    this.tail = result.catch(() => {});
    return result;
  }
}
