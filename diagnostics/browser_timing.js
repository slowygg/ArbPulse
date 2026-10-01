const finite = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

export function normalizeBrowserTiming(sample = {}) {
  const sourceTimestamp = finite(sample.sourceTimestamp);
  const bookmakerReceivedAt = finite(sample.bookmakerReceivedAt);
  const publicationAt = finite(sample.publicationAt);
  const browserReceivedAt = finite(sample.browserReceivedAt);
  const browserRenderedAt = finite(sample.browserRenderedAt);
  const normalized = {
    opportunityId: sample.opportunityId ? String(sample.opportunityId).slice(0, 160) : null,
    sourceTimestamp,
    bookmakerReceivedAt,
    publicationAt,
    browserReceivedAt,
    browserRenderedAt,
    sourceAgeMs: sourceTimestamp !== null && bookmakerReceivedAt !== null ? Math.max(0, bookmakerReceivedAt - sourceTimestamp) : null,
    detectorLatencyMs: bookmakerReceivedAt !== null && publicationAt !== null ? Math.max(0, publicationAt - bookmakerReceivedAt) : null,
    apiToBrowserMs: publicationAt !== null && browserReceivedAt !== null ? Math.max(0, browserReceivedAt - publicationAt) : null,
    browserRenderMs: browserReceivedAt !== null && browserRenderedAt !== null ? Math.max(0, browserRenderedAt - browserReceivedAt) : null,
    sourceToScreenMs: sourceTimestamp !== null && browserRenderedAt !== null ? Math.max(0, browserRenderedAt - sourceTimestamp) : null,
    recordedAt: finite(sample.recordedAt) ?? Date.now()
  };
  return normalized;
}

export function summarizeBrowserTimings(samples = []) {
  const values = (key) => samples
    .map((sample) => sample?.[key])
    .filter((value) => value !== null && value !== undefined && value !== '')
    .map(Number)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const percentile = (items, p) => items.length ? items[Math.min(items.length - 1, Math.floor((items.length - 1) * p))] : null;
  const summary = {};
  for (const key of ['sourceAgeMs', 'detectorLatencyMs', 'apiToBrowserMs', 'browserRenderMs', 'sourceToScreenMs']) {
    const items = values(key);
    summary[key] = { samples: items.length, min: items[0] ?? null, median: percentile(items, 0.5), p90: percentile(items, 0.9), max: items.at(-1) ?? null };
  }
  return { samples: samples.length, summary };
}
