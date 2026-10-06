export class PolymarketTrader {
  constructor({
    privateKey = '',
    wallet = '',
    accountType = 'wallet',
    apiKey = '',
    apiSecret = '',
    apiPassphrase = '',
    clientFactory = defaultClientFactory,
    signerFactory = defaultSignerFactory,
    balanceAllowanceFetcher = defaultBalanceAllowanceFetcher
  } = {}) {
    this.privateKey = privateKey;
    this.wallet = wallet;
    this.accountType = accountType;
    this.credentials = apiKey && apiSecret && apiPassphrase
      ? { apiKey, secret: apiSecret, passphrase: apiPassphrase }
      : null;
    this.clientFactory = clientFactory;
    this.signerFactory = signerFactory;
    this.balanceAllowanceFetcher = balanceAllowanceFetcher;
    this.clientPromise = null;
    this.initialized = false;
    this.lastError = null;
    this.lastOrderAt = null;
  }

  isConfigured() {
    return Boolean(this.privateKey && (this.accountType !== 'magic' || this.wallet));
  }

  async getClient() {
    if (!this.privateKey) throw new Error('Polymarket trading key is not configured.');
    if (this.accountType === 'magic' && !this.wallet) throw new Error('Magic/Google accounts require the public Polymarket profile wallet address.');
    if (!this.clientPromise) {
      const options = { signer: await this.signerFactory(this.privateKey) };
      if (this.wallet) options.wallet = this.wallet;
      if (this.credentials) options.credentials = this.credentials;
      this.clientPromise = this.clientFactory(options)
        .then((client) => {
          this.initialized = true;
          this.lastError = null;
          return client;
        })
        .catch((error) => {
          this.clientPromise = null;
          this.lastError = safeError(error);
          throw error;
        });
    }
    return this.clientPromise;
  }

  async placeMarketBuy({ tokenId, amountUsdc, maxPrice }) {
    const amount = Number(amountUsdc);
    const price = Number(maxPrice);
    if (!tokenId || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(price) || price <= 0 || price >= 1) {
      throw new Error('Invalid protected Polymarket market order.');
    }
    try {
      const client = await this.getClient();
      const response = await client.placeMarketOrder({
        assetId: String(tokenId),
        side: 'BUY',
        amount: amount.toFixed(6),
        maxSpend: amount.toFixed(6),
        maxPrice: price.toFixed(6),
        orderType: 'FAK'
      });
      this.lastOrderAt = Date.now();
      this.lastError = response?.ok === false ? (response.message ?? response.code ?? 'Order rejected.') : null;
      return response;
    } catch (error) {
      this.lastError = safeError(error);
      throw error;
    }
  }

  getCapabilities() {
    return {
      marketBuyFak: true,
      balanceAllowance: true,
      orderLookup: true,
      tradeLookup: true,
      clientOrderId: false,
      reconciliationWithoutOrderId: false,
      blocker: 'SDK_MARKET_ORDER_HAS_NO_PRE_SUBMIT_CLIENT_ORDER_ID'
    };
  }

  async getAccountReadiness({ requiredSpendUsdc } = {}) {
    const required = Number(requiredSpendUsdc);
    if (!Number.isFinite(required) || required <= 0) throw new Error('Invalid required Polymarket spend.');
    const client = await this.getClient();
    const account = client?.account ?? null;
    const wallet = String(account?.wallet ?? '');
    const configuredWallet = String(this.wallet ?? '');
    const walletReady = Boolean(wallet) && (!configuredWallet || wallet.toLowerCase() === configuredWallet.toLowerCase());
    const response = await this.balanceAllowanceFetcher(client);
    const requiredBaseUnits = BigInt(Math.ceil(required * 1_000_000));
    const balance = parseBaseUnits(response?.balance);
    const allowances = Object.values(response?.allowances ?? {}).map(parseBaseUnits).filter((value) => value !== null);
    return {
      credentialsReady: this.isConfigured() && this.initialized === true,
      walletReady,
      balanceReady: balance !== null && balance >= requiredBaseUnits,
      allowanceReady: allowances.length > 0 && allowances.every((value) => value >= requiredBaseUnits),
      accountIdentityReady: Boolean(account?.signer && account?.wallet && account?.walletType && account?.signerType),
      requiredSpendUsdc: required
    };
  }

  async lookupOrder(orderId) {
    if (!orderId) throw new Error('Polymarket order ID is required.');
    const client = await this.getClient();
    return client.fetchOrder({ orderId: String(orderId) });
  }

  async lookupOrderTrades({ orderId, tokenId = null } = {}) {
    if (!orderId) throw new Error('Polymarket order ID is required.');
    const client = await this.getClient();
    const page = await client.listAccountTrades(tokenId ? { assetId: String(tokenId) } : {}).firstPage();
    return (page?.items ?? []).filter((trade) => String(trade?.takerOrderId ?? '') === String(orderId)
      || (trade?.makerOrders ?? []).some((row) => String(row?.orderId ?? '') === String(orderId)));
  }

  getStatus() {
    return {
      source: 'polymarket-official-sdk',
      configured: this.isConfigured(),
      accountType: this.accountType,
      initialized: this.initialized,
      walletConfigured: Boolean(this.wallet),
      credentialsConfigured: Boolean(this.credentials),
      capabilities: this.getCapabilities(),
      lastOrderAt: this.lastOrderAt,
      lastError: this.lastError,
      missing: [
        ...(!this.privateKey ? ['POLYMARKET_PRIVATE_KEY'] : []),
        ...(this.accountType === 'magic' && !this.wallet ? ['POLYMARKET_WALLET'] : [])
      ]
    };
  }
}

async function defaultClientFactory(options) {
  const { allActions, createSecureClient } = await import('@polymarket/client');
  const client = await createSecureClient(options);
  return client.extend(allActions);
}

async function defaultSignerFactory(value) {
  const { privateKey } = await import('@polymarket/client/viem');
  return privateKey(value);
}

async function defaultBalanceAllowanceFetcher(client) {
  const [{ fetchBalanceAllowance }, { AssetType }] = await Promise.all([
    import('@polymarket/client/actions'),
    import('@polymarket/client')
  ]);
  return fetchBalanceAllowance(client, { assetType: AssetType.COLLATERAL });
}

function parseBaseUnits(value) {
  try { return value === null || value === undefined || value === '' ? null : BigInt(value); }
  catch { return null; }
}

function safeError(error) {
  return String(error?.message ?? error ?? 'Unknown Polymarket error.').slice(0, 500);
}
