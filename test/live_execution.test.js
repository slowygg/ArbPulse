import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionEngine } from '../execution/engine.js';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';

test('live confirmation revalidates and submits only the Polymarket leg', async () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const [opportunity] = repository.syncOpportunities([{
    matchKey: 'pinnacle|fixture|token|MATCH_WINNER', eventId: 'fixture', marketId: 'token', status: 'EXECUTABLE',
    startsAt: '2030-01-01T00:00:00.000Z', sourceMode: 'live',
    observedTimestamps: { bookmaker: Date.now(), polymarket: Date.now() },
    bookmaker: { name: 'Pinnacle', outcome: 'Alpha', odds: 1.9, url: 'https://pinnacle.example/event', verification: { status: 'VERIFIED', verified: true } },
    bookmakerStakeRub: 4_000,
    polymarket: { outcome: 'Bravo', tokenId: 'token-1' },
    polymarketShares: 95, polymarketCostUsdc: 40, polymarketCostRub: 3_200,
    maxConsumedPrice: 0.43, vwap: 0.421, executableEdge: 0.04,
    potentialProfitRub: 300, deployedRub: 7_200, quoteAgeMs: 50
  }], 1_000);
  const detector = {
    revalidate: async (id) => id === opportunity.id ? repository.getOpportunity(id) : null
  };
  let request;
  const trader = {
    isConfigured: () => true,
    placeMarketBuy: async (payload) => {
      request = payload;
      return { ok: true, status: 'matched', orderId: 'order-1', tradeIds: ['trade-1'] };
    }
  };
  const settings = { paperMode: false, liveTradingEnabled: true, maxConcurrentExecutions: 2, executionPlanTtlMs: 15_000, bankRub: 100_000, maxBankPerOpportunityRub: 10_000, maxSingleOrderRub: 10_000 };
  const engine = new ExecutionEngine({ detector, repository, getSettings: () => settings, polymarketTrader: trader });

  const plan = await engine.prepare(opportunity.id);
  const result = await engine.confirm(plan.id);

  assert.deepEqual(request, { tokenId: 'token-1', amountUsdc: 40, maxPrice: 0.43 });
  assert.equal(result.status, 'POLYMARKET_MATCHED');
  assert.equal(result.bookmakerStatus, 'ACTION_REQUIRED');
  assert.equal(result.polymarketOrder.orderId, 'order-1');
  assert.equal(result.preflight.passed, true);
  database.close();
});
