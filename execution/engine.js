import { randomUUID } from 'node:crypto';

export class ExecutionEngine {
  constructor({ detector, repository, getSettings, polymarketTrader = null, now = () => Date.now() }) {
    this.detector = detector;
    this.repository = repository;
    this.getSettings = getSettings;
    this.polymarketTrader = polymarketTrader;
    this.now = now;
    this.confirming = new Set();
    this.preparing = false;
  }

  async prepare(opportunityId) {
    if (this.preparing) return { error: 'PREPARE_IN_PROGRESS', message: 'Another execution plan is being prepared.' };
    this.preparing = true;
    try { return await this.prepareOnce(opportunityId); }
    finally { this.preparing = false; }
  }

  async prepareOnce(opportunityId) {
    let opportunity;
    try { opportunity = await this.detector.revalidate(opportunityId); }
    catch { return { error: 'FRESH_DATA_UNAVAILABLE', message: 'Fresh quotes could not be verified. Try again after the source recovers.' }; }
    if (!opportunity || opportunity.status !== 'EXECUTABLE' || opportunity.lifecycleStatus === 'DISAPPEARED') {
      return { error: 'OPPORTUNITY_GONE', message: 'The opportunity no longer passes the executable checks.' };
    }
    const settings = this.getSettings();
    this.expireReadyExecutions();
    const activeExecutions = this.repository.listActiveExecutions();
    if (activeExecutions.some((item) => item.opportunityId === opportunityId)) {
      return { error: 'ALREADY_PREPARED', message: 'This opportunity already has an active execution plan.' };
    }
    if (activeExecutions.length >= settings.maxConcurrentExecutions) {
      return { error: 'RISK_LIMIT', message: 'Maximum concurrent executions reached.' };
    }
    const createdAt = this.now();
    const plan = {
      id: `EXE-${randomUUID().slice(0, 8).toUpperCase()}`,
      opportunityId,
      createdAt,
      expiresAt: createdAt + settings.executionPlanTtlMs,
      status: 'READY',
      paperMode: settings.paperMode,
      bookmaker: { ...opportunity.bookmaker, stakeRub: opportunity.bookmakerStakeRub },
      polymarket: {
        outcome: opportunity.polymarket.outcome,
        tokenId: opportunity.polymarket.tokenId,
        shares: opportunity.polymarketShares,
        vwap: opportunity.vwap,
        stakeUsdc: opportunity.polymarketCostUsdc,
        stakeRub: opportunity.polymarketCostRub,
        maxPrice: opportunity.maxConsumedPrice ?? opportunity.vwap
      },
      executableEdge: opportunity.executableEdge,
      expectedProfitRub: opportunity.potentialProfitRub,
      plannedAmountRub: opportunity.deployedRub,
      quoteAgeMs: opportunity.quoteAgeMs
    };
    plan.preflight = buildPreflightReport({ execution: plan, opportunity, settings, now: createdAt });
    if (!plan.preflight.passed) {
      return { error: 'PREFLIGHT_FAILED', message: `Preflight failed: ${plan.preflight.failureCodes.join(', ')}`, preflight: plan.preflight };
    }
    return this.repository.createExecution(plan);
  }

  async confirm(executionId) {
    if (this.confirming.has(executionId)) return { error: 'CONFIRM_IN_PROGRESS', message: 'This execution is already being confirmed.' };
    this.confirming.add(executionId);
    try { return await this.confirmOnce(executionId); }
    finally { this.confirming.delete(executionId); }
  }

  async confirmOnce(executionId) {
    const execution = this.repository.getExecution(executionId);
    if (!execution || execution.status !== 'READY') return { error: 'INVALID_STATE', message: 'Execution is not ready to confirm.' };
    if (execution.expiresAt <= this.now()) {
      return this.repository.updateExecution(executionId, { status: 'EXPIRED', error: 'Execution plan expired before confirmation.' });
    }

    // Confirmation always performs a fresh preflight. A short-lived old plan never sends an old quote.
    let opportunity;
    try { opportunity = await this.detector.revalidate(execution.opportunityId); }
    catch {
      return this.repository.updateExecution(executionId, { status: 'PREFLIGHT_FAILED', error: 'Fresh source data unavailable; no order was sent.' });
    }
    if (execution.expiresAt <= this.now()) {
      return this.repository.updateExecution(executionId, { status: 'EXPIRED', error: 'Execution plan expired during preflight; no order was sent.' });
    }
    if (this.repository.getExecution(executionId)?.status !== 'READY') return { error: 'INVALID_STATE', message: 'Execution state changed during preflight.' };
    if (!opportunity) {
      return this.repository.updateExecution(executionId, { status: 'OPPORTUNITY_GONE', error: 'Fresh preflight could not find the opportunity.' });
    }
    const settings = this.getSettings();
    const preflight = buildPreflightReport({ execution, opportunity, settings, now: this.now() });
    if (!preflight.passed) {
      return this.repository.updateExecution(executionId, {
        status: 'PREFLIGHT_FAILED',
        error: `Fresh preflight failed: ${preflight.failureCodes.join(', ')}`,
        preflight
      });
    }
    if (!settings.paperMode && !settings.liveTradingEnabled) {
      return this.repository.updateExecution(executionId, { status: 'REJECTED', error: 'Live trading is disabled.' });
    }

    const refreshedPlan = {
      bookmakerStakeRub: opportunity.bookmakerStakeRub,
      bookmakerUrl: opportunity.bookmaker.url,
      polymarketCostRub: opportunity.polymarketCostRub,
      polymarketCostUsdc: opportunity.polymarketCostUsdc,
      tokenId: opportunity.polymarket.tokenId,
      maxPrice: opportunity.maxConsumedPrice ?? opportunity.vwap,
      vwap: opportunity.vwap,
      executableEdge: opportunity.executableEdge,
      expectedProfitRub: opportunity.potentialProfitRub
    };

    if (settings.paperMode) {
      const filledAmountRub = Number((opportunity.deployedRub * 0.68).toFixed(2));
      return this.repository.updateExecution(executionId, {
        status: 'PARTIALLY_FILLED',
        actualAmountRub: opportunity.deployedRub,
        filledAmountRub,
        fillStartedAt: this.now(),
        preflight,
        refreshedPlan
      });
    }

    if (!this.polymarketTrader?.isConfigured()) {
      return this.repository.updateExecution(executionId, { status: 'REJECTED', error: 'Polymarket trading account is not configured.' });
    }
    this.repository.updateExecution(executionId, { status: 'SUBMITTED', refreshedPlan });
    try {
      const response = await this.polymarketTrader.placeMarketBuy({
        tokenId: opportunity.polymarket.tokenId,
        amountUsdc: opportunity.polymarketCostUsdc,
        maxPrice: refreshedPlan.maxPrice
      });
      if (response?.ok === false) {
        return this.repository.updateExecution(executionId, {
          status: 'REJECTED',
          error: response.message ?? response.code ?? 'Polymarket rejected the order.',
          polymarketOrder: publicOrderResult(response),
          bookmakerStatus: 'NOT_PLACED'
        });
      }
      const orderStatus = String(response?.status ?? '').toLowerCase();
      const status = orderStatus === 'matched'
        ? 'POLYMARKET_MATCHED'
        : orderStatus === 'delayed' ? 'POLYMARKET_PENDING' : 'POLYMARKET_SUBMITTED';
      return this.repository.updateExecution(executionId, {
        status,
        actualAmountRub: opportunity.polymarketCostRub,
        preflight,
        polymarketOrder: publicOrderResult(response),
        bookmakerStatus: 'ACTION_REQUIRED'
      });
    } catch (error) {
      return this.repository.updateExecution(executionId, {
        status: 'POLYMARKET_UNKNOWN',
        error: 'Order response was not confirmed. Check Polymarket order history before any retry; the order may already exist.',
        bookmakerStatus: 'CHECK_POLYMARKET_FIRST'
      });
    }
  }

  advancePaperExecutions() {
    this.expireReadyExecutions();
    for (const execution of this.repository.listActiveExecutions()) {
      if (!execution.paperMode || execution.status !== 'PARTIALLY_FILLED' || this.now() - execution.fillStartedAt < 1_500) continue;
      const expected = execution.refreshedPlan?.expectedProfitRub ?? execution.expectedProfitRub;
      const realizedPnlRub = Number((expected * 0.985).toFixed(2));
      this.repository.updateExecution(execution.id, {
        status: 'FILLED',
        filledAmountRub: execution.actualAmountRub,
        realizedPnlRub,
        pnlKind: 'SIMULATED'
      });
    }
  }

  expireReadyExecutions() {
    const now = this.now();
    for (const execution of this.repository.listActiveExecutions()) {
      if (execution.status !== 'READY' || execution.expiresAt > now) continue;
      this.repository.updateExecution(execution.id, {
        status: 'EXPIRED',
        error: 'Execution plan expired before confirmation.'
      });
    }
  }
}

export function buildPreflightReport({ execution, opportunity, settings = {}, now = Date.now() }) {
  const checks = [];
  const add = (code, passed, actual = null, limit = null) => checks.push({ code, passed: Boolean(passed), actual, limit });
  const plannedPrice = finiteOr(execution?.polymarket?.maxPrice, NaN);
  const currentPrice = finiteOr(opportunity?.maxConsumedPrice ?? opportunity?.vwap, NaN);
  const plannedOdds = finiteOr(execution?.bookmaker?.odds, NaN);
  const currentOdds = finiteOr(opportunity?.bookmaker?.odds, NaN);
  const quoteAgeMs = finiteOr(opportunity?.quoteAgeMs, NaN);
  const latencyMs = finiteOr(opportunity?.latencyMs ?? opportunity?.quoteAgeMs, NaN);
  const maxQuoteAgeMs = finiteOr(settings.maxQuoteAgeMs, 15_000);
  const maxLatencyMs = finiteOr(settings.maxExecutionLatencyMs, 1_500);
  const maxPriceDrift = finiteOr(settings.preflightMaxPriceDrift, 0.015);
  const maxOddsDrop = finiteOr(settings.preflightMaxOddsDrop, 0.05);
  const minLeadMs = finiteOr(settings.preflightMinLeadMs, 0);
  const startTimestamp = Date.parse(opportunity?.startsAt);
  const leadMs = Number.isFinite(startTimestamp) ? startTimestamp - now : null;
  const priceDrift = Number.isFinite(plannedPrice) && Number.isFinite(currentPrice) ? Math.max(0, currentPrice - plannedPrice) : NaN;
  const oddsDrop = Number.isFinite(plannedOdds) && plannedOdds > 0 && Number.isFinite(currentOdds)
    ? Math.max(0, (plannedOdds - currentOdds) / plannedOdds)
    : NaN;

  add('EXECUTABLE', opportunity?.status === 'EXECUTABLE' && opportunity?.lifecycleStatus !== 'DISAPPEARED', opportunity?.status, 'EXECUTABLE');
  add('PLAN_NOT_EXPIRED', Number.isFinite(execution?.expiresAt) && execution.expiresAt > now);
  add('MODE_UNCHANGED', typeof execution?.paperMode === 'boolean' && execution.paperMode === settings.paperMode);
  add('LIVE_SOURCE_REQUIRED', settings.paperMode === true || opportunity?.sourceMode === 'live');
  add(
    'INDEPENDENT_ODDS_VERIFIED',
    settings.paperMode === true || opportunity?.bookmaker?.verification?.verified === true,
    opportunity?.bookmaker?.verification?.status ?? 'UNVERIFIED',
    'VERIFIED'
  );
  add('VALID_PRICES', plannedPrice > 0 && plannedPrice < 1 && currentPrice > 0 && currentPrice < 1 && plannedOdds > 1 && currentOdds > 1);
  add('BOOKMAKER_IDENTITY', execution?.bookmaker?.name === opportunity?.bookmaker?.name && execution?.bookmaker?.outcome === opportunity?.bookmaker?.outcome);
  add('POLYMARKET_IDENTITY', execution?.polymarket?.tokenId === opportunity?.polymarket?.tokenId && execution?.polymarket?.outcome === opportunity?.polymarket?.outcome);
  add('QUOTE_FRESH', Number.isFinite(quoteAgeMs) && quoteAgeMs >= 0 && quoteAgeMs <= maxQuoteAgeMs, quoteAgeMs, maxQuoteAgeMs);
  const observations = [opportunity?.observedTimestamps?.bookmaker, opportunity?.observedTimestamps?.polymarket];
  add('SOURCE_OBSERVATIONS', observations.every((value) => Number.isFinite(value) && value > 0 && value <= now && now - value <= maxQuoteAgeMs));
  add('LATENCY_OK', Number.isFinite(latencyMs) && latencyMs >= 0 && latencyMs <= maxLatencyMs, latencyMs, maxLatencyMs);
  add('PRICE_DRIFT_OK', priceDrift <= maxPriceDrift, priceDrift, maxPriceDrift);
  add('ODDS_DROP_OK', oddsDrop <= maxOddsDrop, oddsDrop, maxOddsDrop);
  add('BEFORE_START', leadMs !== null && leadMs >= minLeadMs, leadMs, minLeadMs);
  add('EDGE_OK', Number(opportunity?.executableEdge) >= finiteOr(settings.minExecutableEdge, 0), opportunity?.executableEdge, settings.minExecutableEdge ?? 0);
  add('PROFIT_OK', Number(opportunity?.potentialProfitRub) >= finiteOr(settings.minPotentialProfitRub, 0), opportunity?.potentialProfitRub, settings.minPotentialProfitRub ?? 0);
  add('BOOKMAKER_LINK', /^https:\/\/[^\s/]+(?:\/|$)/i.test(opportunity?.bookmaker?.url ?? ''), opportunity?.bookmaker?.url ? 'present' : 'missing', 'present');
  const sizes = [opportunity?.bookmakerStakeRub, opportunity?.polymarketCostUsdc, opportunity?.polymarketCostRub, opportunity?.polymarketShares, opportunity?.deployedRub];
  add('VALID_SIZE', sizes.every((value) => Number.isFinite(value) && value > 0));
  add('APPROVED_SPEND', opportunity?.deployedRub <= execution?.plannedAmountRub + 0.005
    && opportunity?.bookmakerStakeRub <= execution?.bookmaker?.stakeRub + 0.005
    && opportunity?.polymarketCostUsdc <= execution?.polymarket?.stakeUsdc + 0.000001);
  const riskCap = Math.min(finiteOr(settings.bankRub, 0), finiteOr(settings.maxBankPerOpportunityRub, 0), finiteOr(settings.maxSingleOrderRub, 0));
  add('RISK_CAP', riskCap > 0 && opportunity?.deployedRub <= riskCap + 0.005, opportunity?.deployedRub, riskCap);

  const failureCodes = checks.filter((check) => !check.passed).map((check) => check.code);
  return { passed: failureCodes.length === 0, checkedAt: now, failureCodes, checks };
}

function finiteOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function publicOrderResult(response = {}) {
  return {
    ok: response.ok ?? response.success ?? null,
    orderId: response.orderId ?? response.orderID ?? null,
    status: response.status ?? null,
    code: response.code ?? null,
    message: response.message ?? response.errorMsg ?? null,
    tradeIds: response.tradeIds ?? response.tradeIDs ?? [],
    transactionHashes: response.transactionsHashes ?? []
  };
}
