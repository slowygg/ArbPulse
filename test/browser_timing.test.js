import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBrowserTiming, summarizeBrowserTimings } from '../diagnostics/browser_timing.js';

test('browser timing keeps source age separate from detector, API, and render latency', () => {
  const sample = normalizeBrowserTiming({ opportunityId: 'x', sourceTimestamp: 1_000, bookmakerReceivedAt: 1_500, publicationAt: 1_650, browserReceivedAt: 1_700, browserRenderedAt: 1_730, recordedAt: 1_730 });
  assert.deepEqual({ sourceAgeMs: 500, detectorLatencyMs: 150, apiToBrowserMs: 50, browserRenderMs: 30, sourceToScreenMs: 730 }, {
    sourceAgeMs: sample.sourceAgeMs, detectorLatencyMs: sample.detectorLatencyMs, apiToBrowserMs: sample.apiToBrowserMs, browserRenderMs: sample.browserRenderMs, sourceToScreenMs: sample.sourceToScreenMs
  });
});

test('browser timing summary is deterministic and ignores incomplete fields', () => {
  const summary = summarizeBrowserTimings([
    normalizeBrowserTiming({ sourceTimestamp: 1, bookmakerReceivedAt: 2, publicationAt: 3, browserReceivedAt: 4, browserRenderedAt: 5, recordedAt: 5 }),
    normalizeBrowserTiming({ sourceTimestamp: 10, bookmakerReceivedAt: 20, publicationAt: 30, browserReceivedAt: 40, browserRenderedAt: 50, recordedAt: 50 }),
    normalizeBrowserTiming({ sourceTimestamp: null, bookmakerReceivedAt: null, publicationAt: null, browserReceivedAt: null, browserRenderedAt: null, recordedAt: 50 })
  ]);
  assert.equal(summary.samples, 3);
  assert.equal(summary.summary.sourceToScreenMs.median, 4);
  assert.equal(summary.summary.sourceToScreenMs.samples, 2);
});
