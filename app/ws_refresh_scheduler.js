const validTime = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;

/** Coalesces a burst of provider odds deltas into one prompt refresh request. */
export function createWsOddsRefreshScheduler({
  refresh,
  merge = (_previous, next) => ({ ...next }),
  delayMs = 200,
  setTimer = setTimeout,
  clearTimer = clearTimeout
} = {}) {
  if (typeof refresh !== 'function') throw new Error('A refresh callback is required.');

  let timer = null;
  let newestReceivedAt = null;
  let coalescedDeltaCount = 0;
  let pending = null;
  let coalescingStartedAt = null;

  const run = () => {
    timer = null;
    const receivedAt = newestReceivedAt;
    const deltaCount = coalescedDeltaCount;
    const request = pending;
    newestReceivedAt = null;
    coalescedDeltaCount = 0;
    pending = null;
    const startedAt = coalescingStartedAt;
    coalescingStartedAt = null;
    return refresh({ ...request, receivedAt, deltaCount, coalescingStartedAt: startedAt, coalescingEndAt: Date.now() });
  };

  return {
    notify(delta = {}) {
      const receivedAt = validTime(delta.receivedAt);
      if (receivedAt !== null) newestReceivedAt = Math.max(newestReceivedAt ?? 0, receivedAt);
      coalescedDeltaCount += 1;
      pending = merge(pending, delta);
      if (timer) return;
      coalescingStartedAt = Date.now();
      timer = setTimer(() => { void run(); }, Math.max(0, Number(delayMs) || 0));
      timer.unref?.();
    },
    dispose() {
      if (timer) clearTimer(timer);
      timer = null;
      newestReceivedAt = null;
      coalescedDeltaCount = 0;
      pending = null;
      coalescingStartedAt = null;
    }
  };
}
