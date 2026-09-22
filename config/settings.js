const numberSetting = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
};

const booleanSetting = (name, fallback) => {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return value.toLowerCase() === 'true';
};

const choiceSetting = (name, allowed, fallback) => {
  const value = process.env[name]?.toLowerCase();
  return allowed.includes(value) ? value : fallback;
};

export const settings = {
  port: numberSetting('PORT', 8787),
  bankRub: numberSetting('ARBPULSE_BANK_RUB', 100_000),
  minExecutableEdge: numberSetting('ARBPULSE_MIN_EXECUTABLE_EDGE', 0.02),
  minPotentialProfitRub: numberSetting('ARBPULSE_MIN_POTENTIAL_PROFIT_RUB', 200),
  minExecutableStakeRub: numberSetting('ARBPULSE_MIN_EXECUTABLE_STAKE_RUB', 500),
  maxQuoteAgeMs: numberSetting('ARBPULSE_MAX_QUOTE_AGE_MS', 1_000),
  maxExecutionLatencyMs: numberSetting('ARBPULSE_MAX_EXECUTION_LATENCY_MS', 1_500),
  maxBankPerOpportunityRub: numberSetting('ARBPULSE_MAX_BANK_PER_OPPORTUNITY_RUB', 10_000),
  maxSingleOrderRub: numberSetting('ARBPULSE_MAX_SINGLE_ORDER_RUB', 10_000),
  maxConcurrentExecutions: numberSetting('ARBPULSE_MAX_CONCURRENT_EXECUTIONS', 2),
  polymarketFeeRate: numberSetting('ARBPULSE_POLYMARKET_FEE_RATE', 0.002),
  usdcRubRate: numberSetting('ARBPULSE_USDC_RUB_RATE', 80),
  executionPlanTtlMs: numberSetting('ARBPULSE_EXECUTION_PLAN_TTL_MS', 500),
  paperMode: booleanSetting('ARBPULSE_PAPER_MODE', true),
  liveTradingEnabled: booleanSetting('ARBPULSE_LIVE_TRADING_ENABLED', false),
  autoExecution: booleanSetting('ARBPULSE_AUTO_EXECUTION', false),
  polymarketMode: choiceSetting('ARBPULSE_POLYMARKET_MODE', ['live', 'mock'], 'live'),
  polymarketMarketLimit: numberSetting('ARBPULSE_POLYMARKET_MARKET_LIMIT', 12)
};

export const publicSettings = (current) => ({
  bankRub: current.bankRub,
  minExecutableEdge: current.minExecutableEdge,
  minPotentialProfitRub: current.minPotentialProfitRub,
  minExecutableStakeRub: current.minExecutableStakeRub,
  maxQuoteAgeMs: current.maxQuoteAgeMs,
  maxBankPerOpportunityRub: current.maxBankPerOpportunityRub,
  maxSingleOrderRub: current.maxSingleOrderRub,
  paperMode: current.paperMode,
  liveTradingEnabled: current.liveTradingEnabled,
  autoExecution: current.autoExecution,
  usdcRubRate: current.usdcRubRate,
  polymarketMode: current.polymarketMode
});
