import test from 'node:test';
import assert from 'node:assert/strict';
import { manualVerificationReady } from '../opportunities/manual_verification_ready.js';

const now = 1_000_000;
const candidate = {
  status: 'UNVERIFIED_MAPPING', calculationState: 'EXECUTABLE', providerEventId: '17218840',
  homeTeam: 'QUINTESSENCIA', awayTeam: 'BORRACHEIROS', marketType: 'Match Winner', bookmakerOutcomeKey: 'w1',
  sourceTimestamps: { bookmaker: now - 2_310, polymarket: now - 374 },
  bookmaker: { name: 'MelBet', odds: 2, link: { url: null, specificity: 'HOMEPAGE' } },
  bookmakerLink: { url: null, specificity: 'HOMEPAGE' },
  polymarketEventId: 'pm-event', marketId: 'pm-market', polymarket: { outcome: 'BORRACHEIROS', tokenId: 'token-1' },
  rawArbRoiPct: 6.383, bestAsk: 0.44, vwap: 0.44, availableLiquidityUsdc: 500,
  workingCapitalRub: 2_000, bookmakerStakeRub: 875, polymarketCostUsd: 12, guaranteedProfitRub: 125.33, previewRoiPct: 6.1
};

test('fresh otherwise-executable unverified orientation is explicitly manual-verification ready', () => {
  const ready = manualVerificationReady(candidate, { now, maxQuoteAgeMs: 15_000 });
  assert.equal(ready.status, 'MANUAL_VERIFICATION_READY');
  assert.equal(ready.providerEventId, '17218840');
  assert.equal(ready.sourceKey, 'w1');
  assert.equal(ready.bookmakerSourceAgeMs, 2_310);
  assert.equal(ready.polymarket.ageMs, 374);
  assert.equal(ready.currentBlocker, 'UNVERIFIED_MAPPING');
  assert.equal(ready.sizing.guaranteedProfitRub, 125.33);
});

test('manual-verification readiness fails closed when another calculator blocker or stale quote exists', () => {
  assert.equal(manualVerificationReady({ ...candidate, calculationState: 'THEORETICAL' }, { now }), null);
  assert.equal(manualVerificationReady({ ...candidate, sourceTimestamps: { ...candidate.sourceTimestamps, bookmaker: now - 15_001 } }, { now }), null);
});
