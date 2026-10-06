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
      clientOrderId: false, reconciliationWithoutOrderId: false, blocker: REAL_PM_CANARY_BLOCKER })
  } });
  assert.deepEqual(adapter.capabilities(), {
    fak: true,
    accountReadiness: true,
    orderLookup: true,
    tradeLookup: true,
    clientOrderId: false,
    reconciliationReady: false,
    submissionSupported: false,
    blocker: REAL_PM_CANARY_BLOCKER
  });
  assert.equal(adapter.publicStatus().credentialsReady, false);
});

test('adapter readiness exposes booleans only and rejects incomplete tickets', async () => {
  let accountCalls = 0;
  const adapter = new RealPolymarketCanaryAdapter({ trader: {
    getCapabilities: () => ({ marketBuyFak: true, balanceAllowance: true, orderLookup: true, tradeLookup: true, reconciliationWithoutOrderId: true }),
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
