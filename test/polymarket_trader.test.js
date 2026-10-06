import test from 'node:test';
import assert from 'node:assert/strict';
import { PolymarketTrader } from '../execution/polymarket_trader.js';

test('Polymarket trader submits a protected fill-and-kill market buy', async () => {
  let clientOptions;
  let order;
  const trader = new PolymarketTrader({
    privateKey: 'test-private-key',
    wallet: '0xwallet',
    accountType: 'magic',
    apiKey: 'api-key',
    apiSecret: 'api-secret',
    apiPassphrase: 'passphrase',
    signerFactory: (value) => ({ signerFor: value }),
    clientFactory: async (options) => {
      clientOptions = options;
      return {
        placeMarketOrder: async (request) => {
          order = request;
          return { ok: true, status: 'matched', orderId: 'order-1' };
        }
      };
    }
  });

  const result = await trader.placeMarketBuy({ tokenId: 'token-1', amountUsdc: 12.3456789, maxPrice: 0.4312 });

  assert.equal(result.status, 'matched');
  assert.equal(clientOptions.wallet, '0xwallet');
  assert.deepEqual(clientOptions.credentials, { apiKey: 'api-key', secret: 'api-secret', passphrase: 'passphrase' });
  assert.equal(order.assetId, 'token-1');
  assert.equal(order.amount, '12.345679');
  assert.equal(order.maxSpend, '12.345679');
  assert.equal(order.maxPrice, '0.431200');
  assert.equal(String(order.orderType), 'FAK');
  assert.equal(trader.getStatus().configured, true);
  assert.equal(trader.getStatus().accountType, 'magic');
  assert.equal(trader.getStatus().initialized, true);
  assert.equal(JSON.stringify(trader.getStatus()).includes('test-private-key'), false);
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

test('Polymarket trader supports exact order and account-trade lookup but declares timeout reconciliation blocker', async () => {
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
  assert.equal(trader.getCapabilities().reconciliationWithoutOrderId, false);
  assert.equal(trader.getCapabilities().clientOrderId, false);
  assert.equal(trader.getCapabilities().blocker, 'SDK_MARKET_ORDER_HAS_NO_PRE_SUBMIT_CLIENT_ORDER_ID');
});
