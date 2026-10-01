import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePipelineTiming, summarizePipelineTimings } from '../diagnostics/pipeline_timing.js';

test('pipeline timing keeps provider age separate from controlled processing stages', () => {
  const sample = normalizePipelineTiming({
    source: 'api-sport', sourceTimestamp: 1_000, frameReceivedAt: 1_300, cacheMutatedAt: 1_305,
    quoteNormalizedAt: 1_310, scanStartedAt: 1_500, marketDataReadyAt: 1_650,
    draftsBuiltAt: 1_700, scanFinishedAt: 1_710, publishedAt: 1_720
  });
  assert.deepEqual({ sourceToFrameMs: sample.sourceToFrameMs, frameToCacheMs: sample.frameToCacheMs, cacheToNormalizeMs: sample.cacheToNormalizeMs, deltaToScanStartMs: sample.deltaToScanStartMs, scanExecutionMs: sample.scanExecutionMs, marketDataMs: sample.marketDataMs, draftAndLifecycleMs: sample.draftAndLifecycleMs, detectorToPublishMs: sample.detectorToPublishMs, sourceToPublishMs: sample.sourceToPublishMs }, {
    sourceToFrameMs: 300, frameToCacheMs: 5, cacheToNormalizeMs: 5, deltaToScanStartMs: 200, scanExecutionMs: 210, marketDataMs: 150, draftAndLifecycleMs: 60, detectorToPublishMs: 10, sourceToPublishMs: 720
  });
});

test('pipeline timing summary does not turn missing timestamps into zero-latency samples', () => {
  const full = normalizePipelineTiming({ source: 'api-sport', sourceTimestamp: 1, frameReceivedAt: 2, scanStartedAt: 3, scanFinishedAt: 4, publishedAt: 5 });
  const missing = normalizePipelineTiming({ source: 'polymarket', frameReceivedAt: 10, scanStartedAt: 11, scanFinishedAt: 12, publishedAt: 13 });
  const summary = summarizePipelineTimings([full, missing]);
  assert.equal(summary.summary.sourceToPublishMs.samples, 1);
  assert.equal(summary.summary.deltaToScanStartMs.samples, 2);
  assert.equal(summary.bySource['api-sport'].sourceToPublishMs.median, 4);
});

test('one correlated refresh keeps coalescing, queue, persistence and publish stages distinct', () => {
  const sample = normalizePipelineTiming({
    source: 'merged', frameReceivedAt: 1_000, coalescingEndAt: 1_200, queueEnteredAt: 1_200,
    scanStartedAt: 1_500, lookupFinishedAt: 1_650, matchingMs: 40, calculatorMs: 8,
    calculatorFinishedAt: 1_700, criticalPersistenceFinishedAt: 1_730,
    scanFinishedAt: 1_740, publishedAt: 1_760
  });
  assert.equal(sample.coalescingMs, 200);
  assert.equal(sample.queueWaitMs, 300);
  assert.equal(sample.lookupMs, 150);
  assert.equal(sample.matchingMs, 40);
  assert.equal(sample.calculatorMs, 8);
  assert.equal(sample.persistenceMs, 30);
  assert.equal(sample.scanMs, 240);
  assert.equal(sample.deltaToPublishMs, 760);
});
