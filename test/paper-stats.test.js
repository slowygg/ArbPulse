import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';
import { PAPER_STATS_RESET_KEY, calculatePaperStats, readPaperStatsResetAt, resetPaperStats } from '../app/paper-stats.js';

const executions = () => [
  { paperMode: true, status: 'FILLED', createdAt: 1_000, realizedPnlRub: 250 },
  { paperMode: true, status: 'FILLED', createdAt: 2_000, realizedPnlRub: -100 },
  { paperMode: true, status: 'FILLED', createdAt: 3_000, realizedPnlRub: 0 },
  { paperMode: false, status: 'FILLED', createdAt: 4_000, realizedPnlRub: 9_999 },
  { paperMode: true, status: 'READY', createdAt: 5_000, realizedPnlRub: 4_000 }
];

function seedExecution(repository, { id, createdAt, realizedPnlRub }) {
  repository.createExecution({
    id,
    opportunityId: `ARB-${id}`,
    createdAt,
    expiresAt: createdAt + 60_000,
    status: 'READY',
    plannedAmountRub: 500,
    paperMode: true,
    realizedPnlRub: 0
  });
  repository.updateExecution(id, { status: 'FILLED', filledAmountRub: 500, realizedPnlRub });
}

test('PAPER statistics count only filled paper executions', () => {
  const stats = calculatePaperStats(executions(), 0);
  assert.equal(stats.paperPnlRub, 150);
  assert.equal(stats.paperFills, 3);
  assert.equal(stats.paperWins, 1);
  assert.equal(stats.paperLosses, 1);
  assert.equal(stats.paperStatsResetAt, null);
});

test('PAPER stats reset zeroes P&L while the observation history stays intact', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  seedExecution(repository, { id: 'EXEC-OLD', createdAt: 1_000, realizedPnlRub: 250 });
  seedExecution(repository, { id: 'EXEC-NEW', createdAt: 9_000, realizedPnlRub: -40 });

  assert.equal(calculatePaperStats(repository.listExecutions(), 0).paperPnlRub, 210);
  assert.equal(repository.listExecutions().length, 2);

  const resetAt = resetPaperStats(repository, 10_000);
  assert.equal(resetAt, 10_000);

  const reset = calculatePaperStats(repository.listExecutions(), readPaperStatsResetAt(repository));
  assert.equal(reset.paperPnlRub, 0);
  assert.equal(reset.paperFills, 0);
  assert.equal(reset.paperWins, 0);
  assert.equal(reset.paperLosses, 0);
  assert.equal(reset.paperStatsResetAt, 10_000);

  // History must never be deleted by a statistics reset.
  const history = repository.listExecutions();
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((item) => item.id).sort(), ['EXEC-NEW', 'EXEC-OLD']);
  assert.equal(history.reduce((sum, item) => sum + (Number(item.realizedPnlRub) || 0), 0), 210);

  database.close();
});

test('the PAPER stats reset survives a reload through the repository preference', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  resetPaperStats(repository, 7_000);

  // A fresh repository instance over the same storage models a server restart.
  const reloaded = new Repository(database);
  assert.equal(readPaperStatsResetAt(reloaded), 7_000);
  assert.equal(reloaded.getPreference(PAPER_STATS_RESET_KEY), 7_000);
  assert.equal(calculatePaperStats(executions(), readPaperStatsResetAt(reloaded)).paperPnlRub, 0);

  database.close();
});

test('a PAPER stats reset never touches the bank, Telegram or provider configuration', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  repository.setPreference('runtime_settings', { bankRub: 5_000, minExecutableEdge: 0.02 });
  repository.setPreference('telegram_alerts', { enabled: true, minEdge: 0.05, bookmakers: ['BetBoom'], disciplines: ['cs2'] });
  repository.setPreference('api_sport_config', { bookmakers: ['betboom', 'melbet'], apiKeyConfigured: true });
  repository.setPreference('fx_cbr_usd_rub', { rate: 81.5, fetchedAt: 6_000, updatedAt: 6_000 });

  resetPaperStats(repository, 8_000);

  assert.deepEqual(repository.getPreference('runtime_settings'), { bankRub: 5_000, minExecutableEdge: 0.02 });
  assert.deepEqual(repository.getPreference('telegram_alerts'), { enabled: true, minEdge: 0.05, bookmakers: ['BetBoom'], disciplines: ['cs2'] });
  assert.deepEqual(repository.getPreference('api_sport_config'), { bookmakers: ['betboom', 'melbet'], apiKeyConfigured: true });
  assert.deepEqual(repository.getPreference('fx_cbr_usd_rub'), { rate: 81.5, fetchedAt: 6_000, updatedAt: 6_000 });
  assert.equal(readPaperStatsResetAt(repository), 8_000);

  database.close();
});

test('an invalid PAPER stats reset timestamp is rejected', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  assert.throws(() => resetPaperStats(repository, 0), /Invalid PAPER stats reset timestamp/);
  assert.throws(() => resetPaperStats(repository, Number.NaN), /Invalid PAPER stats reset timestamp/);
  assert.throws(() => resetPaperStats(repository, -1), /Invalid PAPER stats reset timestamp/);
  assert.equal(readPaperStatsResetAt(repository), 0);
  database.close();
});
