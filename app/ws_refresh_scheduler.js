const validTime = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;

/** Coalesces a burst of provider odds deltas into one prompt refresh request. */
export function createWsOddsRefreshScheduler({
  refresh,
  delayMs = 200,
  setTimer = setTimeout,
  clearTimer = clearTimeout
} = {}) {
  if (typeof refresh !== 'function') throw new Error('A refresh callback is required.');

  let timer = null;
  let newestReceivedAt = null;
  let coalescedDeltaCount = 0;

  const run = () => {
    timer = null;
    const receivedAt = newestReceivedAt;
    const deltaCount = coalescedDeltaCount;
    newestReceivedAt = null;
    coalescedDeltaCount = 0;
    return refresh({ receivedAt, deltaCount });
  };

  return {
    notify(delta = {}) {
      const receivedAt = validTime(delta.receivedAt);
      if (receivedAt !== null) newestReceivedAt = Math.max(newestReceivedAt ?? 0, receivedAt);
      coalescedDeltaCount += 1;
      if (timer) return;
      timer = setTimer(() => { void run(); }, Math.max(0, Number(delayMs) || 0));
      timer.unref?.();
    },
    dispose() {
      if (timer) clearTimer(timer);
      timer = null;
      newestReceivedAt = null;
      coalescedDeltaCount = 0;
    }
  };
}
