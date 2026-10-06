const finite = (value) => value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;
const clone = (value) => value == null ? value : structuredClone(value);

export const REAL_PM_CANARY_BLOCKER = 'SDK_MARKET_ORDER_HAS_NO_PRE_SUBMIT_CLIENT_ORDER_ID';

/** Reuses PolymarketTrader; it never calls the legacy PM-first execution engine. */
export class RealPolymarketCanaryAdapter {
  constructor({ trader, now = () => Date.now() } = {}) {
    this.kind = 'REAL_POLYMARKET_CANARY';
    this.trader = trader;
    this.now = now;
  }

  capabilities() {
    const value = this.trader?.getCapabilities?.() ?? {};
    const reconciliationReady = value.orderLookup === true
      && value.tradeLookup === true
      && value.reconciliationWithoutOrderId === true;
    return {
      fak: value.marketBuyFak === true,
      accountReadiness: value.balanceAllowance === true,
      orderLookup: value.orderLookup === true,
      tradeLookup: value.tradeLookup === true,
      clientOrderId: value.clientOrderId === true,
      reconciliationReady,
      submissionSupported: value.marketBuyFak === true && value.balanceAllowance === true && reconciliationReady,
      blocker: reconciliationReady ? null : (value.blocker ?? REAL_PM_CANARY_BLOCKER)
    };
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

  async submit({ ticket } = {}) {
    const capabilities = this.capabilities();
    if (!capabilities.submissionSupported) return unknown(capabilities.blocker, this.now());
    const amountUsdc = finite(ticket?.maxSpendUsd ?? ticket?.costUsd);
    const requestedShares = finite(ticket?.requestedShares);
    const maxPrice = finite(ticket?.maxPrice);
    if (!ticket?.tokenId || !(amountUsdc > 0) || !(requestedShares > 0) || !(maxPrice > 0 && maxPrice < 1)) {
      return { status: 'REJECTED', reason: 'INVALID_PM_TICKET', orderId: null, tradeIds: [], filledShares: 0, remainingShares: requestedShares ?? 0, averageFillPrice: null, actualSpendUsd: 0, at: this.now() };
    }
    try {
      const response = await this.trader.placeMarketBuy({ tokenId: ticket.tokenId, amountUsdc, maxPrice });
      return normalizePlacement(response, { requestedShares, maxSpendUsd: amountUsdc, at: this.now() });
    } catch (error) {
      return unknown(String(error?.message ?? error ?? 'POLYMARKET_SUBMIT_FAILED').slice(0, 300), this.now(), error?.orderId ?? null);
    }
  }

  async reconcile(intent) {
    if (!intent?.orderId) return unknown('ORDER_ID_UNAVAILABLE_FOR_RECONCILIATION', this.now());
    try {
      const [order, trades] = await Promise.all([
        this.trader.lookupOrder(intent.orderId),
        this.trader.lookupOrderTrades({ orderId: intent.orderId, tokenId: intent.tokenId })
      ]);
      return normalizeLookup(order, trades, {
        orderId: intent.orderId,
        requestedShares: finite(intent.expectedShares),
        at: this.now()
      });
    } catch (error) {
      return unknown(String(error?.message ?? error ?? 'POLYMARKET_RECONCILIATION_FAILED').slice(0, 300), this.now(), intent.orderId);
    }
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
    : status === 'matched' && filledShares > 0 ? 'PARTIAL' : 'UNKNOWN';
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
      : ['canceled', 'cancelled', 'unmatched', 'rejected'].includes(statusLabel) ? 'REJECTED' : 'UNKNOWN';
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
