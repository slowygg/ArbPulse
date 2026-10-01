const finite = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

const duration = (from, to) => from !== null && to !== null && to >= from ? to - from : null;
const dimensions = [
  'sourceToFrameMs',
  'frameToCacheMs',
  'cacheToNormalizeMs',
  'deltaToScanStartMs',
  'scanExecutionMs',
  'marketDataMs',
  'draftAndLifecycleMs',
  'detectorToPublishMs',
  'sourceToPublishMs',
  'coalescingMs',
  'queueWaitMs',
  'lookupMs',
  'matchingMs',
  'calculatorMs',
  'persistenceMs',
  'scanMs',
  'deltaToPublishMs'
];

export function normalizePipelineTiming(sample = {}) {
  const sourceTimestamp = finite(sample.sourceTimestamp);
  const frameReceivedAt = finite(sample.frameReceivedAt);
  const cacheMutatedAt = finite(sample.cacheMutatedAt);
  const quoteNormalizedAt = finite(sample.quoteNormalizedAt);
  const scanStartedAt = finite(sample.scanStartedAt);
  const marketDataReadyAt = finite(sample.marketDataReadyAt);
  const draftsBuiltAt = finite(sample.draftsBuiltAt);
  const scanFinishedAt = finite(sample.scanFinishedAt);
  const publishedAt = finite(sample.publishedAt);
  const coalescingEndAt = finite(sample.coalescingEndAt);
  const queueEnteredAt = finite(sample.queueEnteredAt);
  const lookupFinishedAt = finite(sample.lookupFinishedAt);
  const calculatorFinishedAt = finite(sample.calculatorFinishedAt);
  const criticalPersistenceFinishedAt = finite(sample.criticalPersistenceFinishedAt);
  return {
    source: sample.source ? String(sample.source).slice(0, 40) : 'unknown',
    sourceTimestamp,
    frameReceivedAt,
    cacheMutatedAt,
    quoteNormalizedAt,
    scanStartedAt,
    marketDataReadyAt,
    draftsBuiltAt,
    scanFinishedAt,
    publishedAt,
    coalescingEndAt,
    queueEnteredAt,
    lookupFinishedAt,
    calculatorFinishedAt,
    criticalPersistenceFinishedAt,
    sourceToFrameMs: duration(sourceTimestamp, frameReceivedAt),
    frameToCacheMs: duration(frameReceivedAt, cacheMutatedAt),
    cacheToNormalizeMs: duration(cacheMutatedAt, quoteNormalizedAt),
    deltaToScanStartMs: duration(frameReceivedAt, scanStartedAt),
    scanExecutionMs: duration(scanStartedAt, scanFinishedAt),
    marketDataMs: duration(scanStartedAt, marketDataReadyAt),
    draftAndLifecycleMs: duration(marketDataReadyAt, scanFinishedAt),
    detectorToPublishMs: duration(scanFinishedAt, publishedAt),
    sourceToPublishMs: duration(sourceTimestamp, publishedAt),
    coalescingMs: duration(frameReceivedAt, coalescingEndAt),
    queueWaitMs: duration(coalescingEndAt ?? queueEnteredAt, scanStartedAt),
    lookupMs: duration(scanStartedAt, lookupFinishedAt),
    matchingMs: finite(sample.matchingMs),
    calculatorMs: finite(sample.calculatorMs),
    persistenceMs: duration(calculatorFinishedAt, criticalPersistenceFinishedAt),
    scanMs: duration(scanStartedAt, scanFinishedAt),
    deltaToPublishMs: duration(frameReceivedAt, publishedAt),
    recordedAt: finite(sample.recordedAt) ?? Date.now()
  };
}

function summarize(values) {
  const sorted = values.slice().sort((left, right) => left - right);
  const percentile = (fraction) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))] : null;
  return { samples: sorted.length, min: sorted[0] ?? null, median: percentile(0.5), p90: percentile(0.9), max: sorted.at(-1) ?? null };
}

function summarizeSummary(samples) {
  const summary = {};
  for (const dimension of dimensions) {
    summary[dimension] = summarize(samples
      .map((sample) => sample?.[dimension])
      .filter((value) => value !== null && value !== undefined && value !== '')
      .map(Number)
      .filter(Number.isFinite));
  }
  return summary;
}

export function summarizePipelineTimings(samples = []) {
  const summary = summarizeSummary(samples);
  const bySource = {};
  for (const source of [...new Set(samples.map((sample) => sample?.source).filter(Boolean))]) {
    bySource[source] = summarizeSummary(samples.filter((sample) => sample?.source === source));
  }
  return { samples: samples.length, summary, bySource };
}
