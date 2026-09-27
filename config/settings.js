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

const numberListSetting = (name, fallback) => {
  const values = String(process.env[name] ?? '').split(',').map((value) => value.trim()).filter(Boolean).map(Number).filter(Number.isFinite);
  return values.length ? values : fallback;
};

const stringListSetting = (name, fallback) => {
  const values = String(process.env[name] ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  return values.length ? values : fallback;
};

const stringListSettingLower = (name, fallback) => {
  const values = String(process.env[name] ?? '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  return values.length ? values : fallback;
};

export const settings = {
  port: numberSetting('PORT', 8787),
  bankRub: numberSetting('ARBPULSE_BANK_RUB', 100_000),
  minExecutableEdge: numberSetting('ARBPULSE_MIN_EXECUTABLE_EDGE', 0.02),
  maxExecutableEdge: numberSetting('ARBPULSE_MAX_EXECUTABLE_EDGE', 0.10),
  maxIndependentImpliedProbabilityDelta: numberSetting('ARBPULSE_MAX_INDEPENDENT_PROBABILITY_DELTA', 0.08),
  minPotentialProfitRub: numberSetting('ARBPULSE_MIN_POTENTIAL_PROFIT_RUB', 200),
  minExecutableStakeRub: numberSetting('ARBPULSE_MIN_EXECUTABLE_STAKE_RUB', 500),
  maxQuoteAgeMs: numberSetting('ARBPULSE_MAX_QUOTE_AGE_MS', 15_000),
  maxExecutionLatencyMs: numberSetting('ARBPULSE_MAX_EXECUTION_LATENCY_MS', 1_500),
  preflightMaxPriceDrift: numberSetting('ARBPULSE_PREFLIGHT_MAX_PRICE_DRIFT', 0.015),
  preflightMaxOddsDrop: numberSetting('ARBPULSE_PREFLIGHT_MAX_ODDS_DROP', 0.05),
  preflightMinLeadMs: numberSetting('ARBPULSE_PREFLIGHT_MIN_LEAD_MS', 60_000),
  maxBankPerOpportunityRub: numberSetting('ARBPULSE_MAX_BANK_PER_OPPORTUNITY_RUB', 10_000),
  maxSingleOrderRub: numberSetting('ARBPULSE_MAX_SINGLE_ORDER_RUB', 10_000),
  maxConcurrentExecutions: numberSetting('ARBPULSE_MAX_CONCURRENT_EXECUTIONS', 2),
  polymarketFeeRate: numberSetting('ARBPULSE_POLYMARKET_FEE_RATE', 0.002),
  polymarketPrivateKey: process.env.POLYMARKET_PRIVATE_KEY ?? '',
  polymarketWallet: process.env.POLYMARKET_WALLET ?? '',
  polymarketAccountType: choiceSetting('POLYMARKET_ACCOUNT_TYPE', ['magic', 'wallet', 'deposit', 'eoa'], 'wallet'),
  polymarketApiKey: process.env.POLYMARKET_API_KEY ?? '',
  polymarketApiSecret: process.env.POLYMARKET_API_SECRET ?? '',
  polymarketApiPassphrase: process.env.POLYMARKET_API_PASSPHRASE ?? '',
  usdcRubRate: numberSetting('ARBPULSE_USDC_RUB_RATE', 80),
  executionPlanTtlMs: numberSetting('ARBPULSE_EXECUTION_PLAN_TTL_MS', 15_000),
  paperMode: booleanSetting('ARBPULSE_PAPER_MODE', true),
  liveTradingEnabled: booleanSetting('ARBPULSE_LIVE_TRADING_ENABLED', false),
  autoExecution: booleanSetting('ARBPULSE_AUTO_EXECUTION', false),
  polymarketMode: choiceSetting('ARBPULSE_POLYMARKET_MODE', ['live', 'mock'], 'live'),
  polymarketMarketLimit: numberSetting('ARBPULSE_POLYMARKET_MARKET_LIMIT', 100),
  bookmakerMode: choiceSetting('ARBPULSE_BOOKMAKER_MODE', ['multi', 'oddspapi', 'apisport', 'oddsapiio', 'pulsescore', 'mock'], 'multi'),
  oddsPapiApiKey: process.env.ODDSPAPI_API_KEY ?? '',
  oddsPapiSportIds: numberListSetting('ARBPULSE_ODDSPAPI_SPORT_IDS', [16, 17, 18]),
  oddsPapiFixtureCacheMs: numberSetting('ARBPULSE_ODDSPAPI_FIXTURE_CACHE_MS', 300_000),
  oddsPapiQuoteCacheMs: numberSetting('ARBPULSE_ODDSPAPI_QUOTE_CACHE_MS', 10_000),
  oddsPapiMaxMatchedFixtures: numberSetting('ARBPULSE_ODDSPAPI_MAX_MATCHED_FIXTURES', 12),
  pinnacleMaxStakeRub: numberSetting('ARBPULSE_PINNACLE_MAX_STAKE_RUB', 10_000),
  apiSportApiKey: process.env.API_SPORT_API_KEY ?? '',
  apiSportBookmakers: stringListSettingLower('ARBPULSE_API_SPORT_BOOKMAKERS', ['betboom', 'melbet', 'pari', 'marathon']),
  apiSportCacheMs: numberSetting('ARBPULSE_API_SPORT_CACHE_MS', 7_200_000),
  apiSportHorizonDays: numberSetting('ARBPULSE_API_SPORT_HORIZON_DAYS', 3),
  apiSportMaxStakeRub: numberSetting('ARBPULSE_API_SPORT_MAX_STAKE_RUB', 10_000),
  oddsApiIoApiKey: process.env.ODDS_API_IO_KEY ?? '',
  oddsApiIoBookmaker: process.env.ARBPULSE_ODDS_API_IO_BOOKMAKER ?? 'MelBet',
  oddsApiIoFixtureCacheMs: numberSetting('ARBPULSE_ODDS_API_IO_FIXTURE_CACHE_MS', 60_000),
  oddsApiIoQuoteCacheMs: numberSetting('ARBPULSE_ODDS_API_IO_QUOTE_CACHE_MS', 10_000),
  oddsApiIoMaxStakeRub: numberSetting('ARBPULSE_ODDS_API_IO_MAX_STAKE_RUB', 10_000),
  pulseScoreApiKey: process.env.PULSESCORE_API_KEY ?? '',
  pulseScoreCacheMs: numberSetting('ARBPULSE_PULSESCORE_CACHE_MS', 7_200_000),
  pulseScoreMaxStakeRub: numberSetting('ARBPULSE_PULSESCORE_MAX_STAKE_RUB', 10_000),
  esportsOddsApiKey: process.env.ESPORTS_ODDS_API_KEY ?? '',
  esportsOddsCacheMs: numberSetting('ARBPULSE_ESPORTS_ODDS_CACHE_MS', 60_000),
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID ?? '',
  alertBaseUrl: process.env.ARBPULSE_ALERT_BASE_URL ?? 'http://localhost:8787',
  alertCooldownMs: numberSetting('ARBPULSE_ALERT_COOLDOWN_MS', 30 * 60_000),
  alertsEnabled: booleanSetting('ARBPULSE_ALERTS_ENABLED', true),
  alertMinEdge: numberSetting('ARBPULSE_ALERT_MIN_EDGE', 0.02),
  alertBookmakers: stringListSetting('ARBPULSE_ALERT_BOOKMAKERS', []),
  alertDisciplines: stringListSettingLower('ARBPULSE_ALERT_DISCIPLINES', [])
};

export const publicSettings = (current) => ({
  bankRub: current.bankRub,
  minExecutableEdge: current.minExecutableEdge,
  maxExecutableEdge: current.maxExecutableEdge,
  maxIndependentImpliedProbabilityDelta: current.maxIndependentImpliedProbabilityDelta,
  minPotentialProfitRub: current.minPotentialProfitRub,
  minExecutableStakeRub: current.minExecutableStakeRub,
  maxQuoteAgeMs: current.maxQuoteAgeMs,
  maxBankPerOpportunityRub: current.maxBankPerOpportunityRub,
  maxSingleOrderRub: current.maxSingleOrderRub,
  paperMode: current.paperMode,
  liveTradingEnabled: current.liveTradingEnabled,
  autoExecution: current.autoExecution,
  polymarketTradingConfigured: Boolean(current.polymarketPrivateKey),
  polymarketTradingReady: Boolean(current.polymarketPrivateKey && (current.polymarketAccountType !== 'magic' || current.polymarketWallet)),
  polymarketAccountType: current.polymarketAccountType,
  notificationsConfigured: Boolean(current.telegramBotToken && current.telegramChatId),
  alertsEnabled: current.alertsEnabled,
  alertMinEdge: current.alertMinEdge,
  alertBookmakers: current.alertBookmakers,
  alertDisciplines: current.alertDisciplines,
  knownBookmakers: ['BetBoom', 'MelBet', 'Pinnacle', 'PARI', 'Marathon', 'EO Market Consensus'],
  knownDisciplines: ['cs2', 'dota2', 'lol', 'valorant'],
  usdcRubRate: current.usdcRubRate,
  polymarketMode: current.polymarketMode,
  bookmakerMode: current.bookmakerMode
});
