import { randomUUID } from 'node:crypto';

const activeStatuses = new Set(['READY', 'SUBMITTED', 'PARTIALLY_FILLED']);

export class ExecutionEngine {
  constructor({ detector, repository, getSettings }) {
    this.detector = detector;
    this.repository = repository;
    this.getSettings = getSettings;
  }

  async prepare(opportunityId) {
    await this.detector.refresh();
    const opportunity = this.detector.get(opportunityId);
    if (!opportunity || opportunity.status !== 'EXECUTABLE') {
      return { error: 'OPPORTUNITY_GONE', message: 'The opportunity no longer passes the executable checks.' };
    }
    const settings = this.getSettings();
    const activeExecutions = this.repository.listExecutions().filter((item) => activeStatuses.has(item.status));
    if (activeExecutions.length >= settings.maxConcurrentExecutions) {
      return { error: 'RISK_LIMIT', message: 'Maximum concurrent executions reached.' };
    }
    const createdAt = Date.now();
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
        stakeRub: opportunity.polymarketCostRub
      },
      executableEdge: opportunity.executableEdge,
      expectedProfitRub: opportunity.potentialProfitRub,
      plannedAmountRub: opportunity.deployedRub,
      quoteAgeMs: opportunity.quoteAgeMs
    };
    return this.repository.createExecution(plan);
  }

  async confirm(executionId) {
    const execution = this.repository.getExecution(executionId);
    if (!execution || execution.status !== 'READY') return { error: 'INVALID_STATE', message: 'Execution is not ready to confirm.' };

    // Confirmation always performs a fresh preflight. A short-lived old plan never sends an old quote.
    await this.detector.refresh();
    const opportunity = this.detector.get(execution.opportunityId);
    if (!opportunity || opportunity.status !== 'EXECUTABLE') {
      return this.repository.updateExecution(executionId, { status: 'OPPORTUNITY_GONE', error: 'Fresh preflight failed.' });
    }
    const settings = this.getSettings();
    if (!settings.paperMode && !settings.liveTradingEnabled) {
      return this.repository.updateExecution(executionId, { status: 'REJECTED', error: 'Live trading is disabled.' });
    }

    const filledAmountRub = Number((opportunity.deployedRub * 0.68).toFixed(2));
    return this.repository.updateExecution(executionId, {
      status: 'PARTIALLY_FILLED',
      actualAmountRub: opportunity.deployedRub,
      filledAmountRub,
      fillStartedAt: Date.now(),
      refreshedPlan: {
        bookmakerStakeRub: opportunity.bookmakerStakeRub,
        polymarketCostRub: opportunity.polymarketCostRub,
        vwap: opportunity.vwap,
        executableEdge: opportunity.executableEdge,
        expectedProfitRub: opportunity.potentialProfitRub
      }
    });
  }

  advancePaperExecutions() {
    for (const execution of this.repository.listExecutions()) {
      if (execution.status !== 'PARTIALLY_FILLED' || Date.now() - execution.fillStartedAt < 1_500) continue;
      const expected = execution.refreshedPlan?.expectedProfitRub ?? execution.expectedProfitRub;
      const realizedPnlRub = Number((expected * 0.985).toFixed(2));
      this.repository.updateExecution(execution.id, {
        status: 'FILLED',
        filledAmountRub: execution.actualAmountRub,
        realizedPnlRub
      });
    }
  }
}
