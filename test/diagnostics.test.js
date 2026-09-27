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

const melbetQuote = (overrides = {}) => ({
  ...bookmakerEvent,
  id: 'melbet-winner',
  bookmakerName: 'MelBet',
  outcome: 'Alpha',
  odds: 1.8,
  market: 'match winner',
  ...overrides
});

const melbetReason = (bookmakerQuotes = []) => buildDiagnostics({
  bookmakerEvents: [bookmakerEvent],
  orderbooks: [orderbook],
  bookmakerQuotes,
  now: 1_000
}).find((item) => item.bookmaker === 'MelBet').reasonCode;

test('diagnostics classify reference-only winner quotes separately', () => {
  assert.equal(melbetReason([melbetQuote({ referenceOnly: true })]), 'REFERENCE_ONLY_ODDS');
});

test('diagnostics classify mapping-only winner quotes separately', () => {
  assert.equal(melbetReason([melbetQuote({ mappingOnly: true })]), 'REFERENCE_ONLY_ODDS');
});

test('diagnostics retain NO_WINNER_MARKET when no winner quote exists', () => {
  assert.equal(melbetReason([]), 'NO_WINNER_MARKET');
});

test('diagnostics do not reject an actionable winner quote as missing or reference-only', () => {
  const reason = melbetReason([melbetQuote()]);
  assert.notEqual(reason, 'NO_WINNER_MARKET');
  assert.notEqual(reason, 'REFERENCE_ONLY_ODDS');
});

test('diagnostics retain NO_BOOKMAKER_ODDS when the provider reports no odds', () => {
  const diagnostics = buildDiagnostics({ bookmakerEvents: [bookmakerEvent], orderbooks: [orderbook], now: 1_000 });
  assert.equal(diagnostics.find((item) => item.bookmaker === 'BetBoom').reasonCode, 'NO_BOOKMAKER_ODDS');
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
