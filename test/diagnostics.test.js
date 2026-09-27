import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDiagnostics } from '../opportunities/detector.js';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';

const startsAt = '2026-09-24T12:00:00.000Z';
const bookmakerEvent = {
  id: 'api-sport:42',
  sourceName: 'API-Sport',
  sport: 'esports',
  league: 'CS2 Test League',
  homeTeam: 'Alpha',
  awayTeam: 'Bravo',
  startsAt,
  bookmakers: ['BetBoom', 'MelBet'],
  oddsAvailable: { BetBoom: false, MelBet: true },
  winnerMarketAvailable: { BetBoom: false, MelBet: false }
};
const orderbook = {
  id: 'polymarket:42:alpha',
  sport: 'esports',
  league: 'CS2',
  homeTeam: 'Bravo',
  awayTeam: 'Alpha',
  startsAt,
  market: 'match winner',
  outcome: 'Alpha'
};

test('diagnostics distinguish missing bookmaker odds from a missing winner market', () => {
  const diagnostics = buildDiagnostics({
    bookmakerEvents: [bookmakerEvent],
    orderbooks: [orderbook],
    bookmakerQuotes: [{
      ...bookmakerEvent,
      id: 'mapping-reference',
      bookmakerName: 'MelBet',
      outcome: 'Alpha',
      odds: 1.8,
      market: 'match winner',
      referenceOnly: true,
      mappingOnly: true
    }],
    now: 1_000
  });

  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics.find((item) => item.bookmaker === 'BetBoom').reasonCode, 'NO_BOOKMAKER_ODDS');
  assert.equal(diagnostics.find((item) => item.bookmaker === 'MelBet').reasonCode, 'NO_WINNER_MARKET');
  assert.ok(diagnostics.every((item) => item.status === 'BLOCKED'));
});

test('diagnostic journal keeps first seen time and increments its check counter', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const [diagnostic] = buildDiagnostics({ bookmakerEvents: [bookmakerEvent], orderbooks: [orderbook], now: 1_000 });

  repository.syncDiagnostics([diagnostic], 1_000);
  repository.syncDiagnostics([{ ...diagnostic, reason: 'Обновлённая причина', checkedAt: 2_000 }], 2_000);
  const [saved] = repository.listDiagnostics();

  assert.equal(saved.firstSeen, 1_000);
  assert.equal(saved.lastSeen, 2_000);
  assert.equal(saved.checkCount, 2);
  assert.equal(saved.reason, 'Обновлённая причина');
  database.close();
});
