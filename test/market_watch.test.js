import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildMarketWatchPreview, finiteWatchNumber, marketWatchRawEdge, preparationMatchesOpportunity } from '../web/market_watch.js';

const preparation = {
  providerEventId: '17242111', bookmaker: 'MelBet', bookmakerSlug: 'melbet', marketId: 'result-2-way', market: 'MATCH_WINNER',
  polymarketEventId: 'pm-event', polymarketMarketId: 'pm-market', homeTeam: 'fnatic', awayTeam: 'Alliance',
  phase: 'LIVE', discipline: 'cs2', startsAt: '2026-10-04T15:00:00.000Z', currentRawEdgeProximityPct: 4.25
};

const opportunity = {
  id: 'OP-1', providerEventId: '17242111', bookmakerSlug: 'melbet', bookmakerMarketId: 'result-2-way', marketType: 'MATCH_WINNER',
  polymarketEventId: 'pm-event', polymarketMarketId: 'pm-market', homeTeam: 'fnatic', awayTeam: 'Alliance',
  phase: 'LIVE', discipline: 'cs2', startsAt: '2026-10-04T15:00:00.000Z', status: 'EXECUTABLE', quoteAgeMs: 250,
  bookmaker: { slug: 'melbet', name: 'MelBet', odds: 2.2, orientationVerified: true },
  workingCapitalRub: 2_000, bookmakerStakeRub: 900, polymarketCostRub: 1_080, polymarketCostUsd: 12.5,
  polymarketShares: 18, guaranteedProfitRub: 72, previewRoiPct: 3.64, rawArbRoiPct: 4.25, bestAsk: 0.6, vwap: 0.61
};

test('WATCH market without an opportunity never invents economics', () => {
  const preview = buildMarketWatchPreview(preparation, []);
  assert.equal(preview.state, 'WAITING');
  assert.equal(preview.actionable, false);
  assert.equal(preview.economics, null);
});

test('null and empty raw edge stay unavailable rather than becoming zero or the gate', () => {
  assert.equal(finiteWatchNumber(null), null);
  assert.equal(finiteWatchNumber(''), null);
  assert.equal(marketWatchRawEdge({ currentRawEdgeProximityPct: null }), null);
  assert.equal(marketWatchRawEdge(preparation), 4.25);
});

test('canonical matched market binds to its exact server opportunity', () => {
  assert.equal(preparationMatchesOpportunity(preparation, opportunity), true);
  const preview = buildMarketWatchPreview(preparation, [opportunity]);
  assert.equal(preview.state, 'READY');
  assert.deepEqual(preview.economics, {
    workingCapitalRub: 2_000, bookmakerStakeRub: 900, polymarketCostRub: 1_080, polymarketCostUsd: 12.5,
    polymarketShares: 18, guaranteedProfitRub: 72, previewRoiPct: 3.64, bookmakerOdds: 2.2,
    bestAsk: 0.6, vwap: 0.61, quoteAgeMs: 250, expiresAt: null
  });
});

test('similar teams cannot borrow economics from another event, bookmaker, or market', () => {
  for (const changed of [
    { providerEventId: 'other-event' },
    { bookmakerSlug: 'pari', bookmaker: { ...opportunity.bookmaker, slug: 'pari', name: 'PARI' } },
    { bookmakerMarketId: 'map-1-winner' },
    { polymarketMarketId: 'other-pm-market' }
  ]) {
    const foreign = { ...opportunity, ...changed };
    assert.equal(preparationMatchesOpportunity(preparation, foreign), false);
    assert.equal(buildMarketWatchPreview(preparation, [foreign]).state, 'WAITING');
  }
});

test('null and unknown bookmaker market identity remain fail-closed', () => {
  assert.equal(preparationMatchesOpportunity({ ...preparation, marketId: null }, opportunity), false);
  assert.equal(preparationMatchesOpportunity(preparation, { ...opportunity, bookmakerMarketId: null }), false);
  assert.equal(preparationMatchesOpportunity(preparation, { ...opportunity, bookmakerMarketId: 'unknown-market' }), false);
});

test('stale and unverified opportunities remain blocked with no actionable preview', () => {
  const stale = buildMarketWatchPreview(preparation, [{ ...opportunity, status: 'STALE', quoteAgeMs: 15_001 }]);
  assert.equal(stale.state, 'BLOCKED');
  assert.equal(stale.economics, null);
  assert.ok(stale.blockers.includes('OPPORTUNITY STALE'));

  const unverified = buildMarketWatchPreview(preparation, [{ ...opportunity, status: 'UNVERIFIED_MAPPING', bookmaker: { ...opportunity.bookmaker, orientationVerified: false } }]);
  assert.equal(unverified.state, 'BLOCKED');
  assert.equal(unverified.economics, null);
  assert.ok(unverified.blockers.includes('ORIENTATION NOT VERIFIED'));
});

test('verified current preview displays server fields without frontend economics', () => {
  const preview = buildMarketWatchPreview(preparation, [opportunity]);
  assert.equal(preview.actionable, true);
  assert.equal(preview.economics.bookmakerStakeRub, opportunity.bookmakerStakeRub);
  assert.equal(preview.economics.polymarketCostRub, opportunity.polymarketCostRub);
  assert.equal(preview.economics.guaranteedProfitRub, opportunity.guaranteedProfitRub);
  assert.equal(preview.economics.previewRoiPct, opportunity.previewRoiPct);
});

test('Market Watch helper cannot alter PAPER or execution settings', () => {
  assert.equal('paperMode' in opportunity, false);
  assert.equal('liveTradingEnabled' in preparation, false);
  assert.equal('autoExecution' in preparation, false);
});

test('Market Watch labels, placeholders, and source contain no corrupted UI literals', async () => {
  const root = new URL('../', import.meta.url);
  const [app, html, css] = await Promise.all([
    readFile(new URL('web/app.js', root), 'utf8'),
    readFile(new URL('web/index.html', root), 'utf8'),
    readFile(new URL('web/terminal.css', root), 'utf8')
  ]);
  assert.match(html, /Arb edge gate/);
  assert.match(html, /Freshness gate/);
  assert.doesNotMatch(`${app}\n${html}\n${css}`, /[ÃÂâ�]/);
  assert.doesNotMatch(app, />\s*pp\s*</i);
  assert.match(app, /WORKING CAPITAL[\s\S]*'—'/);
  for (const label of ['VERIFY OUTCOME MAPPING', 'CONFIRM EVENT MAPPING', 'ORIENTATION VERIFIED', 'EVENT-SPECIFIC']) assert.match(app, new RegExp(label));
  const orientationTemplate = app.slice(app.indexOf('function marathonOrientationTemplate'), app.indexOf('function workspaceSizingTemplate'));
  assert.doesNotMatch(orientationTemplate, /'&mdash;'/, 'escaped placeholders must render as an em dash, not literal HTML');
  const selectionStage = app.slice(app.indexOf('async function stageMarketWatchOrientation'), app.indexOf('async function confirmMarketWatchOrientation'));
  assert.doesNotMatch(selectionStage, /\/api\/preparation\/orientation/, 'choosing W1 must not persist evidence before confirmation');
  const confirmationStage = app.slice(app.indexOf('async function confirmMarketWatchOrientation'), app.indexOf('async function verifyMarathonOrientation'));
  assert.match(confirmationStage, /\/api\/preparation\/orientation/);
});

test('Market Watch exposes preparation-first orientation without requiring an opportunity', async () => {
  const app = await readFile(new URL('web/app.js', new URL('../', import.meta.url)), 'utf8');
  assert.match(app, /marathonOrientationTemplate\(null, selectedMarket\)/);
  const template = app.slice(app.indexOf('function marathonOrientationTemplate'), app.indexOf('function workspaceSizingTemplate'));
  assert.match(template, /if \(!preparation\) return ''/);
  assert.doesNotMatch(template, /if \(!row \|\| !preparation\)/);
  assert.match(template, /data-preparation="\$\{escapeHtml\(preparation\.preparationId\)\}"/);
});

test('orientation selection stages by preparationId and confirmation rechecks exact identity', async () => {
  const app = await readFile(new URL('web/app.js', new URL('../', import.meta.url)), 'utf8');
  const selection = app.slice(app.indexOf('async function stageMarketWatchOrientation'), app.indexOf('async function confirmMarketWatchOrientation'));
  assert.match(selection, /String\(candidate\.preparationId\) === String\(preparationId\)/);
  assert.match(selection, /expectedIdentity: eventOrientationIdentity\(preparation\)/);
  assert.match(selection, /preparationMatchesOpportunity\(candidate, item\)/, 'existing opportunity flow remains available as a fallback');

  const confirmation = app.slice(app.indexOf('async function confirmMarketWatchOrientation'), app.indexOf('async function verifyMarathonOrientation'));
  assert.match(confirmation, /String\(pending\.preparationId\)/);
  assert.match(confirmation, /eventOrientationIdentity\(preparation\)/);
  assert.match(confirmation, /identityChanged/);
  assert.match(confirmation, /expectedIdentity: pending\.expectedIdentity/);
});

test('Market Watch never labels opaque W1 and W2 as home and away before verification', async () => {
  const app = await readFile(new URL('web/app.js', new URL('../', import.meta.url)), 'utf8');
  assert.match(app, /selectedMarket\.orientationVerified === true[\s\S]*selectedMarket\.orientations/);
  assert.match(app, /selectedW1Team \?\? 'PROVIDER OUTCOME'/);
  assert.match(app, /selectedW2Team \?\? 'PROVIDER OUTCOME'/);
  assert.doesNotMatch(app, /W1 · \$\{escapeHtml\(selectedMarket\.homeTeam/);
  assert.doesNotMatch(app, /W2 · \$\{escapeHtml\(selectedMarket\.awayTeam/);
});

test('event orientation endpoint remains PAPER-only and cannot prepare the bookmaker window', async () => {
  const source = await readFile(new URL('app/main.js', new URL('../', import.meta.url)), 'utf8');
  const start = source.indexOf("pathname === '/api/preparation/orientation'");
  const end = source.indexOf("pathname === '/api/preparation/window'", start);
  const route = source.slice(start, end);
  assert.match(route, /shadowEngine\.safe\(\)/);
  assert.match(route, /executionEnabled: false/);
  assert.doesNotMatch(route, /acknowledgeWindow|bookmakerWindowPrepared\s*=\s*true/);
  assert.match(source, /OPERATOR_CONFIRMATION_REQUIRED/);
});

test('bookmaker window uses a two-step exact preparation confirmation', async () => {
  const app = await readFile(new URL('web/app.js', new URL('../', import.meta.url)), 'utf8');
  const stage = app.slice(app.indexOf('function stageBookmakerWindow'), app.indexOf('async function confirmBookmakerWindow'));
  assert.match(stage, /orientationVerified !== true/);
  assert.match(stage, /expectedIdentity: bookmakerWindowIdentity\(preparation\)/);
  assert.doesNotMatch(stage, /\/api\/preparation\/window/, 'the first click must not persist readiness');

  const confirm = app.slice(app.indexOf('async function confirmBookmakerWindow'), app.indexOf('async function verifyMarathonOrientation'));
  assert.match(confirm, /bookmakerWindowIdentity\(preparation\)/);
  assert.match(confirm, /JSON\.stringify\(pending\.expectedIdentity\)/);
  assert.match(confirm, /\/api\/preparation\/window/);
  assert.match(confirm, /operatorConfirmed: true/);
  assert.match(confirm, /expectedIdentity: pending\.expectedIdentity/);
});

test('bookmaker window identity is exact and opening a link cannot mark it prepared', async () => {
  const app = await readFile(new URL('web/app.js', new URL('../', import.meta.url)), 'utf8');
  const identity = app.slice(app.indexOf('function bookmakerWindowIdentity'), app.indexOf('function bookmakerWindowTemplate'));
  for (const field of ['preparationId', 'bookmakerSlug', 'providerEventId', 'marketId', 'homeTeam', 'awayTeam',
    'normalizedHomeTeam', 'normalizedAwayTeam', 'phase', 'startsAt', 'polymarketEventId', 'polymarketMarketId', 'orientationObservationIds']) {
    assert.match(identity, new RegExp(field));
  }
  const template = app.slice(app.indexOf('function bookmakerWindowTemplate'), app.indexOf('function workspaceSizingTemplate'));
  assert.match(template, /WAITING FOR ORIENTATION/);
  assert.match(template, /MARK WINDOW READY/);
  assert.match(template, /CONFIRM WINDOW READY/);
  assert.match(template, /READY — EVENT-SPECIFIC/);
  assert.match(template, /target="_blank"/);
  assert.doesNotMatch(template, /onclick=.*preparation\/window/);
});

test('bookmaker window endpoint remains PAPER-scoped and cannot enable execution', async () => {
  const source = await readFile(new URL('app/main.js', new URL('../', import.meta.url)), 'utf8');
  const start = source.indexOf("pathname === '/api/preparation/window'");
  const end = source.indexOf("pathname === '/api/diagnostics/operator-timing'", start);
  const route = source.slice(start, end);
  assert.match(route, /operatorConfirmed: payload\.operatorConfirmed === true/);
  assert.match(route, /expectedIdentity: payload\.expectedIdentity/);
  assert.match(route, /operatorAcknowledgementOnly: true/);
  assert.match(route, /executionEnabled: false/);
});

test('prepared window removes only its own blocker and leaves all other gates active', async () => {
  const app = await readFile(new URL('web/app.js', new URL('../', import.meta.url)), 'utf8');
  const blockers = app.slice(app.indexOf('const selectedBlockers = []'), app.indexOf('const selectedStatus = watchStatus'));
  assert.match(blockers, /bookmakerFresh !== true[\s\S]*BOOKMAKER QUOTE STALE/);
  assert.match(blockers, /polymarketFresh !== true[\s\S]*POLYMARKET DATA STALE/);
  assert.match(blockers, /orientationVerified !== true[\s\S]*ORIENTATION NOT VERIFIED/);
  assert.match(blockers, /bookmakerWindowPrepared !== true[\s\S]*BOOKMAKER WINDOW NOT PREPARED/);
  assert.match(blockers, /opportunityPreview\.blockers/);
  const actionability = app.slice(app.indexOf('const selectedActionable ='), app.indexOf('const economics = selectedActionable'));
  assert.match(actionability, /opportunityPreview\.actionable === true/);
  assert.match(actionability, /bookmakerWindowPrepared === true/);
});

test('assisted canary keeps PAPER simulation and separately confirms an exact real PM ticket behind server readiness', async () => {
  const app = await readFile(new URL('web/app.js', new URL('../', import.meta.url)), 'utf8');
  const markup = app.slice(app.indexOf('function assistedCanaryMarkup'), app.indexOf('function bindAssistedCanaryActions'));
  assert.match(markup, /Stake accepted, RUB/);
  assert.match(markup, /Odds accepted/);
  assert.match(markup, /PAPER DRILL — no bookmaker bet is placed/);
  assert.match(markup, /Simulated accepted stake, RUB/);
  assert.match(markup, /Simulated accepted odds/);
  assert.match(markup, /SIMULATE BOOK ACCEPTED EXACT/);
  assert.match(markup, /CONFIRM BOOK ACCEPTED/);
  assert.match(markup, /BOOK REJECTED/);
  assert.match(markup, /Recalculated PM shares \/ cost/);
  assert.match(markup, /PAPER SIMULATION ONLY/);
  assert.match(markup, /Real PM hedge/);
  assert.match(markup, /CONFIRM REAL PM FAK/);
  assert.match(markup, /realPm\.state === 'READY_FOR_CONFIRMATION'/);
  assert.match(markup, /current\?\.state === 'PM_REVALIDATED'/);

  const actions = app.slice(app.indexOf('function bindAssistedCanaryActions'), app.indexOf('setInterval', app.indexOf('function bindAssistedCanaryActions')));
  assert.match(actions, /book-accepted/);
  assert.match(actions, /JSON\.stringify\(\{ actualStake, actualOdds \}\)/);
  assert.match(actions, /book-rejected/);
  assert.match(actions, /simulate-pm/);
  assert.match(actions, /window\.confirm\(summary\)/);
  assert.match(actions, /confirm-real-pm/);
  assert.match(actions, /ticketId: ticket\.ticketId, confirmationDigest: ticket\.confirmationDigest, operatorConfirmed: true/);
  assert.doesNotMatch(actions, /placeMarket|POLYMARKET_PRIVATE_KEY|privateKey/);
});

test('real PM route delegates only an exact ticket plus explicit operator confirmation', async () => {
  const source = await readFile(new URL('app/main.js', new URL('../', import.meta.url)), 'utf8');
  const start = source.indexOf("const canaryAction = pathname.match");
  const end = source.indexOf("if (request.method === 'GET' && pathname === '/api/preparation')", start);
  const route = source.slice(start, end);
  assert.match(route, /confirm-real-pm/);
  assert.match(route, /confirmRealPmHedge/);
  assert.match(route, /ticketId: payload\.ticketId/);
  assert.match(route, /confirmationDigest: payload\.confirmationDigest/);
  assert.match(route, /operatorConfirmed: payload\.operatorConfirmed === true/);
});
