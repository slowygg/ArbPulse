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
  bankRub: numberSetting('ARBPULSE_BANK_RUB', 2_000),
  minOpportunityEdge: numberSetting('ARBPULSE_MIN_OPPORTUNITY_EDGE', 0.03),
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
  // Populated at runtime by the official CBR FX provider. Never guess a fallback.
  usdcRubRate: null,
  executionPlanTtlMs: numberSetting('ARBPULSE_EXECUTION_PLAN_TTL_MS', 15_000),
  paperMode: booleanSetting('ARBPULSE_PAPER_MODE', true),
  liveTradingEnabled: booleanSetting('ARBPULSE_LIVE_TRADING_ENABLED', false),
  autoExecution: booleanSetting('ARBPULSE_AUTO_EXECUTION', false),
  // Independent, fail-closed operator workflow. Existing live/auto flags can
  // never arm it; the first implementation remains PAPER simulation only.
  assistedCanaryEnabled: booleanSetting('ARBPULSE_ASSISTED_CANARY_ENABLED', false),
  assistedCanaryRehearsal: booleanSetting('ASSISTED_CANARY_REHEARSAL', booleanSetting('ARBPULSE_ASSISTED_CANARY_REHEARSAL', false)),
  // Independent fourth gate for the real PM leg. PAPER/live/assisted flags
  // alone must never make an external order eligible.
  realPolymarketCanaryEnabled: booleanSetting('ARBPULSE_REAL_PM_CANARY_ENABLED', false),
  polymarketMode: choiceSetting('ARBPULSE_POLYMARKET_MODE', ['live', 'mock'], 'live'),
  polymarketMarketLimit: numberSetting('ARBPULSE_POLYMARKET_MARKET_LIMIT', 100),
  apiSportApiKey: process.env.API_SPORT_API_KEY ?? '',
  apiSportBookmakers: stringListSettingLower('ARBPULSE_API_SPORT_BOOKMAKERS', ['betboom', 'melbet', 'pari', 'marathon']),
  apiSportCacheMs: numberSetting('ARBPULSE_API_SPORT_CACHE_MS', 7_200_000),
  apiSportHorizonDays: numberSetting('ARBPULSE_API_SPORT_HORIZON_DAYS', 3),
  apiSportMaxStakeRub: numberSetting('ARBPULSE_API_SPORT_MAX_STAKE_RUB', 10_000),
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID ?? '',
  alertBaseUrl: process.env.ARBPULSE_ALERT_BASE_URL ?? 'http://localhost:8787',
  alertCooldownMs: numberSetting('ARBPULSE_ALERT_COOLDOWN_MS', 60_000),
  alertReappearanceTtlMs: numberSetting('ARBPULSE_ALERT_REAPPEARANCE_TTL_MS', 5 * 60_000),
  alertRoiChangeThreshold: numberSetting('ARBPULSE_ALERT_ROI_CHANGE_THRESHOLD', 0.01),
  alertsEnabled: booleanSetting('ARBPULSE_ALERTS_ENABLED', true),
  alertsHardDisabled: false,
  alertVerifiedEnabled: booleanSetting('ARBPULSE_ALERT_VERIFIED_ENABLED', true),
  alertTestCandidatesEnabled: booleanSetting('ARBPULSE_ALERT_TEST_CANDIDATES_ENABLED', true),
  alertMinEdge: numberSetting('ARBPULSE_ALERT_MIN_EDGE', 0.02),
  alertBookmakers: stringListSetting('ARBPULSE_ALERT_BOOKMAKERS', []),
  alertDisciplines: stringListSettingLower('ARBPULSE_ALERT_DISCIPLINES', []),
  alertPhases: stringListSettingLower('ARBPULSE_ALERT_PHASES', []),
  // Evidence is local, append-only PAPER observability. It never changes a
  // provider call, scanner decision, alert delivery, or execution setting.
  evidenceJournalEnabled: booleanSetting('ARBPULSE_EVIDENCE_JOURNAL_ENABLED', true),
  evidenceJournalDepthLevels: numberSetting('ARBPULSE_EVIDENCE_JOURNAL_DEPTH_LEVELS', 5),
  evidenceJournalQueueMax: numberSetting('ARBPULSE_EVIDENCE_JOURNAL_QUEUE_MAX', 2_000),
  evidenceJournalEphemeralMaxBytes: numberSetting('ARBPULSE_EVIDENCE_JOURNAL_EPHEMERAL_MAX_BYTES', 256 * 1024 * 1024),
  storagePressureThresholdBytes: numberSetting('ARBPULSE_STORAGE_PRESSURE_THRESHOLD_BYTES', 3 * 1024 ** 3),
  storageGuardCheckIntervalMs: numberSetting('ARBPULSE_STORAGE_GUARD_CHECK_INTERVAL_MS', 5_000),
  evidenceStoreMaintenanceEnabled: booleanSetting('ARBPULSE_EVIDENCE_STORE_MAINTENANCE_ENABLED', false),
  evidenceStoreMaintenanceIntervalMs: numberSetting('ARBPULSE_EVIDENCE_STORE_MAINTENANCE_INTERVAL_MS', 60_000),
  evidenceStoreMaxQuoteRows: numberSetting('ARBPULSE_EVIDENCE_STORE_MAX_QUOTE_ROWS', 250_000),
  evidenceStoreMaxOrderbookRows: numberSetting('ARBPULSE_EVIDENCE_STORE_MAX_ORDERBOOK_ROWS', 250_000),
  evidenceStoreMaintenanceBatchSize: numberSetting('ARBPULSE_EVIDENCE_STORE_MAINTENANCE_BATCH_SIZE', 500),
  evidenceStoreArchiveRetentionDays: numberSetting('ARBPULSE_EVIDENCE_STORE_ARCHIVE_RETENTION_DAYS', 30)
};

export const publicSettings = (current, runtime = {}) => ({
  bankRub: current.bankRub,
  minOpportunityEdge: current.minOpportunityEdge,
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
  assistedCanary: {
    enabled: current.assistedCanaryEnabled === true,
    rehearsal: current.assistedCanaryRehearsal === true,
    realPolymarketGateEnabled: current.realPolymarketCanaryEnabled === true,
    realSubmissionSupported: false,
    maxTotalRub: 100,
    maxLegRub: 70,
    maxAttemptsPerSession: 1,
    maxConcurrent: 1,
    sessionLossLimitRub: 100,
    minExecutableRoiPct: 3,
    maxExecutableRoiPct: 10,
    minGuaranteedProfitRub: 1
  },
  polymarketTradingConfigured: Boolean(current.polymarketPrivateKey),
  polymarketTradingReady: Boolean(current.polymarketPrivateKey && (current.polymarketAccountType !== 'magic' || current.polymarketWallet)),
  polymarketAccountType: current.polymarketAccountType,
  notificationsConfigured: Boolean(current.telegramBotToken && current.telegramChatId),
  alertsEnabled: current.alertsEnabled,
  alertsHardDisabled: current.alertsHardDisabled === true,
  alertVerifiedEnabled: current.alertVerifiedEnabled,
  alertTestCandidatesEnabled: current.alertTestCandidatesEnabled,
  alertMinEdge: current.alertMinEdge,
  alertBookmakers: current.alertBookmakers,
  alertDisciplines: current.alertDisciplines,
  alertPhases: current.alertPhases,
  knownBookmakers: ['BetBoom', 'MelBet', 'PARI', 'Marathon'],
  knownDisciplines: ['cs2', 'dota2'],
  fx: runtime.fx ?? { status: 'UNAVAILABLE', rate: null, source: 'CBR', updatedAt: null },
  paperStatsResetAt: runtime.paperStatsResetAt ?? null,
  polymarketMode: current.polymarketMode,
  bookmakerProvider: 'api-sport'
});
