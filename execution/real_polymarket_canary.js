const finite = (value) => value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;
const clone = (value) => value == null ? value : structuredClone(value);

export const REAL_PM_CANARY_BLOCKER = 'PRE_SUBMIT_ORDER_HASH_RECONCILIATION_UNAVAILABLE';

/** Reuses PolymarketTrader; it never calls the legacy PM-first execution engine. */
export class RealPolymarketCanaryAdapter {
  constructor({ trader, now = () => Date.now(), reconciliationAttempts = 3, reconciliationDelayMs = 200,
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    this.kind = 'REAL_POLYMARKET_CANARY';
    this.trader = trader;
    this.now = now;
    this.reconciliationAttempts = Math.max(1, Number(reconciliationAttempts) || 1);
    this.reconciliationDelayMs = Math.max(0, Number(reconciliationDelayMs) || 0);
    this.delay = delay;
  }

  capabilities() {
    const value = this.trader?.getCapabilities?.() ?? {};
    const reconciliationReady = value.orderLookup === true
      && value.tradeLookup === true
      && value.preSubmitOrderHash === true
      && value.reconciliationWithoutOrderId === true;
    return {
      fak: value.marketBuyFak === true,
      accountReadiness: value.balanceAllowance === true,
      orderLookup: value.orderLookup === true,
      tradeLookup: value.tradeLookup === true,
      clientOrderId: value.clientOrderId === true,
      preSubmitOrderHash: value.preSubmitOrderHash === true,
      reconciliationReady,
      submissionSupported: value.marketBuyFak === true && value.balanceAllowance === true && reconciliationReady,
      blocker: reconciliationReady ? null : (value.blocker ?? REAL_PM_CANARY_BLOCKER)
    };
  }

  async prepare({ ticket } = {}) {
    const capabilities = this.capabilities();
    if (!capabilities.submissionSupported) throw new Error(capabilities.blocker ?? REAL_PM_CANARY_BLOCKER);
    const amountUsdc = finite(ticket?.maxSpendUsd ?? ticket?.costUsd);
    const requestedShares = finite(ticket?.requestedShares);
    const maxPrice = finite(ticket?.maxPrice);
    if (!ticket?.tokenId || !(amountUsdc > 0) || !(requestedShares > 0) || !(maxPrice > 0 && maxPrice < 1)) {
      throw new Error('INVALID_PM_TICKET');
    }
    return this.trader.prepareMarketBuy({ tokenId: ticket.tokenId, amountUsdc, maxPrice });
  }

  publicStatus() {
    const capabilities = this.capabilities();
    return {
      submissionSupported: capabilities.submissionSupported,
      reconciliationReady: capabilities.reconciliationReady,
      blocker: capabilities.blocker,
      credentialsReady: false,
      walletReady: false,
      balanceReady: false,
      allowanceReady: false
    };
  }

  async readiness(ticket) {
    const capabilities = this.capabilities();
    if (!capabilities.accountReadiness) return { ...this.publicStatus(), blocker: 'ACCOUNT_READINESS_UNAVAILABLE' };
    const requiredSpendUsdc = finite(ticket?.maxSpendUsd ?? ticket?.costUsd);
    if (!ticket?.tokenId || !(requiredSpendUsdc > 0) || !(finite(ticket?.requestedShares) > 0)
      || !(finite(ticket?.maxPrice) > 0 && finite(ticket?.maxPrice) < 1)) {
      return { ...this.publicStatus(), blocker: 'INVALID_PM_TICKET' };
    }
    try {
      const account = await this.trader.getAccountReadiness({ requiredSpendUsdc, tokenId: ticket.tokenId });
      const ready = ['credentialsReady', 'walletReady', 'balanceReady', 'allowanceReady', 'accountIdentityReady']
        .every((key) => account?.[key] === true);
      return {
        credentialsReady: account?.credentialsReady === true,
        walletReady: account?.walletReady === true && account?.accountIdentityReady === true,
        balanceReady: account?.balanceReady === true,
        allowanceReady: account?.allowanceReady === true,
        submissionSupported: capabilities.submissionSupported,
        reconciliationReady: capabilities.reconciliationReady,
        ready: ready && capabilities.submissionSupported,
        blocker: !capabilities.submissionSupported ? capabilities.blocker : ready ? null : 'POLYMARKET_ACCOUNT_NOT_READY'
      };
    } catch {
      return { ...this.publicStatus(), blocker: 'POLYMARKET_ACCOUNT_READINESS_FAILED' };
    }
  }

  async submit({ intent, ticket, beforePost } = {}) {
    const capabilities = this.capabilities();
    if (!capabilities.submissionSupported) return unknown(capabilities.blocker, this.now());
    const amountUsdc = finite(ticket?.maxSpendUsd ?? ticket?.costUsd);
    const requestedShares = finite(ticket?.requestedShares);
    const maxPrice = finite(ticket?.maxPrice);
    if (!ticket?.tokenId || !(amountUsdc > 0) || !(requestedShares > 0) || !(maxPrice > 0 && maxPrice < 1)) {
      return { status: 'REJECTED', reason: 'INVALID_PM_TICKET', orderId: null, tradeIds: [], filledShares: 0, remainingShares: requestedShares ?? 0, averageFillPrice: null, actualSpendUsd: 0, at: this.now() };
    }
    if (typeof beforePost !== 'function') {
      return { status: 'NOT_SUBMITTED', reason: 'PRE_SUBMIT_GUARD_REQUIRED', postAttempted: false, at: this.now() };
    }
    try {
      if (!intent?.signedOrder || !intent?.orderHashPayload || !intent?.preSubmitOrderHash) {
        return unknown('DURABLE_SIGNED_ORDER_UNAVAILABLE', this.now());
      }
      const response = await this.trader.submitPreparedMarketBuy({
        signedOrder: clone(intent.signedOrder),
        orderHashPayload: clone(intent.orderHashPayload),
        preSubmitOrderHash: intent.preSubmitOrderHash
      }, { beforePost });
      if (String(response?.status ?? '').toUpperCase() === 'VIOLATION') {
        return violation(response?.code ?? 'CLOB_RESPONSE_ORDER_ID_MISMATCH', this.now(), intent.preSubmitOrderHash);
      }
      if (response?.ok === false) return normalizePlacement(response, { requestedShares, maxSpendUsd: amountUsdc, at: this.now() });
      const responseOrderId = String(response?.orderId ?? response?.orderID ?? '');
      if (!responseOrderId || responseOrderId.toLowerCase() !== String(intent.preSubmitOrderHash).toLowerCase()) {
        return violation(responseOrderId ? 'CLOB_RESPONSE_ORDER_ID_MISMATCH' : 'CLOB_RESPONSE_ORDER_ID_MISSING', this.now(), intent.preSubmitOrderHash);
      }
      const confirmation = await this.reconcile({ ...intent, orderId: intent.preSubmitOrderHash });
      return {
        ...confirmation,
        orderId: intent.preSubmitOrderHash,
        tradeIds: [...new Set([...(confirmation.tradeIds ?? []), ...(Array.isArray(response.tradeIds) ? response.tradeIds.map(String) : [])])],
        responseStatus: response.status ?? null
      };
    } catch (error) {
      if (error?.postAttempted === false) {
        return { status: 'NOT_SUBMITTED', reason: String(error?.message ?? 'PRE_SUBMIT_GUARD_FAILED').slice(0, 300), postAttempted: false, at: this.now() };
      }
      return unknown(String(error?.message ?? error ?? 'POLYMARKET_SUBMIT_FAILED').slice(0, 300), this.now(),
        error?.preSubmitOrderHash ?? intent?.preSubmitOrderHash ?? null);
    }
  }

  async reconcile(intent) {
    const orderId = intent?.preSubmitOrderHash ?? intent?.orderId;
    if (!orderId) return unknown('ORDER_ID_UNAVAILABLE_FOR_RECONCILIATION', this.now());
    let lastReason = 'ORDER_NOT_FOUND_WITHIN_RECONCILIATION_WINDOW';
    for (let attempt = 1; attempt <= this.reconciliationAttempts; attempt++) {
      const [orderRead, tradeRead] = await Promise.allSettled([
        Promise.resolve().then(() => this.trader.lookupOrder(orderId)),
        Promise.resolve().then(() => this.trader.lookupOrderTrades({ orderId, tokenId: intent.tokenId }))
      ]);
      const order = orderRead.status === 'fulfilled' ? orderRead.value : null;
      const trades = tradeRead.status === 'fulfilled' && Array.isArray(tradeRead.value) ? tradeRead.value : [];
      if (order && String(order.id ?? '').toLowerCase() !== String(orderId).toLowerCase()) {
        return violation('RECONCILED_ORDER_ID_MISMATCH', this.now(), orderId);
      }
      const mismatchedTrade = trades.some((trade) => {
        const linkedOrderIds = [trade?.takerOrderId, ...(trade?.makerOrders ?? []).map((row) => row?.orderId)]
          .filter((value) => value !== null && value !== undefined).map(String);
        const linkedToExactOrder = linkedOrderIds.includes(String(orderId));
        const tokenMismatch = intent.tokenId && trade?.assetId != null && String(trade.assetId) !== String(intent.tokenId);
        return !linkedToExactOrder || tokenMismatch;
      });
      if (mismatchedTrade) return violation('RECONCILED_TRADE_IDENTITY_MISMATCH', this.now(), orderId);
      if (order || trades.length > 0) {
        return { ...normalizeLookup(order, trades, {
          orderId,
          requestedShares: finite(intent.expectedShares),
          at: this.now()
        }), reconciliationStatus: reconciliationLabel(order, trades, finite(intent.expectedShares)) };
      }
      const messages = [orderRead, tradeRead]
        .filter((row) => row.status === 'rejected')
        .map((row) => String(row.reason?.message ?? row.reason ?? ''));
      if (messages.length && !messages.every(isNotFoundError)) lastReason = 'POLYMARKET_RECONCILIATION_READ_FAILED';
      if (attempt < this.reconciliationAttempts) await this.delay(this.reconciliationDelayMs);
    }
    return { ...unknown(lastReason, this.now(), orderId), reconciliationStatus: lastReason.startsWith('ORDER_NOT_FOUND') ? 'NOT_FOUND' : 'UNKNOWN' };
  }
}

export function normalizePlacement(response, { requestedShares, at = Date.now() } = {}) {
  if (response?.ok === false) {
    return { status: 'REJECTED', reason: response.code ?? response.message ?? 'ORDER_REJECTED', orderId: null, tradeIds: [], filledShares: 0,
      remainingShares: requestedShares, averageFillPrice: null, actualSpendUsd: 0, at };
  }
  const orderId = response?.orderId ?? null;
  const filledShares = Math.max(0, finite(response?.takingAmount) ?? 0);
  const actualSpendUsd = Math.max(0, finite(response?.makingAmount) ?? 0);
  const averageFillPrice = filledShares > 0 ? actualSpendUsd / filledShares : null;
  const remainingShares = Math.max(0, requestedShares - filledShares);
  const status = String(response?.status ?? '').toLowerCase();
  const normalized = status === 'matched' && filledShares >= requestedShares - 1e-7
    ? 'FILLED'
    : status === 'matched' && filledShares > 0 ? 'PARTIAL'
      : ['canceled', 'cancelled', 'unmatched', 'rejected', 'invalid', 'expired'].includes(status) ? 'REJECTED' : 'UNKNOWN';
  return {
    status: normalized,
    reason: normalized === 'UNKNOWN' ? 'ACCEPTED_WITHOUT_CONFIRMED_FILL' : null,
    orderId,
    tradeIds: Array.isArray(response?.tradeIds) ? response.tradeIds.map(String) : [],
    transactionHashes: Array.isArray(response?.transactionsHashes) ? response.transactionsHashes.map(String) : [],
    filledShares,
    remainingShares,
    averageFillPrice,
    // Never clamp provider evidence to the ticket. The controller must see and
    // fail closed on any observed spend above the durable price/spend cap.
    actualSpendUsd,
    at
  };
}

function normalizeLookup(order, trades, { orderId, requestedShares, at }) {
  const rows = Array.isArray(trades) ? trades : [];
  let filledShares = 0;
  let actualSpendUsd = 0;
  for (const trade of rows) {
    const size = Math.max(0, finite(trade?.size) ?? 0);
    const price = Math.max(0, finite(trade?.price) ?? 0);
    filledShares += size;
    actualSpendUsd += size * price;
  }
  if (!rows.length) filledShares = Math.max(0, finite(order?.sizeMatched) ?? 0);
  if (!rows.length && filledShares > 0) actualSpendUsd = filledShares * Math.max(0, finite(order?.price) ?? 0);
  const remainingShares = Math.max(0, requestedShares - filledShares);
  const statusLabel = String(order?.status ?? '').toLowerCase();
  const status = filledShares >= requestedShares - 1e-7 ? 'FILLED'
    : filledShares > 0 ? 'PARTIAL'
      : ['canceled', 'cancelled', 'unmatched', 'rejected', 'invalid', 'expired'].includes(statusLabel) ? 'REJECTED' : 'UNKNOWN';
  return {
    status,
    reason: status === 'UNKNOWN' ? 'ORDER_NOT_TERMINAL' : null,
    orderId,
    tradeIds: rows.map((row) => String(row.id)).filter(Boolean),
    filledShares,
    remainingShares,
    averageFillPrice: filledShares > 0 ? actualSpendUsd / filledShares : null,
    actualSpendUsd,
    at
  };
}

function unknown(reason, at, orderId = null) {
  return { status: 'UNKNOWN', reason, orderId, tradeIds: [], filledShares: 0, remainingShares: null, averageFillPrice: null, actualSpendUsd: null, at };
}

function violation(reason, at, orderId) {
  return { status: 'VIOLATION', reason, orderId, tradeIds: [], filledShares: 0, remainingShares: null, averageFillPrice: null, actualSpendUsd: null, at };
}

function isNotFoundError(value) {
  return /not found|404|unknown order/i.test(String(value ?? ''));
}

function reconciliationLabel(order, trades, requestedShares) {
  const normalized = normalizeLookup(order, trades, { orderId: order?.id ?? null, requestedShares, at: 0 });
  if (normalized.status === 'FILLED') return 'FOUND_FILLED';
  if (normalized.status === 'PARTIAL') return 'FOUND_PARTIAL';
  if (normalized.status === 'REJECTED') return 'FOUND_REJECTED';
  return 'FOUND_UNKNOWN';
}
