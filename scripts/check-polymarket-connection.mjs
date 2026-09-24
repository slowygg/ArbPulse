import { readFileSync } from 'node:fs';
import { fetchBalanceAllowance } from '@polymarket/client/actions';
import { PolymarketTrader } from '../execution/polymarket_trader.js';

loadDotEnv();

const trader = new PolymarketTrader({
  privateKey: process.env.POLYMARKET_PRIVATE_KEY ?? '',
  wallet: process.env.POLYMARKET_WALLET ?? '',
  accountType: process.env.POLYMARKET_ACCOUNT_TYPE ?? 'wallet',
  apiKey: process.env.POLYMARKET_API_KEY ?? '',
  apiSecret: process.env.POLYMARKET_API_SECRET ?? '',
  apiPassphrase: process.env.POLYMARKET_API_PASSPHRASE ?? ''
});

if (!trader.isConfigured()) {
  console.error('Polymarket account is not configured.');
  process.exitCode = 1;
} else {
  try {
    const client = await trader.getClient();
    const collateral = await fetchBalanceAllowance(client, { assetType: 'COLLATERAL' });
    const allowances = Object.values(collateral.allowances ?? {});
    console.log(JSON.stringify({
      connected: true,
      accountType: process.env.POLYMARKET_ACCOUNT_TYPE ?? 'wallet',
      walletType: client.account.walletType,
      signerType: client.account.signerType,
      walletMatchesConfigured: client.account.wallet.toLowerCase() === process.env.POLYMARKET_WALLET?.toLowerCase(),
      collateralBalanceBaseUnits: collateral.balance.toString(),
      allowanceSpenderCount: allowances.length,
      nonZeroAllowanceCount: allowances.filter((value) => value > 0n).length,
      paperMode: process.env.ARBPULSE_PAPER_MODE !== 'false',
      liveTradingEnabled: process.env.ARBPULSE_LIVE_TRADING_ENABLED === 'true'
    }, null, 2));
    await client.closeSubscriptions();
  } catch (error) {
    console.error(JSON.stringify({
      connected: false,
      error: String(error?.message ?? error ?? 'Unknown Polymarket connection error.').slice(0, 500)
    }, null, 2));
    process.exitCode = 1;
  }
}

function loadDotEnv() {
  const contents = readFileSync(new URL('../.env', import.meta.url), 'utf8');
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}
