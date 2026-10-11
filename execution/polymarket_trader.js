import { hashTypedData } from 'viem';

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
    balanceAllowanceFetcher = defaultBalanceAllowanceFetcher,
    marketOrderPreparer = defaultMarketOrderPreparer,
    signedOrderPoster = defaultSignedOrderPoster,
    orderHasher = hashTypedData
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
    this.marketOrderPreparer = marketOrderPreparer;
    this.signedOrderPoster = signedOrderPoster;
    this.orderHasher = orderHasher;
    this.clientPromise = null;
    this.signer = null;
    this.initialized = false;
    this.lastError = null;
    this.lastOrderAt = null;
    this.orderIdentityViolation = null;
  }

  isConfigured() {
    return Boolean(this.privateKey && (this.accountType !== 'magic' || this.wallet));
  }

  async getClient() {
    if (!this.privateKey) throw new Error('Polymarket trading key is not configured.');
    if (this.accountType === 'magic' && !this.wallet) throw new Error('Magic/Google accounts require the public Polymarket profile wallet address.');
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        this.signer = await this.signerFactory(this.privateKey);
        const options = { signer: this.signer };
        if (this.wallet) options.wallet = this.wallet;
        if (this.credentials) options.credentials = this.credentials;
        const client = await this.clientFactory(options);
        this.initialized = true;
        this.lastError = null;
        return client;
      })().catch((error) => {
        this.clientPromise = null;
        this.signer = null;
        this.lastError = safeError(error);
        throw error;
      });
    }
    return this.clientPromise;
  }

  async placeMarketBuy({ tokenId, amountUsdc, maxPrice }) {
    const prepared = await this.prepareMarketBuy({ tokenId, amountUsdc, maxPrice });
    return this.submitPreparedMarketBuy(prepared);
  }

  async prepareMarketBuy({ tokenId, amountUsdc, maxPrice }) {
    const amount = Number(amountUsdc);
    const price = Number(maxPrice);
    if (!tokenId || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(price) || price <= 0 || price >= 1) {
      throw new Error('Invalid protected Polymarket market order.');
    }
    try {
      const client = await this.getClient();
      const prepared = await this.marketOrderPreparer(client, this.signer, {
        assetId: String(tokenId),
        side: 'BUY',
        amount: amount.toFixed(6),
        maxSpend: amount.toFixed(6),
        maxPrice: price.toFixed(6),
        orderType: 'FAK'
      });
      const signedOrder = sanitizeSignedOrder(prepared?.signedOrder);
      const orderHashPayload = jsonSafe(extractOrderHashPayload(prepared?.signingPayload));
      if (String(signedOrder?.tokenId ?? '') !== String(tokenId)
        || String(signedOrder?.side ?? '').toUpperCase() !== 'BUY'
        || String(signedOrder?.orderType ?? '').toUpperCase() !== 'FAK'
        || String(signedOrder?.maker ?? '').toLowerCase() !== String(client.account?.wallet ?? '').toLowerCase()
        || String(signedOrder?.signer ?? '').toLowerCase() !== String(client.account?.signer ?? '').toLowerCase()
        || Number(orderHashPayload.domain.chainId) !== Number(client.environment?.chainId)) {
        throw new Error('POLYMARKET_SIGNED_ORDER_REQUEST_IDENTITY_MISMATCH');
      }
      assertSignedOrderMatchesPayload(signedOrder, orderHashPayload.message);
      const preSubmitOrderHash = this.orderHasher(orderHashPayload);
      if (!/^0x[0-9a-f]{64}$/i.test(String(preSubmitOrderHash))) throw new Error('INVALID_POLYMARKET_PRE_SUBMIT_ORDER_HASH');
      return {
        signedOrder,
        orderHashPayload,
        preSubmitOrderHash,
        protocolVersion: String(orderHashPayload.domain.version),
        chainId: Number(orderHashPayload.domain.chainId),
        exchange: orderHashPayload.domain.verifyingContract,
        maker: signedOrder.maker,
        funder: client.account.wallet,
        signer: signedOrder.signer,
        tokenId: String(signedOrder.tokenId),
        makerAmount: String(signedOrder.makerAmount),
        takerAmount: String(signedOrder.takerAmount),
        salt: String(signedOrder.salt),
        timestamp: String(signedOrder.timestamp),
        signatureType: signedOrder.signatureType,
        signature: signedOrder.signature,
        orderType: signedOrder.orderType,
        maxPrice: price,
        maxSpendUsd: amount
      };
    } catch (error) {
      this.lastError = safeError(error);
      throw error;
    }
  }

  async submitPreparedMarketBuy(prepared, { beforePost } = {}) {
    if (this.orderIdentityViolation) throw new Error('POLYMARKET_ORDER_IDENTITY_VIOLATION_LATCHED');
    const signedOrder = sanitizeSignedOrder(prepared?.signedOrder);
    const orderHashPayload = jsonSafe(prepared?.orderHashPayload);
    const expectedHash = String(prepared?.preSubmitOrderHash ?? '');
    if (!signedOrder || !orderHashPayload || !/^0x[0-9a-f]{64}$/i.test(expectedHash)) throw new Error('INVALID_PREPARED_POLYMARKET_ORDER');
    assertSignedOrderMatchesPayload(signedOrder, orderHashPayload.message);
    const recomputedHash = this.orderHasher(orderHashPayload);
    if (recomputedHash.toLowerCase() !== expectedHash.toLowerCase()) {
      this.latchIdentityViolation('PRE_SUBMIT_ORDER_HASH_CHANGED');
      throw new Error('POLYMARKET_ORDER_IDENTITY_VIOLATION');
    }
    let postAttempted = false;
    try {
      const client = await this.getClient();
      if (beforePost) {
        const check = beforePost();
        if (check?.pass !== true) {
          const error = new Error(check?.reason ?? 'PRE_SUBMIT_GUARD_FAILED');
          error.postAttempted = false;
          throw error;
        }
      }
      postAttempted = true;
      const response = await this.signedOrderPoster(client, signedOrder);
      const responseOrderId = String(response?.orderId ?? response?.orderID ?? '');
      if (response?.ok !== false && !responseOrderId) {
        this.latchIdentityViolation('CLOB_RESPONSE_ORDER_ID_MISSING');
        return { ...response, ok: false, status: 'VIOLATION', code: 'CLOB_RESPONSE_ORDER_ID_MISSING', expectedOrderId: expectedHash };
      }
      if (responseOrderId && responseOrderId.toLowerCase() !== expectedHash.toLowerCase()) {
        this.latchIdentityViolation('CLOB_RESPONSE_ORDER_ID_MISMATCH');
        return { ...response, ok: false, status: 'VIOLATION', code: 'CLOB_RESPONSE_ORDER_ID_MISMATCH', expectedOrderId: expectedHash };
      }
      this.lastOrderAt = Date.now();
      this.lastError = response?.ok === false ? (response.message ?? response.code ?? 'Order rejected.') : null;
      return { ...response, orderId: responseOrderId || expectedHash };
    } catch (error) {
      this.lastError = safeError(error);
      const submissionError = error instanceof Error ? error : new Error(safeError(error));
      // Never trust a transport-provided flag after invoking the poster.
      // A false no-submit assertion could otherwise authorize unsafe recovery.
      submissionError.postAttempted = postAttempted;
      submissionError.preSubmitOrderHash = expectedHash;
      throw submissionError;
    }
  }

  latchIdentityViolation(reason) {
    this.orderIdentityViolation = { reason, at: Date.now() };
    this.lastError = reason;
  }

  getCapabilities() {
    return {
      marketBuyFak: true,
      balanceAllowance: true,
      orderLookup: true,
      tradeLookup: true,
      clientOrderId: false,
      preSubmitOrderHash: true,
      reconciliationWithoutOrderId: this.orderIdentityViolation === null,
      blocker: this.orderIdentityViolation?.reason ?? null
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

async function defaultMarketOrderPreparer(client, signer, request) {
  const { prepareMarketOrder } = await import('@polymarket/client/actions');
  const workflow = await prepareMarketOrder(client, request);
  let step = await workflow.next();
  let signingPayload = null;
  while (!step.done) {
    if (step.value?.kind !== 'signOrder' || !step.value?.payload) throw new Error('UNEXPECTED_POLYMARKET_ORDER_WORKFLOW');
    signingPayload = step.value.payload;
    step = await workflow.next(await signer.signTypedData(signingPayload));
  }
  if (!signingPayload || !step.value) throw new Error('POLYMARKET_SIGNED_ORDER_UNAVAILABLE');
  return { signedOrder: step.value, signingPayload };
}

async function defaultSignedOrderPoster(client, signedOrder) {
  return client.postOrder(signedOrder);
}

function extractOrderHashPayload(payload) {
  const orderType = payload?.types?.Order;
  if (!payload?.domain || !Array.isArray(orderType)) throw new Error('POLYMARKET_ORDER_TYPED_DATA_UNAVAILABLE');
  const message = payload.primaryType === 'Order'
    ? payload.message
    : payload.primaryType === 'TypedDataSign' ? payload.message?.contents : null;
  if (!message) throw new Error('UNSUPPORTED_POLYMARKET_ORDER_SIGNATURE_PAYLOAD');
  return { domain: payload.domain, types: { Order: orderType }, primaryType: 'Order', message };
}

function sanitizeSignedOrder(order) {
  if (!order || typeof order !== 'object') return null;
  const fields = ['builder', 'expiration', 'maker', 'makerAmount', 'metadata', 'orderType', 'salt', 'side',
    'signatureType', 'signer', 'takerAmount', 'timestamp', 'tokenId', 'signature', 'postOnly'];
  return Object.fromEntries(fields.filter((key) => order[key] !== undefined).map((key) => [key, jsonSafe(order[key])]));
}

function assertSignedOrderMatchesPayload(order, message) {
  if (!order || !message) throw new Error('POLYMARKET_ORDER_IDENTITY_UNAVAILABLE');
  const pairs = [
    ['salt', order.salt, message.salt], ['maker', order.maker, message.maker], ['signer', order.signer, message.signer],
    ['tokenId', order.tokenId, message.tokenId], ['makerAmount', order.makerAmount, message.makerAmount],
    ['takerAmount', order.takerAmount, message.takerAmount], ['side', sideCode(order.side), message.side],
    ['signatureType', order.signatureType, message.signatureType], ['timestamp', order.timestamp, message.timestamp],
    ['metadata', order.metadata, message.metadata], ['builder', order.builder, message.builder]
  ];
  for (const [name, actual, expected] of pairs) {
    const left = String(actual ?? '').toLowerCase();
    const right = String(expected ?? '').toLowerCase();
    if (!left || left !== right) throw new Error(`POLYMARKET_SIGNED_ORDER_${name.toUpperCase()}_MISMATCH`);
  }
}

function sideCode(value) {
  if (value === 0 || value === '0' || String(value).toUpperCase() === 'BUY') return 0;
  if (value === 1 || value === '1' || String(value).toUpperCase() === 'SELL') return 1;
  return value;
}

function jsonSafe(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item)]));
  return value;
}

function parseBaseUnits(value) {
  try { return value === null || value === undefined || value === '' ? null : BigInt(value); }
  catch { return null; }
}

function safeError(error) {
  return String(error?.message ?? error ?? 'Unknown Polymarket error.').slice(0, 500);
}
