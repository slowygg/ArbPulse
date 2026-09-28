import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { TelegramAlertType, TelegramNotifier, formatTelegramOpportunity, parseTelegramOdds } from '../notifications/telegram.js';
import { opportunityCardSvg, renderOpportunityCard } from '../notifications/opportunity-card.js';

function candidate(at, changes = {}) {
  return {
    id: 'ARB-1',
    status: 'EXECUTABLE',
    discipline: 'cs2',
    phase: 'live',
    marketType: 'winner',
    sourceMode: 'live',
    homeTeam: 'Alpha',
    awayTeam: 'Beta',
    rawArbRoiPct: 4.31,
    executableGuaranteedRoiPct: 4.31,
    executableEdge: 0.0431,
    availableLiquidityUsdc: 1250.5,
    bestAsk: 0.468,
    bookmakerStakeRub: 2_460,
    polymarketCostUsdc: 33.42,
    lifetimeMs: 12_500,
    observedTimestamps: { bookmaker: at - 500, polymarket: at - 500 },
    bookmaker: { name: 'BetBoom', outcome: 'Alpha', odds: 2.1, url: 'https://betboom.example/' },
    polymarket: { outcome: 'Beta' },
    ...changes
  };
}

test('Telegram calibration accepts decimal comma and rejects invalid odds', () => {
  assert.equal(parseTelegramOdds('1.18'), 1.18);
  assert.equal(parseTelegramOdds('1,18'), 1.18);
  assert.equal(parseTelegramOdds('1'), null);
  assert.equal(parseTelegramOdds('hello'), null);
});

function harness(options = {}) {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token',
    chatId: '42',
    cooldownMs: 60_000,
    reappearanceTtlMs: 300_000,
    roiChangeThreshold: 0.01,
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), body: init?.body ?? null });
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
    },
    ...options
  });
  return { notifier, requests };
}

test('a VERIFIED opportunity is announced as an executable arbitrage', async () => {
  const at = 1_000_000;
  const text = formatTelegramOpportunity(candidate(at), TelegramAlertType.VERIFIED, at);

  assert.match(text, /VERIFIED ARBITRAGE/);
  assert.match(text, /ACTIONABLE: YES/);
  assert.match(text, /EXECUTABLE/);
  assert.match(text, /CS2 · LIVE/);
  assert.match(text, /Guaranteed ROI: \+4\.31%/);
  assert.doesNotMatch(text, /TEST CANDIDATE/);
  assert.doesNotMatch(text, /BLOCKED:/);
  assert.doesNotMatch(text, /UNVERIFIED/);
});

test('UNVERIFIED_MAPPING is only ever presented as a blocked TEST CANDIDATE', () => {
  const at = 1_000_000;
  const text = formatTelegramOpportunity(candidate(at, {
    status: 'UNVERIFIED_MAPPING',
    executableGuaranteedRoiPct: null,
    executableEdge: 0.3616,
    rawArbRoiPct: 36.16,
    reason: 'Соответствие P1/P2 командам не подтверждено идентификатором участника.'
  }), TelegramAlertType.TEST, at);

  assert.match(text, /TEST CANDIDATE/);
  assert.match(text, /ACTIONABLE: NO/);
  assert.match(text, /BLOCKED: UNVERIFIED_MAPPING/);
  assert.match(text, /Guaranteed ROI: UNVERIFIED/);

  // The required runtime context is still reported for a blocked candidate.
  assert.match(text, /CS2 · LIVE/);
  assert.match(text, /Alpha — Beta/);
  assert.match(text, /Bookmaker: BetBoom/);
  assert.match(text, /Raw ROI: \+36\.16%/);
  assert.match(text, /Bookmaker quote age: 500 ms/);
  assert.match(text, /Polymarket book age: 500 ms/);
  assert.match(text, /Liquidity: \$1250\.50/);
  assert.match(text, /Selection: Alpha @ 2\.1/);
  assert.match(text, /Bookmaker stake: 2\s460 ₽/);
  assert.match(text, /Polymarket: Beta @ 0\.468/);
  assert.match(text, /Polymarket stake: \$33\.42/);
  assert.match(text, /Candidate lifetime: N\/A/);
  assert.match(text, /Reason:/);

  // Never claim confirmation for an unverified mapping.
  assert.doesNotMatch(text, /CONFIRMED/);
  assert.doesNotMatch(text, /VERIFIED ARBITRAGE/);
  assert.doesNotMatch(text, /EXECUTABLE/);
  assert.doesNotMatch(text, /Guaranteed ROI: \+/);
  assert.match(text, /PAPER MODE/);
});

test('the Telegram connection test sends exactly the required message', async () => {
  const { notifier, requests } = harness();
  await notifier.sendConnectionTest();
  assert.ok(notifier.getStatus().lastAttemptAt);
  assert.ok(notifier.getStatus().lastSuccessAt);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /sendMessage$/);
  assert.equal(JSON.parse(requests[0].body).text, '🧪 ArbPulse\nTelegram connection test\nPAPER MODE');
});

test('a failed Telegram connection test is visible in safe notifier diagnostics', async () => {
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42',
    fetchImpl: async () => { throw new Error('network unavailable'); }
  });
  await assert.rejects(() => notifier.sendConnectionTest(), /network unavailable/);
  assert.ok(notifier.getStatus().lastAttemptAt);
  assert.match(notifier.getStatus().lastError, /network unavailable/);
  assert.doesNotMatch(notifier.getStatus().lastError, /token/);
});

test('a TEST candidate renders an amber PNG card from the same canonical values as its caption', async () => {
  const at = 1_000_000;
  const item = candidate(at, { status: 'UNVERIFIED_MAPPING', executableGuaranteedRoiPct: null });
  const svg = opportunityCardSvg(item, { alertType: TelegramAlertType.TEST, now: at }).toString();
  const caption = formatTelegramOpportunity(item, TelegramAlertType.TEST, at);
  for (const expected of ['Alpha', 'Beta', 'BETBOOM', '2.10', '0.468', '33.42', 'UNVERIFIED_MAPPING']) assert.match(svg, new RegExp(expected));
  for (const expected of ['Alpha', 'Beta', 'BetBoom', '2.1', '0.468', '33.42', 'UNVERIFIED_MAPPING']) assert.match(caption, new RegExp(expected));
  const metadata = await sharp(await renderOpportunityCard(item, { alertType: TelegramAlertType.TEST, now: at })).metadata();
  assert.equal(metadata.format, 'png');
  assert.equal(metadata.width, 1200);
  assert.equal(metadata.height, 800);
});

test('the same candidate does not alert on every scan', async () => {
  const { notifier, requests } = harness();
  const at = 1_000_000;

  assert.deepEqual(await notifier.notifyOpportunities([candidate(at)], at, { maxQuoteAgeMs: 15_000 }), ['ARB-1']);
  assert.equal(requests.length, 1);

  assert.deepEqual(await notifier.notifyOpportunities([candidate(at + 10_000)], at + 10_000, { maxQuoteAgeMs: 15_000 }), []);
  assert.deepEqual(await notifier.notifyOpportunities([candidate(at + 55_000)], at + 55_000, { maxQuoteAgeMs: 15_000 }), []);
  assert.equal(requests.length, 1);
});

test('an unchanged ROI stays quiet past the cooldown while a material change re-alerts', async () => {
  const { notifier, requests } = harness();
  const at = 1_000_000;

  await notifier.notifyOpportunities([candidate(at)], at, { maxQuoteAgeMs: 15_000 });
  assert.equal(requests.length, 1);

  // Cooldown elapsed but nothing material changed → still silent.
  assert.deepEqual(await notifier.notifyOpportunities([candidate(at + 61_000)], at + 61_000, { maxQuoteAgeMs: 15_000 }), []);
  assert.equal(requests.length, 1);

  // A material ROI movement is announced again once the cooldown has passed.
  const moved = candidate(at + 62_000, { executableGuaranteedRoiPct: 12.5, rawArbRoiPct: 12.5 });
  assert.deepEqual(await notifier.notifyOpportunities([moved], at + 62_000, { maxQuoteAgeMs: 15_000 }), ['ARB-1']);
  assert.equal(requests.length, 2);
});

test('a status change is announced immediately and with the blocked wording', async () => {
  const { notifier, requests } = harness();
  const at = 1_000_000;

  await notifier.notifyOpportunities([candidate(at)], at, { maxQuoteAgeMs: 15_000 });
  assert.equal(requests.length, 1);

  const blocked = candidate(at + 5_000, { status: 'UNVERIFIED_MAPPING', executableGuaranteedRoiPct: null });
  assert.deepEqual(await notifier.notifyOpportunities([blocked], at + 5_000, { maxQuoteAgeMs: 15_000 }), ['ARB-1']);
  assert.equal(requests.length, 2);

  assert.match(requests[1].url, /sendPhoto$/);
  const caption = requests[1].body.get('caption');
  assert.match(caption, /TEST CANDIDATE/);
  assert.match(caption, /ACTIONABLE: NO/);
  assert.match(caption, /BLOCKED: UNVERIFIED_MAPPING/);
  assert.match(caption, /Guaranteed ROI: UNVERIFIED/);
});

test('a candidate that disappears and returns after the reappearance window re-alerts', async () => {
  const { notifier, requests } = harness();
  const at = 1_000_000;

  await notifier.notifyOpportunities([candidate(at)], at, { maxQuoteAgeMs: 15_000 });
  assert.equal(requests.length, 1);

  // Vanishes, then returns inside the reappearance window → no duplicate.
  assert.deepEqual(await notifier.notifyOpportunities([], at + 10_000, { maxQuoteAgeMs: 15_000 }), []);
  assert.deepEqual(await notifier.notifyOpportunities([candidate(at + 20_000)], at + 20_000, { maxQuoteAgeMs: 15_000 }), []);
  assert.equal(requests.length, 1);

  // Vanishes again and only returns once the reappearance window has elapsed.
  assert.deepEqual(await notifier.notifyOpportunities([], at + 30_000, { maxQuoteAgeMs: 15_000 }), []);
  assert.deepEqual(await notifier.notifyOpportunities([candidate(at + 330_000)], at + 330_000, { maxQuoteAgeMs: 15_000 }), ['ARB-1']);
  assert.equal(requests.length, 2);
});

test('test candidate alerts can be toggled independently of verified alerts', async () => {
  const { notifier, requests } = harness({ testCandidateAlertsEnabled: false });
  const at = 1_000_000;
  const blocked = candidate(at, { status: 'UNVERIFIED_MAPPING', executableGuaranteedRoiPct: null });

  assert.deepEqual(await notifier.notifyOpportunities([blocked], at, { maxQuoteAgeMs: 15_000 }), []);
  assert.equal(requests.length, 0);

  notifier.setAlertPreferences({ testCandidatesEnabled: true });
  const next = candidate(at + 1_000, { status: 'UNVERIFIED_MAPPING', executableGuaranteedRoiPct: null });
  assert.deepEqual(await notifier.notifyOpportunities([next], at + 1_000, { maxQuoteAgeMs: 15_000 }), ['ARB-1']);
  assert.equal(requests.length, 1);
});

test('the default alert cooldown is at least 60 seconds', () => {
  assert.equal(new TelegramNotifier({ token: 'token', chatId: '42' }).cooldownMs, 60_000);
  assert.equal(new TelegramNotifier({ token: 'token', chatId: '42', cooldownMs: 5_000 }).cooldownMs, 60_000);
  assert.equal(new TelegramNotifier({ token: 'token', chatId: '42', cooldownMs: 120_000 }).cooldownMs, 120_000);
});
