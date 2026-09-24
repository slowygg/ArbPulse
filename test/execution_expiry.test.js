import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionEngine } from '../execution/engine.js';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';

function createHarness() {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const [opportunity] = repository.syncOpportunities([{
    matchKey: 'mock|fixture|market|MATCH_WINNER',
    eventId: 'fixture',
    marketId: 'market',
    status: 'EXECUTABLE',
    startsAt: '2030-01-01T00:00:00.000Z',
    observedTimestamps: { bookmaker: 900, polymarket: 900 },
    bookmaker: { name: 'Mock', outcome: 'Alpha', odds: 1.9, url: 'https://bookmaker.example/event' },
    bookmakerStakeRub: 4_000,
    polymarket: { outcome: 'Bravo', tokenId: 'token-1' },
    polymarketShares: 95,
    polymarketCostUsdc: 40,
    polymarketCostRub: 3_200,
    maxConsumedPrice: 0.43,
    vwap: 0.421,
    executableEdge: 0.04,
    potentialProfitRub: 300,
    deployedRub: 7_200,
    quoteAgeMs: 50
  }], 1_000);
  const detector = {
    revalidate: async (id) => id === opportunity.id ? repository.getOpportunity(id) : null
  };
  const settings = { paperMode: true, liveTradingEnabled: false, maxConcurrentExecutions: 1, executionPlanTtlMs: 50, bankRub: 100_000, maxBankPerOpportunityRub: 10_000, maxSingleOrderRub: 10_000 };
  let now = 1_000;
  const engine = new ExecutionEngine({ detector, repository, getSettings: () => settings, now: () => now });
  return { database, engine, opportunity, repository, detector, settings, setNow: (value) => { now = value; } };
}

test('expired READY plans release the concurrent execution slot', async () => {
  const harness = createHarness();
  const first = await harness.engine.prepare(harness.opportunity.id);
  harness.setNow(1_100);

  const second = await harness.engine.prepare(harness.opportunity.id);

  assert.equal(harness.repository.getExecution(first.id).status, 'EXPIRED');
  assert.equal(second.status, 'READY');
  harness.database.close();
});

test('an expired plan cannot be confirmed', async () => {
  const harness = createHarness();
  const plan = await harness.engine.prepare(harness.opportunity.id);
  harness.setNow(1_051);

  const result = await harness.engine.confirm(plan.id);

  assert.equal(result.status, 'EXPIRED');
  assert.match(result.error, /expired/i);
  harness.database.close();
});

test('a plan that expires during fresh price lookup never starts execution', async () => {
  const harness = createHarness();
  const plan = await harness.engine.prepare(harness.opportunity.id);
  harness.detector.revalidate = async () => { harness.setNow(1_051); return harness.opportunity; };
  assert.equal((await harness.engine.confirm(plan.id)).status, 'EXPIRED');
  assert.equal(harness.repository.getExecution(plan.id).filledAmountRub, 0);
  harness.database.close();
});

test('concurrent confirmations revalidate and execute only once', async () => {
  const harness = createHarness();
  const plan = await harness.engine.prepare(harness.opportunity.id);
  let resolveRead;
  let reads = 0;
  harness.detector.revalidate = () => { reads += 1; return new Promise((resolve) => { resolveRead = resolve; }); };
  const first = harness.engine.confirm(plan.id);
  const second = await harness.engine.confirm(plan.id);
  assert.equal(second.error, 'CONFIRM_IN_PROGRESS');
  resolveRead(harness.opportunity);
  assert.equal((await first).status, 'PARTIALLY_FILLED');
  assert.equal(reads, 1);
  assert.equal((await harness.engine.confirm(plan.id)).error, 'INVALID_STATE');
  harness.database.close();
});

test('provider failures reject preflight and do not fall back to the old opportunity', async () => {
  const harness = createHarness();
  const plan = await harness.engine.prepare(harness.opportunity.id);
  harness.detector.revalidate = async () => { throw new Error('quota exhausted'); };
  assert.equal((await harness.engine.confirm(plan.id)).status, 'PREFLIGHT_FAILED');
  assert.equal(harness.repository.getExecution(plan.id).filledAmountRub, 0);
  assert.equal((await harness.engine.prepare(harness.opportunity.id)).error, 'FRESH_DATA_UNAVAILABLE');
  harness.database.close();
});

test('a paper plan cannot become a live order after a settings change', async () => {
  const harness = createHarness();
  const plan = await harness.engine.prepare(harness.opportunity.id);
  harness.settings.paperMode = false;
  harness.settings.liveTradingEnabled = true;
  const result = await harness.engine.confirm(plan.id);
  assert.equal(result.status, 'PREFLIGHT_FAILED');
  assert.ok(result.preflight.failureCodes.includes('MODE_UNCHANGED'));
  harness.database.close();
});

test('price refresh cannot silently increase the approved budget', async () => {
  const harness = createHarness();
  const plan = await harness.engine.prepare(harness.opportunity.id);
  harness.detector.revalidate = async () => ({ ...harness.opportunity, deployedRub: 8_000, polymarketCostUsdc: 50 });
  const result = await harness.engine.confirm(plan.id);
  assert.equal(result.status, 'PREFLIGHT_FAILED');
  assert.ok(result.preflight.failureCodes.includes('APPROVED_SPEND'));
  harness.database.close();
});

test('risk checks include active plans beyond the latest 50 history records', async () => {
  const harness = createHarness();
  const plan = await harness.engine.prepare(harness.opportunity.id);
  for (let index = 0; index < 55; index += 1) {
    harness.repository.createExecution({ ...plan, id: `finished-${index}`, status: 'FILLED', createdAt: 2_000 + index });
  }
  assert.equal(harness.repository.listExecutions().some((item) => item.id === plan.id), false);
  assert.equal((await harness.engine.prepare(harness.opportunity.id)).error, 'ALREADY_PREPARED');
  harness.database.close();
});
