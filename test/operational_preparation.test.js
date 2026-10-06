import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BookmakerOrientationStore } from '../calibration/marathon_orientation.js';
import { ApiSportBookmakerConnector } from '../connectors/bookmakers/api_sport.js';
import { OperatorTiming } from '../diagnostics/operator_timing.js';
import { renderPreparationQueue } from '../web/preparation.js';

test('explicit two-team observation applies before edge; exact bookmaker/event/market/team scope only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orientation-before-edge-'));
  try {
    const store = new BookmakerOrientationStore({ file: join(dir, 'observations.jsonl') });
    const identity = { bookmakerSlug: 'melbet', providerEventId: 'E1', marketId: 'WIN', homeTeam: 'Alpha', awayTeam: 'Beta' };
    const obs = store.append({ ...identity, manualMappingConfirmed: true, w1Team: 'Beta', w2Team: 'Alpha' });
    assert.equal(obs.classification, 'W1_AWAY_W2_HOME'); assert.equal(obs.actualHomeOdds, null);
    const c = new ApiSportBookmakerConnector({ apiKey: '', createEventOrientationResolver: () => store.createEventOrientationResolver() });
    const q = { ...identity, providerOutcomeKey: 'w1', sourceTimestamp: 12345, receivedTimestamp: 15000, quoteEventId: 'IMMUTABLE-Q', orientationVerified: false, orientationEvidence: 'NONE', odds: 2.5 };
    c.lastNormalizedQuotes = [q, { ...q, providerEventId: 'E2' }];
    const [verified, control] = c.refreshOrientationEvidence();
    assert.equal(verified.outcome, 'Beta'); assert.equal(verified.orientationObservationId, obs.observationId);
    assert.equal(verified.orientationVerified, true); assert.equal(control.orientationVerified, false);
    assert.equal(verified.sourceTimestamp, 12345); assert.equal(verified.receivedTimestamp, 15000); assert.equal(verified.quoteEventId, 'IMMUTABLE-Q');
    const resolver = store.createEventOrientationResolver();
    for (const change of [{ marketId: 'OTHER' }, { bookmakerSlug: 'pari' }, { awayTeam: 'Other' }]) assert.equal(resolver({ ...identity, ...change, providerOutcomeKey: 'w1' }), null);
    store.append({ ...identity, manualMappingConfirmed: true, w1Team: 'Alpha', w2Team: 'Beta' });
    assert.equal(c.refreshOrientationEvidence()[0].orientationVerified, false, 'contradictory observations fail closed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('operator timings are correlated, bounded, first-action-only and do not mix client clocks', () => {
  let now = 1100; const t = new OperatorTiming({ now: () => now, maxSamples: 2 });
  t.record('S1', 1000, 'T_TERMINAL_RENDERED'); now = 1200; t.record('S1', 1000, 'T_TERMINAL_RENDERED');
  now = 1500; t.record('S1', 1000, 'T_PREPARE_TRADE'); now = 1510;
  t.record('S1', 1000, 'T_PLAN_READY', { systemPreparationLatencyMs: 10 });
  const s = t.report().samples[0];
  assert.equal(s.signalToTerminalMs, 100); assert.equal(s.operatorReactionIncludingTransportMs, 400); assert.equal(s.systemPreparationLatencyMs, 10);
  assert.equal(t.record('S1', 1100, 'T_PLAN_READY'), null);
  t.record('S2', 1000, 'T_TERMINAL_RENDERED'); t.record('S3', 1000, 'T_TERMINAL_RENDERED');
  assert.equal(t.report().samples.length, 2);
});

test('preparation UI states exact W1/W2 choices and homepage limitation without inferring orientation', () => {
  const e = { preparationId: 'P1', homeTeam: 'Alpha', awayTeam: 'Beta', bookmaker: 'MelBet', phase: 'LIVE', providerEventId: 'E1', market: 'Match winner', state: 'MATCHED_UNPREPARED',
    orientations: [], outcomes: [{ team: 'Alpha', tokenId: 'T1' }, { team: 'Beta', tokenId: 'T2' }], bookmakerLink: { specificity: 'HOMEPAGE', url: 'https://melbet.com' } };
  const html = renderPreparationQueue({ events: [e], prominent: [e], matchedLiveEvents: 1, preparedLiveEvents: 0, preparedCoveragePct: 0 });
  assert.match(html, /W1 = Alpha \/ W2 = Beta/); assert.match(html, /W1 = Beta \/ W2 = Alpha/);
  assert.match(html, /Homepage does not open the event/); assert.match(html, /0\/1/);
  assert.match(html, /WAITING FOR ORIENTATION/);
  assert.doesNotMatch(html, /data-preparation-window/);
  assert.doesNotMatch(html, /VERIFIED FOR THIS EVENT ONLY/);
});
