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
