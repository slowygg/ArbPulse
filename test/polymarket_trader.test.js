import test from 'node:test';
import assert from 'node:assert/strict';
import { hashTypedData } from 'viem';
import { PolymarketTrader } from '../execution/polymarket_trader.js';

const ORDER_TYPES = [
  { name: 'salt', type: 'uint256' }, { name: 'maker', type: 'address' }, { name: 'signer', type: 'address' },
  { name: 'tokenId', type: 'uint256' }, { name: 'makerAmount', type: 'uint256' }, { name: 'takerAmount', type: 'uint256' },
  { name: 'side', type: 'uint8' }, { name: 'signatureType', type: 'uint8' }, { name: 'timestamp', type: 'uint256' },
  { name: 'metadata', type: 'bytes32' }, { name: 'builder', type: 'bytes32' }
];

function preparedFixture({ version = '2', signatureType = 0, wrapper = false,
  exchange = '0x0000000000000000000000000000000000000002' } = {}) {
  const message = {
    salt: '7', maker: '0x0000000000000000000000000000000000000001', signer: '0x0000000000000000000000000000000000000001',
    tokenId: '42', makerAmount: '12345679', takerAmount: '28631050', side: 0, signatureType, timestamp: '1700000000',
    metadata: `0x${'00'.repeat(32)}`, builder: `0x${'00'.repeat(32)}`
  };
  const domain = { name: 'Polymarket CTF Exchange', version, chainId: 137, verifyingContract: exchange };
  const signingPayload = wrapper ? {
    domain, primaryType: 'TypedDataSign',
    types: { Order: ORDER_TYPES, TypedDataSign: [{ name: 'contents', type: 'Order' }] },
    message: { contents: message, name: 'DepositWallet', version: '1', chainId: 137,
      verifyingContract: message.signer, salt: `0x${'00'.repeat(32)}` }
  } : { domain, primaryType: 'Order', types: { Order: ORDER_TYPES }, message };
  const signedOrder = { ...message, side: 'BUY', orderType: 'FAK', signature: '0xsigned' };
  return { signedOrder, signingPayload, orderHashPayload: { domain, primaryType: 'Order', types: { Order: ORDER_TYPES }, message } };
}

function orderClient(prepared) {
  return { account: { wallet: prepared.signedOrder.maker, signer: prepared.signedOrder.signer },
    environment: { chainId: prepared.signingPayload.domain.chainId } };
}

test('Polymarket trader submits a protected fill-and-kill market buy', async () => {
  let clientOptions;
  let request;
  let posted;
  let builds = 0;
  const prepared = preparedFixture();
  const expectedHash = hashTypedData(prepared.orderHashPayload);
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key',
    wallet: '0xwallet',
    accountType: 'magic',
    apiKey: 'api-key',
    apiSecret: 'api-secret',
    apiPassphrase: 'passphrase',
    signerFactory: (value) => ({ signerFor: value }),
    marketOrderPreparer: async (_client, _signer, value) => { builds++; request = value; return prepared; },
    signedOrderPoster: async (_client, value) => { posted = value; return { ok: true, status: 'matched', orderId: expectedHash }; },
    clientFactory: async (options) => {
      clientOptions = options;
      return orderClient(prepared);
    }
  });

  const result = await trader.placeMarketBuy({ tokenId: '42', amountUsdc: 12.3456789, maxPrice: 0.4312 });

  assert.equal(result.status, 'matched');
  assert.equal(clientOptions.wallet, '0xwallet');
  assert.deepEqual(clientOptions.credentials, { apiKey: 'api-key', secret: 'api-secret', passphrase: 'passphrase' });
  assert.equal(result.orderId, expectedHash);
  assert.equal(builds, 1);
  assert.equal(request.assetId, '42');
  assert.equal(request.amount, '12.345679');
  assert.equal(request.maxSpend, '12.345679');
  assert.equal(request.maxPrice, '0.431200');
  assert.equal(String(request.orderType), 'FAK');
  assert.deepEqual(posted, prepared.signedOrder);
  assert.equal(trader.getStatus().configured, true);
  assert.equal(trader.getStatus().accountType, 'magic');
  assert.equal(trader.getStatus().initialized, true);
  assert.equal(JSON.stringify(trader.getStatus()).includes('test-private-key'), false);
  assert.equal(JSON.stringify({ result, posted }).includes('api-secret'), false);
});

test('Magic account requires its public proxy wallet address', async () => {
  const trader = new PolymarketTrader({ privateKey: 'test-private-key', accountType: 'magic' });
  assert.equal(trader.isConfigured(), false);
  assert.deepEqual(trader.getStatus().missing, ['POLYMARKET_WALLET']);
  await assert.rejects(trader.getClient(), /profile wallet address/i);
});

test('Polymarket trader refuses live orders without local credentials', async () => {
  const trader = new PolymarketTrader();
  await assert.rejects(
    trader.placeMarketBuy({ tokenId: 'token-1', amountUsdc: 10, maxPrice: 0.5 }),
    /not configured/i
  );
});

test('Polymarket account readiness validates exact account identity, balance, and all allowances', async () => {
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key',
    wallet: '0xProxy',
    accountType: 'magic',
    signerFactory: () => ({ address: '0xSigner' }),
    clientFactory: async () => ({
      account: { signer: '0xSigner', signerType: 'eoa', wallet: '0xProxy', walletType: 'proxy' }
    }),
    balanceAllowanceFetcher: async () => ({ balance: '125000000', allowances: { exchange: '120000000', negRisk: '110000000' } })
  });
  const ready = await trader.getAccountReadiness({ requiredSpendUsdc: 100 });
  assert.deepEqual(ready, {
    credentialsReady: true,
    walletReady: true,
    balanceReady: true,
    allowanceReady: true,
    accountIdentityReady: true,
    requiredSpendUsdc: 100
  });
  assert.equal(JSON.stringify(ready).includes('test-private-key'), false);
});

test('Polymarket account readiness fails closed for wrong wallet or insufficient allowance', async () => {
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key',
    wallet: '0xExpected',
    accountType: 'magic',
    signerFactory: () => ({ address: '0xSigner' }),
    clientFactory: async () => ({ account: { signer: '0xSigner', signerType: 'eoa', wallet: '0xOther', walletType: 'proxy' } }),
    balanceAllowanceFetcher: async () => ({ balance: '100000000', allowances: { exchange: '99999999' } })
  });
  const ready = await trader.getAccountReadiness({ requiredSpendUsdc: 100 });
  assert.equal(ready.walletReady, false);
  assert.equal(ready.balanceReady, true);
  assert.equal(ready.allowanceReady, false);
});

test('Polymarket trader supports exact hash-based order and account-trade reconciliation', async () => {
  const client = {
    fetchOrder: async ({ orderId }) => ({ id: orderId, status: 'matched' }),
    listAccountTrades: ({ assetId }) => ({ firstPage: async () => ({ items: [
      { id: 'trade-1', assetId, takerOrderId: 'order-1' },
      { id: 'trade-2', assetId, takerOrderId: 'other' }
    ] }) })
  };
  const trader = new PolymarketTrader({ privateKey: 'test-private-key', signerFactory: () => ({}), clientFactory: async () => client });
  assert.deepEqual(await trader.lookupOrder('order-1'), { id: 'order-1', status: 'matched' });
  assert.deepEqual(await trader.lookupOrderTrades({ orderId: 'order-1', tokenId: 'token-1' }), [
    { id: 'trade-1', assetId: 'token-1', takerOrderId: 'order-1' }
  ]);
  assert.equal(trader.getCapabilities().reconciliationWithoutOrderId, true);
  assert.equal(trader.getCapabilities().preSubmitOrderHash, true);
  assert.equal(trader.getCapabilities().clientOrderId, false);
  assert.equal(trader.getCapabilities().blocker, null);
});

test('pre-submit order hash covers V2, V3, neg-risk exchange domains, and POLY_1271 inner orders', async () => {
  for (const variant of [
    preparedFixture(),
    preparedFixture({ version: '3', exchange: '0x0000000000000000000000000000000000000003' }),
    preparedFixture({ exchange: '0x0000000000000000000000000000000000000004' }),
    preparedFixture({ signatureType: 2, wrapper: true })
  ]) {
    const trader = new PolymarketTrader({
      privateKey: 'test-private-key', signerFactory: () => ({}), clientFactory: async () => orderClient(variant),
      marketOrderPreparer: async () => variant
    });
    const result = await trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 });
    assert.equal(result.preSubmitOrderHash, hashTypedData(variant.orderHashPayload));
    assert.equal(result.exchange, variant.orderHashPayload.domain.verifyingContract);
    assert.equal(JSON.stringify(result).includes('test-private-key'), false);
  }
});

test('response order-id mismatch latches a fail-closed identity violation', async () => {
  const prepared = preparedFixture();
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key', signerFactory: () => ({}), clientFactory: async () => orderClient(prepared),
    marketOrderPreparer: async () => prepared,
    signedOrderPoster: async () => ({ ok: true, status: 'matched', orderId: `0x${'ff'.repeat(32)}` })
  });
  const result = await trader.placeMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 });
  assert.equal(result.status, 'VIOLATION');
  assert.equal(trader.getCapabilities().reconciliationWithoutOrderId, false);
  assert.equal(trader.getCapabilities().blocker, 'CLOB_RESPONSE_ORDER_ID_MISMATCH');
  await assert.rejects(trader.submitPreparedMarketBuy(await trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 })), /LATCHED/);
});

test('prepared durable order evidence never carries SDK extras or credentials', async () => {
  const prepared = preparedFixture();
  prepared.signedOrder.privateKey = 'must-not-persist';
  prepared.signedOrder.apiSecret = 'must-not-persist';
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key', apiKey: 'key', apiSecret: 'secret', apiPassphrase: 'pass',
    signerFactory: () => ({}), clientFactory: async () => orderClient(prepared), marketOrderPreparer: async () => prepared
  });
  const result = await trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 });
  const durable = JSON.stringify(result);
  assert.equal(durable.includes('must-not-persist'), false);
  assert.equal(durable.includes('test-private-key'), false);
  assert.equal(durable.includes('secret'), false);
});

test('client initialization is shared while signer and client are being created', async () => {
  const prepared = preparedFixture();
  let signers = 0;
  let clients = 0;
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key',
    signerFactory: async () => { signers++; await new Promise((resolve) => setTimeout(resolve, 1)); return {}; },
    clientFactory: async () => { clients++; await new Promise((resolve) => setTimeout(resolve, 1)); return orderClient(prepared); },
    marketOrderPreparer: async () => prepared
  });
  await Promise.all([
    trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 }),
    trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 })
  ]);
  assert.equal(signers, 1);
  assert.equal(clients, 1);
});

test('a signed order for another token or non-FAK request fails before any POST', async () => {
  const prepared = preparedFixture();
  const wrong = structuredClone(prepared);
  wrong.signedOrder.tokenId = '43';
  wrong.signingPayload.message.tokenId = '43';
  wrong.orderHashPayload.message.tokenId = '43';
  let posts = 0;
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key', signerFactory: () => ({}), clientFactory: async () => orderClient(prepared),
    marketOrderPreparer: async () => wrong, signedOrderPoster: async () => { posts++; return { ok: true }; }
  });
  await assert.rejects(trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 }), /REQUEST_IDENTITY_MISMATCH/);
  assert.equal(posts, 0);
});

test('ambiguous POST transport failure invokes the poster once and keeps pre-submit identity', async () => {
  const prepared = preparedFixture();
  let posts = 0;
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key', signerFactory: () => ({}), clientFactory: async () => orderClient(prepared),
    marketOrderPreparer: async () => prepared,
    signedOrderPoster: async () => { posts++; throw new Error('socket timeout'); }
  });
  const signed = await trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 });
  await assert.rejects(trader.submitPreparedMarketBuy(signed), (error) => error.preSubmitOrderHash === hashTypedData(prepared.orderHashPayload));
  assert.equal(posts, 1);
});

test('a poster cannot falsely label an attempted POST as known no-submit', async () => {
  const prepared = preparedFixture();
  let posts = 0;
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key', signerFactory: () => ({}), clientFactory: async () => orderClient(prepared),
    marketOrderPreparer: async () => prepared,
    signedOrderPoster: async () => {
      posts++;
      throw Object.assign(new Error('ambiguous timeout'), { postAttempted: false });
    }
  });
  const signed = await trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 });
  await assert.rejects(trader.submitPreparedMarketBuy(signed, { beforePost: () => ({ pass: true }) }),
    (error) => error.postAttempted === true && error.preSubmitOrderHash === signed.preSubmitOrderHash);
  assert.equal(posts, 1);
});

test('the last deadline guard runs after client acquisition and immediately before the sole POST', async () => {
  const prepared = preparedFixture();
  let clock = 1_000;
  let posts = 0;
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key', signerFactory: () => ({}), clientFactory: async () => orderClient(prepared),
    marketOrderPreparer: async () => prepared,
    signedOrderPoster: async () => { posts++; return { ok: true, orderId: hashTypedData(prepared.orderHashPayload) }; }
  });
  const signed = await trader.prepareMarketBuy({ tokenId: '42', amountUsdc: 12, maxPrice: 0.5 });
  trader.getClient = async () => { clock = 1_001; return orderClient(prepared); };
  await assert.rejects(trader.submitPreparedMarketBuy(signed, {
    beforePost: () => clock < 1_001 ? { pass: true } : { pass: false, reason: 'TICKET_EXPIRED' }
  }), (error) => error.message === 'TICKET_EXPIRED' && error.postAttempted === false);
  assert.equal(posts, 0);

  clock = 1_000;
  trader.getClient = async () => orderClient(prepared);
  const result = await trader.submitPreparedMarketBuy(signed, { beforePost: () => ({ pass: true }) });
  assert.equal(result.orderId, hashTypedData(prepared.orderHashPayload));
  assert.equal(posts, 1);
});
