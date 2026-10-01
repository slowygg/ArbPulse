import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ApiSportRawMarketCapture, sanitizeApiSportRawMarketSample } from '../diagnostics/api_sport_raw_markets.js';
import { mapApiSportWinnerQuotes } from '../connectors/bookmakers/api_sport.js';

const board = (name, markets = []) => ({
  isBettingActive: true,
  updatedAt: 1234,
  markets,
  apiKey: 'must-not-be-kept'
});
const match = {
  id: 42,
  sport: { name: 'esports' },
  category: { name: 'CS2' },
  tournament: { name: 'Test League' },
  startTimestamp: Date.parse('2026-10-02T12:00:00.000Z'),
  status: 'notstarted',
  homeTeam: { name: 'Alpha' },
  awayTeam: { name: 'Beta' },
  oddsBk: {
    betboom: board('BetBoom', [{ id: 'm1', name: { en: 'Result' }, stakeKeys: ['p1', 'p2'], stakes: [{ id: 's1', key: 'p1', name: 'Alpha', teamId: 1, factor: 2.1, token: 'secret' }, { id: 's2', key: 'p2', name: 'Beta', teamId: 2, factor: 1.8 }] }]),
    marathon: board('Marathon', [{ id: 'm2', title: 'Map 1 Winner', oddsStage: 'map1', stakes: [{ key: 'w1', factor: 2 }, { key: 'w2', factor: 1.7 }] }]),
    melbet: board('MelBet', [{ id: 'm3', stakeKeys: ['w1', 'w2'], stakes: [{ key: 'w1', factor: 2 }, { key: 'w2', factor: 1.7 }] }]),
    pari: board('PARI', [{ id: 'm4', stakeKeys: ['w1', 'w2'], stakes: [{ key: 'w1', factor: 2 }, { key: 'w2', factor: 1.7 }] }])
  },
  authorization: 'Bearer secret'
};

test('raw market sanitizer keeps identity and excludes secrets', () => {
  const sample = sanitizeApiSportRawMarketSample(match, 'betboom', { event: { sport: 'esports', discipline: 'cs2', phase: 'prematch', homeTeam: 'Alpha', awayTeam: 'Beta' }, capturedAt: 999 });
  assert.equal(sample.providerEventId, 42);
  assert.equal(sample.bookmakerSlug, 'betboom');
  assert.equal(sample.markets[0].name, 'Result');
  assert.equal(sample.markets[0].stakes[0].teamId, 1);
  assert.equal(sample.markets[0].stakes[0].factor, 2.1);
  assert.equal('apiKey' in sample, false);
  assert.equal('authorization' in sample, false);
  assert.equal('token' in sample.markets[0].stakes[0], false);
});

test('capture is bounded, write-once and keeps one control sample', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'arbpulse-raw-'));
  const capture = new ApiSportRawMarketCapture({ directory, maxMarkets: 1, maxOutcomes: 1 });
  await capture.captureMatch(match, { event: { sport: 'esports', discipline: 'cs2', phase: 'prematch', homeTeam: 'Alpha', awayTeam: 'Beta' } });
  await capture.captureMatch(match, { event: { sport: 'esports', discipline: 'cs2', phase: 'prematch', homeTeam: 'Alpha', awayTeam: 'Beta' } });
  await capture.flush();
  const status = capture.status();
  assert.deepEqual(status.captured, ['betboom', 'control-melbet', 'marathon']);
  const saved = JSON.parse(await readFile(join(directory, 'betboom.json'), 'utf8'));
  assert.equal(saved.marketCount, 1);
  assert.equal(saved.markets[0].outcomeCount, 2);
  assert.equal(saved.markets[0].stakes.length, 1);
  await rm(directory, { recursive: true, force: true });
});

test('capture failure is isolated from normal quote parsing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arbpulse-raw-failure-'));
  const directory = `${root}\u0000invalid`;
  const capture = new ApiSportRawMarketCapture({ directory });
  await capture.captureMatch(match, { event: { sport: 'esports', discipline: 'cs2', phase: 'prematch', homeTeam: 'Alpha', awayTeam: 'Beta' } });
  await capture.flush();
  assert.ok(capture.status().failed >= 1);
  const quotes = mapApiSportWinnerQuotes(match, { bookmakers: ['melbet'] });
  assert.equal(quotes.length, 2);
  await rm(root, { recursive: true, force: true });
});
