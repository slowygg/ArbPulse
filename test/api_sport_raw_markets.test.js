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
    betboom: board('BetBoom', [{ id: 'm1', name: { en: 'Result' }, stakeKeys: ['p1', 'p2'], stakes: [{ id: 's1', key: 'p1', name: 'Alpha', participantId: 11, participantName: 'Alpha', teamId: 1, teamName: 'Alpha', factor: 2.1, token: 'secret' }, { id: 's2', key: 'p2', name: 'Beta', participantId: 22, participantName: 'Beta', teamId: 2, teamName: 'Beta', factor: 1.8 }] }]),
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
  assert.deepEqual(sample.markets[0].stakeKeys, ['p1', 'p2']);
  assert.equal(sample.markets[0].stakes[0].sourceKey, '0');
  assert.equal(sample.markets[0].stakes[0].participantId, 11);
  assert.equal(sample.markets[0].stakes[0].teamName, 'Alpha');
  assert.equal('participantId' in sample.markets[0].stakes[0], true);
  const absent = sanitizeApiSportRawMarketSample(match, 'marathon', { event: { sport: 'esports', discipline: 'cs2', phase: 'prematch', homeTeam: 'Alpha', awayTeam: 'Beta' } });
  assert.equal('participantId' in absent.markets[0].stakes[0], false);
  assert.equal(sample.markets[0].stakes[0].teamId, 1);
  assert.equal(sample.markets[0].stakes[0].factor, 2.1);
  assert.equal('apiKey' in sample, false);
  assert.equal('authorization' in sample, false);
  assert.equal('token' in sample.markets[0].stakes[0], false);
});

test('raw market sanitizer preserves original object keys', () => {
  const objectShape = structuredClone(match);
  objectShape.oddsBk.betboom.markets = {
    result_market: { id: 'm-object', stakeKeys: ['homewin', 'awaywin'], stakes: {
      home_choice: { key: 'homewin', participantId: 101, participantName: 'Alpha', factor: 2 },
      away_choice: { key: 'awaywin', participantId: 202, participantName: 'Beta', factor: 1.8 }
    } }
  };
  const sample = sanitizeApiSportRawMarketSample(objectShape, 'betboom');
  assert.equal(sample.markets[0].sourceKey, 'result_market');
  assert.equal(sample.markets[0].stakes[0].sourceKey, 'home_choice');
  assert.equal(sample.markets[0].stakes[1].sourceKey, 'away_choice');
});

test('capture keeps bookmaker-specific bounded sample counts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'arbpulse-raw-many-'));
  const capture = new ApiSportRawMarketCapture({ directory });
  for (let id = 1; id <= 9; id += 1) {
    const candidate = { ...match, id, oddsBk: { betboom: match.oddsBk.betboom, marathon: match.oddsBk.marathon, melbet: match.oddsBk.melbet } };
    await capture.captureMatch(candidate, { event: { sport: 'esports', discipline: 'cs2', phase: 'prematch', homeTeam: 'Alpha', awayTeam: 'Beta' } });
  }
  await capture.flush();
  const status = capture.status();
  assert.equal(status.sampleCounts.betboom, 5);
  assert.equal(status.sampleCounts.marathon, 3);
  assert.equal(status.sampleCounts.control, 2);
  await rm(directory, { recursive: true, force: true });
});

test('capture is bounded and write-once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'arbpulse-raw-'));
  const capture = new ApiSportRawMarketCapture({ directory, maxMarkets: 1, maxOutcomes: 1 });
  await capture.captureMatch(match, { event: { sport: 'esports', discipline: 'cs2', phase: 'prematch', homeTeam: 'Alpha', awayTeam: 'Beta' } });
  await capture.captureMatch(match, { event: { sport: 'esports', discipline: 'cs2', phase: 'prematch', homeTeam: 'Alpha', awayTeam: 'Beta' } });
  await capture.flush();
  const status = capture.status();
  assert.equal(status.sampleCounts.betboom, 1);
  assert.equal(status.sampleCounts.marathon, 1);
  assert.equal(status.sampleCounts.control, 2);
  const saved = JSON.parse(await readFile(join(directory, 'betboom-42.json'), 'utf8'));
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
