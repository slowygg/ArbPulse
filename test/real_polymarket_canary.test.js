import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanaryIntentStore } from '../execution/canary_intent_store.js';
import { REAL_PM_CANARY_BLOCKER, RealPolymarketCanaryAdapter, normalizePlacement } from '../execution/real_polymarket_canary.js';

test('production adapter remains blocked without reliable reconciliation after an ambiguous submit', () => {
  const adapter = new RealPolymarketCanaryAdapter({ trader: {
    getCapabilities: () => ({ marketBuyFak: true, balanceAllowance: true, orderLookup: true, tradeLookup: true,
      clientOrderId: false, preSubmitOrderHash: false, reconciliationWithoutOrderId: false, blocker: REAL_PM_CANARY_BLOCKER })
  } });
  assert.deepEqual(adapter.capabilities(), {
    fak: true,
    accountReadiness: true,
    orderLookup: true,
    tradeLookup: true,
    clientOrderId: false,
    preSubmitOrderHash: false,
    reconciliationReady: false,
    submissionSupported: false,
    blocker: REAL_PM_CANARY_BLOCKER
  });
  assert.equal(adapter.publicStatus().credentialsReady, false);
});

test('real adapter requires a last pre-POST guard and treats its rejection as known no-submit', async () => {
  let posts = 0;
  const trader = {
    getCapabilities: () => ({ marketBuyFak: true, balanceAllowance: true, orderLookup: true, tradeLookup: true,
      preSubmitOrderHash: true, reconciliationWithoutOrderId: true }),
    submitPreparedMarketBuy: async (_prepared, { beforePost }) => {
      const check = beforePost();
      if (!check.pass) throw Object.assign(new Error(check.reason), { postAttempted: false });
      posts++;
      return { ok: true, orderId: `0x${'11'.repeat(32)}` };
    }
  };
  const adapter = new RealPolymarketCanaryAdapter({ trader });
  const intent = { signedOrder: { signature: '0xsigned' }, orderHashPayload: { domain: {} }, preSubmitOrderHash: `0x${'11'.repeat(32)}` };
  const ticket = { tokenId: 'token-1', requestedShares: 5, maxPrice: 0.5, maxSpendUsd: 2.5 };
  assert.equal((await adapter.submit({ intent, ticket })).status, 'NOT_SUBMITTED');
  const blocked = await adapter.submit({ intent, ticket, beforePost: () => ({ pass: false, reason: 'TICKET_EXPIRED' }) });
  assert.equal(blocked.status, 'NOT_SUBMITTED');
  assert.equal(blocked.reason, 'TICKET_EXPIRED');
  assert.equal(posts, 0);
});

test('adapter readiness exposes booleans only and rejects incomplete tickets', async () => {
  let accountCalls = 0;
  const adapter = new RealPolymarketCanaryAdapter({ trader: {
    getCapabilities: () => ({ marketBuyFak: true, balanceAllowance: true, orderLookup: true, tradeLookup: true, preSubmitOrderHash: true, reconciliationWithoutOrderId: true }),
    getAccountReadiness: async () => { accountCalls++; return { credentialsReady: true, walletReady: true, balanceReady: true, allowanceReady: true, accountIdentityReady: true }; }
  } });
  assert.equal((await adapter.readiness({ tokenId: null })).blocker, 'INVALID_PM_TICKET');
  const status = await adapter.readiness({ tokenId: 'token-1', requestedShares: 5, maxPrice: 0.5, maxSpendUsd: 2.5 });
  assert.equal(status.ready, true);
  assert.equal(accountCalls, 1);
  assert.equal(Object.hasOwn(status, 'balance'), false);
  assert.equal(Object.hasOwn(status, 'allowances'), false);
});

test('placement normalization distinguishes full fill, partial fill, rejection, and unknown', () => {
  const full = normalizePlacement({ ok: true, status: 'matched', orderId: 'o1', makingAmount: '2.5', takingAmount: '5', tradeIds: ['t1'] }, { requestedShares: 5, at: 1 });
  assert.equal(full.status, 'FILLED');
  assert.equal(full.averageFillPrice, 0.5);
  const partial = normalizePlacement({ ok: true, status: 'matched', orderId: 'o2', makingAmount: '1', takingAmount: '2' }, { requestedShares: 5, at: 2 });
  assert.equal(partial.status, 'PARTIAL');
  assert.equal(partial.remainingShares, 3);
  const rejected = normalizePlacement({ ok: false, code: 'NO_MATCH' }, { requestedShares: 5, at: 3 });
  assert.equal(rejected.status, 'REJECTED');
  const unknown = normalizePlacement({ ok: true, status: 'live', orderId: 'o4' }, { requestedShares: 5, at: 4 });
  assert.equal(unknown.status, 'UNKNOWN');
});

test('placement normalization preserves over-cap provider evidence for controller validation', () => {
  const result = normalizePlacement({ ok: true, status: 'matched', orderId: 'o1', makingAmount: '9', takingAmount: '5' },
    { requestedShares: 5, maxSpendUsd: 2.5, at: 1 });
  assert.equal(result.actualSpendUsd, 9);
  assert.equal(result.averageFillPrice, 1.8);
});

test('adapter prepares once and submits the exact durable signed order by pre-submit hash', async () => {
  const hash = `0x${'12'.repeat(32)}`;
  const prepared = { preSubmitOrderHash: hash, tokenId: 'token-1', expectedShares: 5,
    signedOrder: { salt: '1', signature: '0xsig' }, orderHashPayload: { domain: {}, types: {}, primaryType: 'Order', message: {} } };
  let submitted;
  const trader = {
    getCapabilities: () => ({ marketBuyFak: true, balanceAllowance: true, orderLookup: true, tradeLookup: true,
      preSubmitOrderHash: true, reconciliationWithoutOrderId: true }),
    prepareMarketBuy: async () => prepared,
    submitPreparedMarketBuy: async (value) => { submitted = value; return { ok: true, status: 'matched', orderId: hash, makingAmount: '2.5', takingAmount: '5' }; },
    lookupOrder: async (orderId) => ({ id: orderId, status: 'matched', sizeMatched: '5', price: '0.5' }),
    lookupOrderTrades: async () => [{ id: 'trade-1', assetId: 'token-1', size: '5', price: '0.5', takerOrderId: hash }]
  };
  const adapter = new RealPolymarketCanaryAdapter({ trader });
  const ticket = { tokenId: 'token-1', requestedShares: 5, maxPrice: 0.5, maxSpendUsd: 2.5 };
  assert.deepEqual(await adapter.prepare({ ticket }), prepared);
  const result = await adapter.submit({ ticket, intent: prepared, beforePost: () => ({ pass: true }) });
  assert.equal(result.status, 'FILLED');
  assert.equal(result.orderId, hash);
  assert.deepEqual(submitted.signedOrder, prepared.signedOrder);
});

test('bounded reconciliation finds fills by pre-submit hash even when order lookup is not found', async () => {
  const hash = `0x${'34'.repeat(32)}`;
  let orderReads = 0;
  let tradeReads = 0;
  const adapter = new RealPolymarketCanaryAdapter({
    reconciliationAttempts: 2, reconciliationDelayMs: 0, delay: async () => {},
    trader: {
      lookupOrder: async () => { orderReads++; throw new Error('404 order not found'); },
      lookupOrderTrades: async () => { tradeReads++; return tradeReads === 1 ? [] : [{ id: 'trade-1', size: '5', price: '0.5', takerOrderId: hash }]; }
    }
  });
  const result = await adapter.reconcile({ preSubmitOrderHash: hash, tokenId: 'token-1', expectedShares: 5 });
  assert.equal(result.status, 'FILLED');
  assert.equal(result.reconciliationStatus, 'FOUND_FILLED');
  assert.equal(orderReads, 2);
  assert.equal(tradeReads, 2);
});

test('bounded reconciliation returns explicit NOT_FOUND and never submits', async () => {
  const hash = `0x${'56'.repeat(32)}`;
  let reads = 0;
  const adapter = new RealPolymarketCanaryAdapter({
    reconciliationAttempts: 2, reconciliationDelayMs: 0, delay: async () => {},
    trader: {
      lookupOrder: async () => { reads++; throw new Error('404 order not found'); },
      lookupOrderTrades: async () => []
    }
  });
  const result = await adapter.reconcile({ preSubmitOrderHash: hash, tokenId: 'token-1', expectedShares: 5 });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.reconciliationStatus, 'NOT_FOUND');
  assert.equal(reads, 2);
});

test('reconciliation distinguishes FAK partial fill and terminal zero-fill rejection', async () => {
  const hash = `0x${'78'.repeat(32)}`;
  const partial = new RealPolymarketCanaryAdapter({ trader: {
    lookupOrder: async () => ({ id: hash, status: 'canceled', sizeMatched: '2', price: '0.5' }),
    lookupOrderTrades: async () => [{ id: 't-partial', size: '2', price: '0.5', takerOrderId: hash }]
  } });
  const partialResult = await partial.reconcile({ preSubmitOrderHash: hash, expectedShares: 5, tokenId: 'token-1' });
  assert.equal(partialResult.status, 'PARTIAL');
  assert.equal(partialResult.reconciliationStatus, 'FOUND_PARTIAL');
  assert.equal(partialResult.remainingShares, 3);

  const rejected = new RealPolymarketCanaryAdapter({ trader: {
    lookupOrder: async () => ({ id: hash, status: 'canceled', sizeMatched: '0', price: '0.5' }),
    lookupOrderTrades: async () => []
  } });
  const rejectedResult = await rejected.reconcile({ preSubmitOrderHash: hash, expectedShares: 5, tokenId: 'token-1' });
  assert.equal(rejectedResult.status, 'REJECTED');
  assert.equal(rejectedResult.reconciliationStatus, 'FOUND_REJECTED');
  assert.equal(rejectedResult.filledShares, 0);
});

test('reconciliation fails closed on mismatched order or trade identity', async () => {
  const hash = `0x${'89'.repeat(32)}`;
  const wrongOrder = new RealPolymarketCanaryAdapter({ trader: {
    lookupOrder: async () => ({ id: `0x${'90'.repeat(32)}`, status: 'matched', sizeMatched: '5' }),
    lookupOrderTrades: async () => []
  } });
  assert.equal((await wrongOrder.reconcile({ preSubmitOrderHash: hash, expectedShares: 5, tokenId: 'token-1' })).status, 'VIOLATION');

  const wrongTrade = new RealPolymarketCanaryAdapter({ trader: {
    lookupOrder: async () => { throw new Error('404 order not found'); },
    lookupOrderTrades: async () => [{ id: 'trade-1', assetId: 'other-token', size: '5', price: '0.5', takerOrderId: hash }]
  } });
  assert.equal((await wrongTrade.reconcile({ preSubmitOrderHash: hash, expectedShares: 5, tokenId: 'token-1' })).status, 'VIOLATION');
});

test('a full-looking HTTP POST response is not accepted without read-only fill confirmation', async () => {
  const hash = `0x${'ab'.repeat(32)}`;
  const intent = { preSubmitOrderHash: hash, tokenId: 'token-1', expectedShares: 5,
    signedOrder: { salt: '1', signature: '0xsig' }, orderHashPayload: { domain: {}, types: {}, primaryType: 'Order', message: {} } };
  let posts = 0;
  const adapter = new RealPolymarketCanaryAdapter({ reconciliationAttempts: 1, trader: {
    getCapabilities: () => ({ marketBuyFak: true, balanceAllowance: true, orderLookup: true, tradeLookup: true,
      preSubmitOrderHash: true, reconciliationWithoutOrderId: true }),
    submitPreparedMarketBuy: async () => { posts++; return { ok: true, status: 'matched', orderId: hash, makingAmount: '2.5', takingAmount: '5' }; },
    lookupOrder: async () => { throw new Error('404 order not found'); },
    lookupOrderTrades: async () => []
  } });
  const result = await adapter.submit({ intent, ticket: { tokenId: 'token-1', requestedShares: 5, maxPrice: 0.5, maxSpendUsd: 2.5 }, beforePost: () => ({ pass: true }) });
  assert.equal(posts, 1);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.reconciliationStatus, 'NOT_FOUND');
});

test('durable intent store is append-only, deduplicated, and restart-safe', () => {
  const directory = mkdtempSync(join(tmpdir(), 'arbpulse-intent-store-'));
  const file = join(directory, 'intents.jsonl');
  try {
    const store = new CanaryIntentStore({ file, now: () => 10 });
    const base = { intentId: 'i1', canaryId: 'c1', ticketId: 't1', tokenId: 'token-1' };
    assert.equal(store.create(base).created, true);
    assert.equal(store.create({ ...base, intentId: 'i2' }).created, false);
    store.update('i1', { status: 'UNKNOWN', orderId: null });
    assert.equal(readFileSync(file, 'utf8').trim().split(/\r?\n/).length, 2);
    const restarted = new CanaryIntentStore({ file });
    assert.equal(restarted.find('c1', 't1').intentId, 'i1');
    assert.equal(restarted.unresolved().length, 1);
    restarted.update('i1', { status: 'REJECTED' });
    assert.equal(restarted.unresolved().length, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('malformed durable ledger fails closed instead of authorizing another submit', () => {
  const directory = mkdtempSync(join(tmpdir(), 'arbpulse-intent-store-'));
  const file = join(directory, 'intents.jsonl');
  try {
    writeFileSync(file, '{broken-json\n');
    const store = new CanaryIntentStore({ file });
    assert.equal(store.status().available, false);
    assert.equal(store.status().blocker, 'MALFORMED_INTENT_LEDGER');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
