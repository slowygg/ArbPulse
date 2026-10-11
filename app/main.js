import { createHash } from 'node:crypto';
import { authorizeOperatorRequest, requiresOperatorAuthorization } from './operator_auth.js';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { sendWebSocket, handleWebSocketControls } from './websocket.js';
import { buildHealthServices } from './health.js';
import { calculatePaperStats, readPaperStatsResetAt, resetPaperStats } from './paper-stats.js';
import { CbrFxProvider } from '../fx/cbr.js';
import { createWsOddsRefreshScheduler } from './ws_refresh_scheduler.js';
import { createRealtimeRefreshState } from './realtime_refresh_state.js';
import { filterOpportunityFeed } from '../utils/opportunity-feed.js';
import { MarathonOrientationStore, BookmakerOrientationStore, buildBookmakerOrientationCandidates, createBookmakerEventOrientationResolver, validateEventOrientationConfirmation } from '../calibration/marathon_orientation.js';
import { normalizeBrowserTiming, summarizeBrowserTimings } from '../diagnostics/browser_timing.js';
import { EvidenceStoreMaintenance } from '../storage/evidence_store_maintenance.js';
import { StoragePressureGuard } from '../storage/disk_guard.js';
import { resolveTelegramAlertPolicy } from '../notifications/alert_policy.js';
import { manualVerificationReady } from '../opportunities/manual_verification_ready.js';
import { ShadowEngine } from '../opportunities/shadow_engine.js';
import { summarizeShadowReport } from '../opportunities/shadow_report.js';
import { createShadowRefreshScheduler } from './shadow_refresh_scheduler.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { OperatorTiming } from '../diagnostics/operator_timing.js';
import { AssistedCanaryEngine } from '../execution/assisted_canary.js';
import { CanaryIntentStore } from '../execution/canary_intent_store.js';
import { RealPolymarketCanaryAdapter } from '../execution/real_polymarket_canary.js';

let stopping = false;
let hotDecisionScheduler = null;
const operatorTiming = new OperatorTiming();
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();

loadDotEnv();

const [{ settings, publicSettings }, { openDatabase }, { Repository }, { ApiSportBookmakerConnector }, { ApiSportRawMarketCapture }, { PolymarketPublicMarketDataConnector, MockPolymarketMarketDataConnector }, { OpportunityDetector }, { ExecutionEngine }, { PolymarketTrader }, { TelegramNotifier }, { CalibrationStore }, { BookmakerObserver }, { LiveEvidenceJournal }] = await Promise.all([
  import('../config/settings.js'),
  import('../storage/database.js'),
  import('../storage/repositories.js'),
  import('../connectors/bookmakers/api_sport.js'),
  import('../diagnostics/api_sport_raw_markets.js'),
  import('../connectors/polymarket/market_data.js'),
  import('../opportunities/detector.js'),
  import('../execution/engine.js'),
  import('../execution/polymarket_trader.js'),
  import('../notifications/telegram.js'),
  import('../calibration/store.js'),
  import('../bookmaker/observer.js'),
  import('../evidence/live_journal.js')
]);
import { normalizePipelineTiming, summarizePipelineTimings } from '../diagnostics/pipeline_timing.js';

const database = openDatabase();
const repository = new Repository(database);
const storagePressureGuard = new StoragePressureGuard({
  path: resolve('data', 'arbpulse.sqlite'),
  thresholdBytes: settings.storagePressureThresholdBytes,
  checkIntervalMs: settings.storageGuardCheckIntervalMs
});
const evidenceStoreMaintenance = new EvidenceStoreMaintenance({
  database,
  limits: {
    maxQuoteRows: settings.evidenceStoreMaxQuoteRows,
    maxOrderbookRows: settings.evidenceStoreMaxOrderbookRows,
    batchSize: settings.evidenceStoreMaintenanceBatchSize,
    archiveRetentionDays: settings.evidenceStoreArchiveRetentionDays
  }
});
let evidenceStoreStatus = {
  ...evidenceStoreMaintenance.status(),
  retentionStatus: settings.evidenceStoreMaintenanceEnabled === true ? 'ENABLED' : 'OPT_IN_REQUIRED'
};
let lastEvidenceStoreMaintenance = null;
const persistedRuntimeSettings = repository.getPreference('runtime_settings');
const persistedSettingKeys = ['bankRub', 'minOpportunityEdge', 'minExecutableEdge', 'minPotentialProfitRub', 'minExecutableStakeRub', 'maxQuoteAgeMs', 'maxBankPerOpportunityRub', 'maxSingleOrderRub'];
if (persistedRuntimeSettings && typeof persistedRuntimeSettings === 'object') {
  for (const key of persistedSettingKeys) {
    const value = Number(persistedRuntimeSettings[key]);
    if (Number.isFinite(value) && value >= 0) settings[key] = value;
  }
}
let paperStatsResetAt = readPaperStatsResetAt(repository);
const fxProvider = new CbrFxProvider({ repository });
let fxState = await fxProvider.getRate();
settings.usdcRubRate = fxState.rate;
const savedAlertPreferences = repository.getPreference('telegram_alerts');
if (savedAlertPreferences && typeof savedAlertPreferences === 'object') {
  if (typeof savedAlertPreferences.verifiedEnabled === 'boolean') settings.alertVerifiedEnabled = savedAlertPreferences.verifiedEnabled;
  if (typeof savedAlertPreferences.testCandidatesEnabled === 'boolean') settings.alertTestCandidatesEnabled = savedAlertPreferences.testCandidatesEnabled;
  if (Number.isFinite(Number(savedAlertPreferences.minEdge))) settings.alertMinEdge = Math.max(0, Math.min(0.5, Number(savedAlertPreferences.minEdge)));
  if (Array.isArray(savedAlertPreferences.bookmakers)) settings.alertBookmakers = savedAlertPreferences.bookmakers;
  if (Array.isArray(savedAlertPreferences.disciplines)) settings.alertDisciplines = savedAlertPreferences.disciplines;
  if (Array.isArray(savedAlertPreferences.phases)) settings.alertPhases = savedAlertPreferences.phases;
}
const alertPolicy = resolveTelegramAlertPolicy({
  environmentValue: process.env.ARBPULSE_ALERTS_ENABLED,
  persistedEnabled: savedAlertPreferences?.enabled,
  defaultEnabled: settings.alertsEnabled
});
settings.alertsHardDisabled = alertPolicy.hardDisabled;
settings.alertsEnabled = alertPolicy.enabled;
// This is local, append-only PAPER observability for future starts only. The
// currently running process cannot load this change until a normal cutover.
const evidenceJournal = new LiveEvidenceJournal({
  enabled: settings.paperMode === true && settings.liveTradingEnabled !== true && settings.autoExecution !== true && settings.evidenceJournalEnabled !== false,
  paperSoakSessionId: process.env.ARBPULSE_PAPER_SOAK_SESSION_ID ?? null,
  runtimePort: settings.port,
  maxQueue: settings.evidenceJournalQueueMax,
  maxEphemeralBytes: settings.evidenceJournalEphemeralMaxBytes,
  diskGuard: storagePressureGuard,
  depthLevels: settings.evidenceJournalDepthLevels
});
const marathonOrientationStore = new MarathonOrientationStore();
const bookmakerOrientationStore = new BookmakerOrientationStore();
let polymarketRefreshScheduler = null;
let shadowEngine = null;
let assistedCanary = null;
const apiSportConnector = new ApiSportBookmakerConnector({
  apiKey: settings.apiSportApiKey,
  bookmakers: settings.apiSportBookmakers,
  cacheMs: settings.apiSportCacheMs,
  horizonDays: settings.apiSportHorizonDays,
  maxStakeRub: settings.apiSportMaxStakeRub,
  freshnessMs: settings.maxQuoteAgeMs,
  createEventOrientationResolver: () => createBookmakerEventOrientationResolver(
    [...marathonOrientationStore.list(), ...bookmakerOrientationStore.list()],
    { maxQuoteAgeMs: settings.maxQuoteAgeMs }
  ),
  webSocketFactory: (url) => new WebSocket(url),
  rawMarketDiagnostics: new ApiSportRawMarketCapture({
    enabled: settings.paperMode === true && settings.liveTradingEnabled !== true && settings.autoExecution !== true,
    paperMode: settings.paperMode,
    liveTradingEnabled: settings.liveTradingEnabled,
    autoExecution: settings.autoExecution
  }),
  onOddsDelta: (timing) => {
    if (stopping) return;
    // Observe the already-applied delta without altering its freshness or scan.
    evidenceJournal.observeQuoteVersions(timing.winnerQuotes, timing);
    try { hotDecisionScheduler?.notify({ source: 'bookmaker', quotes: timing.winnerQuotes, receivedAt: timing.frameReceivedAt ?? timing.receivedAt }); }
    catch (error) { evidenceJournal.observeError('shadow-bookmaker', error); }
    wsOddsRefreshScheduler.notify(timing);
  }
});
const bookmakerConnector = apiSportConnector;
const polymarketConnector = settings.polymarketMode === 'live'
  ? new PolymarketPublicMarketDataConnector({
    marketLimit: settings.polymarketMarketLimit,
    webSocketFactory: (url) => new WebSocket(url),
    onOrderBookUpdate: (timing) => {
      if (stopping) return;
      try { hotDecisionScheduler?.notify({ source: 'polymarket', tokenIds: (timing.changes ?? []).map((c) => c.tokenId), receivedAt: timing.frameReceivedAt ?? timing.receivedAt }); }
      catch (error) { evidenceJournal.observeError('shadow-polymarket', error); }
      polymarketRefreshScheduler?.notify(timing);
    }
  })
  : new MockPolymarketMarketDataConnector();
const polymarketTrader = new PolymarketTrader({
  privateKey: settings.polymarketPrivateKey,
  wallet: settings.polymarketWallet,
  accountType: settings.polymarketAccountType,
  apiKey: settings.polymarketApiKey,
  apiSecret: settings.polymarketApiSecret,
  apiPassphrase: settings.polymarketApiPassphrase
});
const canaryIntentStore = new CanaryIntentStore();
const realPolymarketCanary = new RealPolymarketCanaryAdapter({ trader: polymarketTrader });
const calibrationStore = new CalibrationStore();
const bookmakerObserver = new BookmakerObserver({ store: calibrationStore, getLocalPolymarketBook: (tokenId) => polymarketConnector.getCachedOrderBook?.(tokenId) });
const signalEvidenceFields = (signal) => ({
  signalId: signal?.signalId ?? null, candidateId: signal?.candidateId ?? null, eventId: signal?.eventId ?? null,
  bookmaker: signal?.bookmaker ?? null, outcomeKey: signal?.outcomeKey ?? null, signalBookmakerOdds: signal?.bookmakerOdds ?? null,
  bookmakerQuoteEventId: signal?.bookmakerQuoteEventId ?? null, telegramAlertAttemptEventId: signal?.telegramAlertAttemptEventId ?? null,
  telegramAlertSentEventId: signal?.telegramAlertSentEventId ?? null, phase: signal?.phase ?? 'UNKNOWN', discipline: signal?.discipline ?? null,
  providerSourceTimestamp: signal?.bookmakerProviderTimestamp ?? null, localObservedTimestamp: signal?.bookmakerReceivedAt ?? null,
  polymarketBookEventId: signal?.polymarketBookEventId ?? null, polymarketTokenId: signal?.polymarketTokenId ?? null,
  polymarketBookTimestamp: signal?.polymarketBookTimestamp ?? null, polymarketReceivedAt: signal?.polymarketReceivedAt ?? null
});
const notifier = new TelegramNotifier({
  token: settings.telegramBotToken,
  chatId: settings.telegramChatId,
  baseUrl: settings.alertBaseUrl,
  cooldownMs: settings.alertCooldownMs,
  reappearanceTtlMs: settings.alertReappearanceTtlMs,
  roiChangeThreshold: settings.alertRoiChangeThreshold,
  alertsEnabled: settings.alertsEnabled,
  hardDisabled: settings.alertsHardDisabled,
  verifiedAlertsEnabled: settings.alertVerifiedEnabled,
  testCandidateAlertsEnabled: settings.alertTestCandidatesEnabled,
  minAlertEdge: settings.alertMinEdge,
  alertBookmakers: settings.alertBookmakers,
  alertDisciplines: settings.alertDisciplines,
  alertPhases: settings.alertPhases,
  onAlertEvent: ({ event, item, at, signalId, alertType, timing, error }) => {
    if (event === 'attempt') {
      const reference = item.status !== 'EXECUTABLE' ? evidenceJournal.captureSignalReference(item, at) : null;
      const signal = item.status !== 'EXECUTABLE' ? calibrationStore.recordSignal({ ...item, ...reference }, { signalCreatedAt: at, telegramAttemptAt: at }) : null;
      if (signal) void bookmakerObserver.enqueue(signal);
      const evidence = evidenceJournal.observeTelegram('attempt', { ...signalEvidenceFields(signal), candidateId: signal?.candidateId ?? item.id ?? null, candidateDetectedAt: item.firstSeenAt ?? item.createdAt ?? null, alertType, at, status: item.status ?? null, rawArbRoiPct: item.rawArbRoiPct ?? null });
      if (signal && evidence?.eventId) calibrationStore.markTelegramEvidence(signal.signalId, { attemptEventId: evidence.eventId });
      return signal?.signalId ?? null;
    }
    const resolvedSignalId = signalId ?? item?.calibrationSignalId ?? null;
    const signal = resolvedSignalId ? calibrationStore.get(resolvedSignalId) : null;
    if (event === 'sent' && signalId) {
      calibrationStore.markTelegramSent(signalId, at);
      const evidence = evidenceJournal.observeTelegram('sent', { ...signalEvidenceFields(calibrationStore.get(signalId)), alertType, at, timing: timing ?? null });
      if (evidence?.eventId) calibrationStore.markTelegramEvidence(signalId, { sentEventId: evidence.eventId });
    }
    if (event === 'delivery' || event === 'failed') evidenceJournal.observeTelegram(event, { ...signalEvidenceFields(signal), signalId: resolvedSignalId, candidateId: signal?.candidateId ?? item?.id ?? null, alertType, at, timing: timing ?? null, error: error ? String(error).slice(0, 300) : null });
    if (event === 'manual-requested') evidenceJournal.observeManual('MANUAL_VERIFY_REQUESTED', { ...signalEvidenceFields(signal), signalId: resolvedSignalId, candidateId: signal?.candidateId ?? item?.id ?? null, manualObservedAt: at });
    return null;
  },
  onCalibrationVerify: ({ signalId, manualObservedAt, actualBookmakerOdds }) => {
    const signal = calibrationStore.get(signalId);
    if (!signal) return { error: 'NOT_FOUND' };
    const book = signal.polymarketTokenId && typeof polymarketConnector.getCachedOrderBook === 'function' ? polymarketConnector.getCachedOrderBook(signal.polymarketTokenId) : null;
    const result = calibrationStore.verify(signalId, { observedAt: manualObservedAt, actualBookmakerOdds, polymarketBook: book });
    evidenceJournal.observeManual('MANUAL_VERIFY_RESULT', { ...signalEvidenceFields(signal), signalId, manualObservedAt, actualBookmakerOdds, polymarketVerification: book ? 'LOCAL_CACHE' : 'UNAVAILABLE', result });
    return result;
  },
  runtimePort: settings.port,
  onAlertPreferencesChange: ({ enabled, verifiedEnabled, testCandidatesEnabled, minEdge, bookmakers, disciplines, phases }) => {
    settings.alertsEnabled = settings.alertsHardDisabled ? false : enabled;
    settings.alertVerifiedEnabled = verifiedEnabled;
    settings.alertTestCandidatesEnabled = testCandidatesEnabled;
    settings.alertMinEdge = minEdge;
    settings.alertBookmakers = bookmakers ?? [];
    settings.alertDisciplines = disciplines ?? [];
    settings.alertPhases = phases ?? [];
    repository.setPreference('telegram_alerts', { enabled, verifiedEnabled, testCandidatesEnabled, minEdge, bookmakers: settings.alertBookmakers, disciplines: settings.alertDisciplines, phases: settings.alertPhases });
  }
});
const detector = new OpportunityDetector({ bookmakerConnector, polymarketConnector, repository, getSettings: () => settings });
shadowEngine = new ShadowEngine({
  getSettings: () => settings,
  getQuotes: () => bookmakerConnector.getNormalizedQuotes?.() ?? [],
  getMarkets: () => polymarketConnector.getCachedMarkets?.() ?? [],
  getBook: (tokenId) => polymarketConnector.getCachedOrderBook?.(tokenId),
  calculateDrafts: (quotes, books, now) => detector.buildDrafts(quotes, books, now),
  linkSnapshot: (snapshot) => evidenceJournal.captureSignalReference(snapshot, snapshot.decisionAt),
  sourceConnected: () => {
    const b = bookmakerConnector.getStatus?.(), p = polymarketConnector.getStatus?.();
    return b?.connected === true && b.streamNeedsResync !== true && p?.connected === true && p.streamNeedsResync !== true;
  },
  emit: (type, payload) => {
    const event = evidenceJournal.observeShadowEvent(type, payload);
    if (type === 'SHADOW_EXECUTION') broadcast({ type: 'shadow-alert', data: payload });
    if ((type === 'READY_TO_ACT' && event?.eventId) || type === 'PLAN_INVALIDATED') broadcast({ type: 'shadow-plan', data: payload });
    return event;
  }
});
assistedCanary = new AssistedCanaryEngine({
  enabled: settings.assistedCanaryEnabled,
  rehearsalEnabled: settings.assistedCanaryRehearsal,
  getSettings: () => settings,
  getTrace: (shadowId) => [...shadowEngine.active.values()].find((trace) => trace.shadow?.shadowId === shadowId) ?? null,
  verifySnapshot: (snapshot) => shadowEngine.verifySnapshot(snapshot),
  verifyAcceptedBookmakerSnapshot: (snapshot) => shadowEngine.verifyAcceptedBookmakerSnapshot(snapshot),
  getBookmakerWindowEvidence: (snapshot) => shadowEngine.bookmakerWindowEvidence(snapshot),
  getProviderHealth: () => ({
    bookmaker: bookmakerConnector.getStatus?.() ?? null,
    polymarket: polymarketConnector.getStatus?.() ?? null
  }),
  evidenceHealthy: () => {
    const status = evidenceJournal.getStatus();
    return status.enabled === true && status.active === true && status.failures === 0
      && status.droppedEvents === 0 && !status.lastError;
  },
  record: (type, payload) => evidenceJournal.recordEvent(type, payload, { source: 'assisted-canary' }),
  realAdapter: realPolymarketCanary,
  intentStore: canaryIntentStore
});
detector.onDecision = () => {
  if (stopping) return;
  try { shadowEngine.prepare(); shadowEngine.evaluate(new Set(shadowEngine.prepared.keys())); }
  catch (error) { evidenceJournal.observeError('shadow-preparation', error); }
};
hotDecisionScheduler = createShadowRefreshScheduler({ refresh: (work) => {
  if (stopping) return;
  try { shadowEngine.sourceChanged(work); } catch (error) { evidenceJournal.observeError('hot-decision', error); }
} });
// Cached checkpoint evaluation performs no requests and never substitutes the
// checkpoint time for the provider source timestamp.
const shadowCheckpointTimer = setInterval(() => {
  try { shadowEngine.tick(); } catch (error) { evidenceJournal.observeError('shadow-checkpoint', error); }
}, 50);
shadowCheckpointTimer.unref();
const executionEngine = new ExecutionEngine({ detector, repository, getSettings: () => settings, polymarketTrader });
const initialBookmakerStatus = bookmakerConnector.getStatus?.() ?? null;
evidenceJournal.start({
  safety: { paperMode: settings.paperMode, liveTradingEnabled: settings.liveTradingEnabled, autoExecution: settings.autoExecution },
  health: { bookmaker: initialBookmakerStatus, polymarket: polymarketConnector.getStatus?.() ?? null },
  baseline: { apiSport: initialBookmakerStatus ? { restRequestsSession: initialBookmakerStatus.restRequestsSession ?? null, wsFrames: initialBookmakerStatus.wsFrames ?? null, wsOddsDeltas: initialBookmakerStatus.wsOddsDeltas ?? null } : null }
});
if (assistedCanary.realCanaryConfigured()) {
  await assistedCanary.reconcileUnresolvedIntents();
}
const wsClients = new Set();
const publicDirectory = resolve('web');
let refreshInFlight = false;
let lastRefreshStartedAt = 0;
let lastSuccessfulRefreshAt = 0;
let lastRefreshDurationMs = null;
let lastRefreshError = null;
let realtimeCoordinator = null;
let lastWsOddsScanStartedAt = 0;
let lastWsOddsScanLatencyMs = null;
let lastWsOddsScanDeltaCount = 0;
const browserTimingSamples = [];
const pipelineTimingSamples = [];

const isPositiveOpportunity = (item) => item?.status === 'EXECUTABLE'
  ? Number(item?.executableEdge) > 0 && Number(item?.potentialProfitRub) > 0
  : Number(item?.rawArbRoiPct) > 0;
const publicOpportunities = (opportunities, now = Date.now()) => filterOpportunityFeed(opportunities.filter(isPositiveOpportunity), settings.minOpportunityEdge)
  .map((item) => {
    const manualVerification = manualVerificationReady(item, { now, maxQuoteAgeMs: settings.maxQuoteAgeMs, minOpportunityEdge: settings.minOpportunityEdge });
    return manualVerification ? { ...item, manualVerificationStatus: manualVerification.status, manualVerification } : item;
  });
const OPPORTUNITY_HISTORY_RETENTION_MS = 30_000;
const publicOpportunityHistory = (now = Date.now()) => filterOpportunityFeed(
  repository.listOpportunities({ includeDisappeared: true, includeStale: true, seenSince: now - OPPORTUNITY_HISTORY_RETENTION_MS })
    .filter(isPositiveOpportunity)
    .filter((item) => (item.lifecycleStatus === 'DISAPPEARED' || item.status === 'STALE') && Number.isFinite(Number(item.lastSeen))
      && now - Number(item.lastSeen) <= OPPORTUNITY_HISTORY_RETENTION_MS),
  settings.minOpportunityEdge
);

function bookmakerOrientationCandidates(bookmakers = ['marathon', 'melbet', 'pari']) {
  return buildBookmakerOrientationCandidates(
    bookmakerConnector.getNormalizedQuotes?.() ?? [],
    {
      maxQuoteAgeMs: settings.maxQuoteAgeMs,
      bookmakers,
      eventOrientationResolver: createBookmakerEventOrientationResolver(
        [...marathonOrientationStore.list(), ...bookmakerOrientationStore.list()],
        { maxQuoteAgeMs: settings.maxQuoteAgeMs }
      )
    }
  );
}

function marathonOrientationCandidates() {
  return bookmakerOrientationCandidates(['marathon']);
}

function recordPipelineTiming(trigger, detectorTiming, publishedAt) {
  if (!trigger || !detectorTiming) return;
  const apiTrigger = trigger.wsOddsTrigger ?? (trigger.source === 'api-sport' ? trigger : null);
  const pmTrigger = trigger.polymarketTrigger ?? (trigger.source === 'polymarket' ? trigger : null);
  const source = apiTrigger && pmTrigger ? 'merged' : apiTrigger ? 'api-sport' : pmTrigger ? 'polymarket' : 'unknown';
  const sourceTimestamp = Math.max(
    ...(apiTrigger?.winnerQuotes ?? []).map((quote) => Number(quote.sourceTimestamp)).filter(Number.isFinite),
    ...(pmTrigger?.changes ?? []).map((change) => Number(change.sourceTimestamp)).filter(Number.isFinite),
    Number(apiTrigger?.frameSourceTimestamp) || 0,
    0
  ) || null;
  const sample = normalizePipelineTiming({
    source,
    sourceTimestamp,
    frameReceivedAt: trigger.deltaReceivedAt ?? apiTrigger?.frameReceivedAt ?? pmTrigger?.frameReceivedAt ?? trigger.receivedAt,
    cacheMutatedAt: apiTrigger?.cacheMutatedAt ?? pmTrigger?.receivedAt ?? trigger.deltaReceivedAt,
    quoteNormalizedAt: apiTrigger?.quoteNormalizedAt ?? trigger.deltaReceivedAt,
    coalescingEndAt: trigger.coalescingEndAt ?? apiTrigger?.coalescingEndAt ?? pmTrigger?.coalescingEndAt,
    queueEnteredAt: trigger.queueEnteredAt,
    scanStartedAt: detectorTiming.startedAt,
    marketDataReadyAt: detectorTiming.marketDataReadyAt,
    draftsBuiltAt: detectorTiming.draftsBuiltAt,
    lookupFinishedAt: detectorTiming.lookupFinishedAt,
    matchingMs: detectorTiming.matchingMs,
    calculatorMs: detectorTiming.calculatorMs,
    calculatorFinishedAt: detectorTiming.calculatorFinishedAt,
    criticalPersistenceFinishedAt: detectorTiming.criticalPersistenceFinishedAt,
    scanFinishedAt: detectorTiming.scanFinishedAt,
    publishedAt
  });
  pipelineTimingSamples.push(sample);
  if (pipelineTimingSamples.length > 1_000) pipelineTimingSamples.shift();
}

async function performRefreshAndBroadcast({ wsOddsTrigger = null, polymarketTrigger = null, timing = null } = {}) {
  if (stopping) return;
  const realtimeTrigger = wsOddsTrigger ?? polymarketTrigger;
  refreshInFlight = true;
  lastRefreshStartedAt = Date.now();
  if (wsOddsTrigger) {
    lastWsOddsScanStartedAt = lastRefreshStartedAt;
    lastWsOddsScanLatencyMs = Number.isFinite(wsOddsTrigger.receivedAt)
      ? Math.max(0, lastRefreshStartedAt - wsOddsTrigger.receivedAt)
      : null;
    lastWsOddsScanDeltaCount = wsOddsTrigger.deltaCount;
  }
  try {
    const opportunities = await detector.refresh({
      scopedQuotes: wsOddsTrigger?.winnerQuotes,
      polymarketTokenIds: polymarketTrigger?.changes?.map((change) => change.tokenId)
    });
    if (stopping) return;
    evidenceJournal.observeOpportunities(opportunities, {
      settings,
      health: {
        bookmaker: bookmakerConnector.getStatus?.() ?? null,
        polymarket: polymarketConnector.getStatus?.() ?? null,
        notifications: notifier.getStatus?.() ?? null
      }
    });
    void notifier.notifyOpportunities(opportunities, Date.now(), { maxQuoteAgeMs: settings.maxQuoteAgeMs });
    executionEngine.advancePaperExecutions();
    lastRefreshError = null;
    const generatedAt = Date.now();
    broadcast({ type: 'opportunities', data: { opportunities: publicOpportunities(opportunities), history: publicOpportunityHistory(), diagnostics: repository.listDiagnostics(50), quality: repository.listOpportunityQuality(100), events: detector.getSourceEvents(), stats: getStats(opportunities), generatedAt } });
    lastSuccessfulRefreshAt = Date.now();
    recordPipelineTiming(timing ?? realtimeTrigger, detector.getLastRefreshTiming(), lastSuccessfulRefreshAt);
    broadcast({ type: 'executions', data: repository.listExecutions() });
  } catch (error) {
    lastRefreshError = String(error?.message ?? error).slice(0, 500);
    evidenceJournal.observeError('refresh', error);
    console.error('Live refresh failed:', error);
    broadcast({ type: 'error', data: { message: 'Live refresh failed.' } });
  } finally {
    lastRefreshDurationMs = Date.now() - lastRefreshStartedAt;
    refreshInFlight = false;
  }
}

function refreshAndBroadcast({ wsOddsTrigger = null, polymarketTrigger = null } = {}) {
  if (stopping) return Promise.resolve();
  if (!realtimeCoordinator) return Promise.resolve();
  if (wsOddsTrigger || polymarketTrigger) {
    return realtimeCoordinator.requestRealtime({ wsOddsTrigger, polymarketTrigger });
  } else {
    return realtimeCoordinator.requestFallback();
  }
}

const mergeApiSportDelta = (previous, next) => {
  const quotes = new Map();
  for (const quote of previous?.winnerQuotes ?? []) quotes.set(String(quote.id ?? `${quote.providerEventId}|${quote.providerOutcomeKey ?? quote.outcomeId ?? quote.outcome}`), quote);
  for (const quote of next?.winnerQuotes ?? []) quotes.set(String(quote.id ?? `${quote.providerEventId}|${quote.providerOutcomeKey ?? quote.outcomeId ?? quote.outcome}`), quote);
  return { ...previous, ...next, winnerQuotes: [...quotes.values()] };
};
const mergePolymarketDelta = (previous, next) => {
  const changes = new Map();
  for (const change of previous?.changes ?? []) if (change?.tokenId) changes.set(String(change.tokenId), change);
  for (const change of next?.changes ?? []) if (change?.tokenId) changes.set(String(change.tokenId), change);
  return { ...previous, ...next, changes: [...changes.values()] };
};

const wsOddsRefreshScheduler = createWsOddsRefreshScheduler({
  delayMs: 200,
  merge: mergeApiSportDelta,
  refresh: (wsOddsTrigger) => refreshAndBroadcast({ wsOddsTrigger: { ...wsOddsTrigger, source: 'api-sport', frameReceivedAt: wsOddsTrigger.receivedAt } })
});
polymarketRefreshScheduler = createWsOddsRefreshScheduler({
  delayMs: 200,
  merge: mergePolymarketDelta,
  refresh: (polymarketTrigger) => refreshAndBroadcast({ polymarketTrigger: { ...polymarketTrigger, source: 'polymarket', frameReceivedAt: polymarketTrigger.receivedAt } })
});
realtimeCoordinator = createRealtimeRefreshState({
  runRealtime: async (work) => performRefreshAndBroadcast({ ...work, timing: work }),
  runFallback: async () => performRefreshAndBroadcast()
});

function heartbeatPayload() {
  const services = buildHealthServices({
    bookmaker: bookmakerConnector.getStatus?.(),
    polymarket: polymarketConnector.getStatus?.(),
    trading: polymarketTrader.getStatus(),
    notifications: notifier.getStatus(),
    fx: fxState,
    evidenceJournal: evidenceJournal.getStatus(),
    storage: storagePressureGuard.getStatus({ evidenceFile: resolve('data', 'evidence', `${evidenceJournal.sessionId}.jsonl`), archiveDirectory: resolve('data', 'evidence-archive'), extra: { retention: { ephemeralJournalMaxBytes: settings.evidenceJournalEphemeralMaxBytes, pressureThresholdBytes: settings.storagePressureThresholdBytes, guardCheckIntervalMs: settings.storageGuardCheckIntervalMs } } }),
    browserTiming: summarizeBrowserTimings(browserTimingSamples),
    pipelineTiming: summarizePipelineTimings(pipelineTimingSamples)
  });
  return {
    now: Date.now(),
    operational: { hotScheduler: hotDecisionScheduler?.getMetrics(), eventLoopDelayMs: {
      p50: eventLoopDelay.percentile(50) / 1e6, p90: eventLoopDelay.percentile(90) / 1e6, max: eventLoopDelay.max / 1e6
    }, stopping },
    safety: {
      paperMode: settings.paperMode === true,
      liveTradingEnabled: settings.liveTradingEnabled === true,
      autoExecution: settings.autoExecution === true
    },
    refreshInFlight: realtimeCoordinator?.active ?? refreshInFlight,
    lastRefreshStartedAt: lastRefreshStartedAt || null,
    lastSuccessfulRefreshAt: lastSuccessfulRefreshAt || null,
    lastRefreshDurationMs,
    lastRefreshError,
    lastWsOddsScanStartedAt: lastWsOddsScanStartedAt || null,
    lastWsOddsScanLatencyMs,
    lastWsOddsScanDeltaCount,
    realtimeRefresh: realtimeCoordinator?.getMetrics() ?? null,
    evidenceStore: evidenceStoreStatus,
    lastEvidenceStoreMaintenance,
    services,
    evidenceJournal: evidenceJournal.getStatus()
  };
}

function getStats(opportunities = detector.list()) {
  const active = opportunities.filter((item) => item.lifecycleStatus !== 'DISAPPEARED');
  const positive = active.filter(isPositiveOpportunity);
  const executable = positive.filter((item) => item.status === 'EXECUTABLE');
  const lifecycle = Object.fromEntries(['NEW', 'ACTIVE', 'UPDATED'].map((status) => [status.toLowerCase(), positive.filter((item) => item.lifecycleStatus === status).length]));
  return {
    opportunities: positive.length,
    hiddenUnprofitable: active.length - positive.length,
    executable: executable.length,
    lifecycle,
    peakExecutableEdge: positive.reduce((peak, item) => Math.max(peak, item.peakEdge ?? 0), 0),
    averageLifetimeMs: positive.length
      ? positive.reduce((total, item) => total + (item.lifetimeMs ?? 0), 0) / positive.length
      : 0,
    connected: { bookmaker: bookmakerConnector.getStatus?.().connected ?? true, polymarket: polymarketConnector.getStatus?.().connected ?? false },
    sources: { bookmaker: bookmakerConnector.getStatus?.().source ?? 'mock', polymarket: polymarketConnector.getStatus?.().source ?? 'unknown' },
    ...calculatePaperStats(repository.listPaperExecutionsSince(paperStatsResetAt), paperStatsResetAt)
  };
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      if (requiresOperatorAuthorization(request.method, url.pathname, settings)) {
        const authorization = authorizeOperatorRequest(request, {
          token: process.env.ARBPULSE_OPERATOR_AUTH_TOKEN,
          port: settings.port
        });
        if (!authorization.ok) {
          if (authorization.challenge) response.setHeader('WWW-Authenticate', authorization.challenge);
          json(response, authorization.status, { error: authorization.error });
          return;
        }
      }
      await handleApi(request, response, url);
      return;
    }
    if (url.pathname.startsWith('/utils/')) {
      serveUtils(response, url.pathname);
      return;
    }
    serveStatic(response, url.pathname === '/verify/latest' || url.pathname.startsWith('/verify/') ? '/verify.html' : url.pathname === '/analysis' ? '/analysis.html' : url.pathname === '/analysis/evidence' ? '/evidence.html' : url.pathname.startsWith('/analysis/replay') ? '/replay.html' : url.pathname);
  } catch (error) {
    console.error('Request failed:', error);
    json(response, 500, { error: 'INTERNAL_ERROR', message: 'Unexpected server error.' });
  }
});

server.on('upgrade', (request, socket, head) => {
  if (stopping) return socket.destroy();
  const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`);
  if (url.pathname !== '/ws/opportunities' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }
  const key = request.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '', ''
  ].join('\r\n'));
  wsClients.add(socket);
  socket.on('close', () => wsClients.delete(socket));
  socket.on('error', () => wsClients.delete(socket));
  handleWebSocketControls(socket, head);
  const opportunities = detector.list();
  sendWebSocket(socket, { type: 'opportunities', data: { opportunities: publicOpportunities(opportunities), history: publicOpportunityHistory(), diagnostics: repository.listDiagnostics(50), quality: repository.listOpportunityQuality(100), events: detector.getSourceEvents(), stats: getStats(opportunities), generatedAt: lastSuccessfulRefreshAt || null } });
});

async function handleApi(request, response, url) {
  const { pathname } = url;
  if (request.method === 'GET' && pathname === '/api/health') {
    const runtime = heartbeatPayload();
    json(response, 200, { status: 'ok', mode: settings.paperMode ? 'paper' : settings.liveTradingEnabled ? 'live' : 'read-only', services: runtime.services, runtime, now: Date.now() });
    return;
  }
  if (request.method === 'GET' && pathname === '/api/diagnostics/browser-timing') return json(response, 200, summarizeBrowserTimings(browserTimingSamples));
  if (request.method === 'GET' && pathname === '/api/diagnostics/pipeline-timing') return json(response, 200, summarizePipelineTimings(pipelineTimingSamples));
  if (request.method === 'GET' && pathname === '/api/diagnostics/api-sport-requests') {
    return json(response, 200, bookmakerConnector.getRestRequestDiagnostics?.() ?? {
      restRequestsSession: 0, restRequestsToday: 0, wsFrames: 0, wsOddsDeltas: 0,
      targetedEventRefreshSupported: false, documentedRequestShape: 'UNAVAILABLE', byReason: {}, recent: []
    });
  }
  if (request.method === 'GET' && pathname === '/api/diagnostics/storage') {
    return json(response, 200, storagePressureGuard.getStatus({
      evidenceFile: resolve('data', 'evidence', `${evidenceJournal.sessionId}.jsonl`),
      archiveDirectory: resolve('data', 'evidence-archive'),
      extra: { retention: { ephemeralJournalMaxBytes: settings.evidenceJournalEphemeralMaxBytes, pressureThresholdBytes: settings.storagePressureThresholdBytes, guardCheckIntervalMs: settings.storageGuardCheckIntervalMs }, evidenceJournal: evidenceJournal.getStatus(), evidenceStore: evidenceStoreStatus }
    }));
  }
  if (request.method === 'GET' && pathname === '/api/evidence/ready/latest') {
    const snapshot = evidenceJournal.latestReadySnapshot?.() ?? null;
    return snapshot ? json(response, 200, snapshot) : json(response, 404, { error: 'READY_SNAPSHOT_NOT_FOUND' });
  }
  if (request.method === 'GET' && pathname === '/api/shadow/report') return json(response, 200, shadowEngine.report());
  if (request.method === 'GET' && pathname === '/api/shadow/summary') return json(response, 200, summarizeShadowReport(shadowEngine.report()));
  if (request.method === 'GET' && pathname === '/api/canary') {
    await assistedCanary.refreshRealReadiness();
    return json(response, 200, assistedCanary.status());
  }
  if (request.method === 'POST' && pathname === '/api/canary/preflight') {
    const payload = await readJson(request);
    const shadowId = String(payload.shadowId ?? '');
    const result = assistedCanary.preflight({ shadowId, displayedOdds: payload.displayedOdds,
      readyDisplayedAt: payload.readyDisplayedAt, operatorTiming: operatorTiming.getSample(shadowId) });
    operatorTiming.recordCanary(result.status?.current);
    return json(response, result.ok ? 200 : 409, result);
  }
  const canaryAction = pathname.match(/^\/api\/canary\/([^/]+)\/(book-accepted|book-accepted-exact|book-accepted-different|book-rejected|abort|simulate-pm|confirm-real-pm|reconcile)$/);
  if (request.method === 'POST' && canaryAction) {
    const canaryId = decodeURIComponent(canaryAction[1]);
    const action = canaryAction[2];
    const payload = await readJson(request);
    let result;
    if (action === 'book-accepted') result = assistedCanary.bookAccepted(canaryId, payload);
    else if (action === 'book-accepted-exact') result = assistedCanary.bookAcceptedExact(canaryId, payload);
    else if (action === 'book-accepted-different') result = assistedCanary.bookAcceptedDifferent(canaryId, payload);
    else if (action === 'book-rejected') result = assistedCanary.bookRejected(canaryId, payload.reason);
    else if (action === 'abort') result = assistedCanary.abortByOperator(canaryId);
    else if (action === 'simulate-pm') result = assistedCanary.simulatePmExecution(canaryId, payload.outcome);
    else if (action === 'confirm-real-pm') result = await assistedCanary.confirmRealPmHedge(canaryId, {
      ticketId: payload.ticketId,
      confirmationDigest: payload.confirmationDigest,
      operatorConfirmed: payload.operatorConfirmed === true
    });
    else result = assistedCanary.reconcileSettlement(canaryId, payload.note);
    operatorTiming.recordCanary(result.status?.current);
    return json(response, result.ok ? 200 : 409, result);
  }
  if (request.method === 'GET' && pathname === '/api/preparation') return json(response, 200, shadowEngine.preparationReport().events);
  if (request.method === 'GET' && pathname === '/api/preparation/summary') return json(response, 200, shadowEngine.preparationReport());
  if (request.method === 'POST' && pathname === '/api/preparation/orientation') {
    if (!shadowEngine.safe()) return json(response, 409, { error: 'PAPER_MODE_REQUIRED' });
    const payload = await readJson(request);
    const event = shadowEngine.preparationReport().events.find((e) => e.preparationId === payload.preparationId);
    if (!event) return json(response, 404, { error: 'EXACT_PREPARATION_NOT_FOUND' });
    const confirmation = validateEventOrientationConfirmation(event, payload);
    if (!confirmation.ok) return json(response, 409, { error: confirmation.error });
    const store = event.bookmakerSlug === 'marathon' ? marathonOrientationStore : bookmakerOrientationStore;
    const observation = store.append({ ...event, w1Team: confirmation.w1Team, w2Team: confirmation.w2Team,
      manualMappingConfirmed: true, actualFirstOutcomeTeam: confirmation.w1Team, verificationTimestamp: Date.now(), note: 'Operator explicitly confirmed both participant identities for this exact event/market/bookmaker.' });
    let refreshed = false;
    try {
      const refreshedQuotes = bookmakerConnector.refreshOrientationEvidence?.() ?? [];
      const exactQuotes = refreshedQuotes.filter((quote) => String(quote.bookmakerSlug ?? '').toLowerCase() === String(event.bookmakerSlug ?? '').toLowerCase()
        && String(quote.providerEventId ?? '') === String(event.providerEventId ?? '')
        && String(quote.marketId ?? '') === String(event.marketId ?? '')
        && String(quote.homeTeam ?? '') === String(event.homeTeam ?? '')
        && String(quote.awayTeam ?? '') === String(event.awayTeam ?? ''));
      if (exactQuotes.length) await detector.refresh({ scopedQuotes: exactQuotes });
      shadowEngine.prepare();
      shadowEngine.evaluate(new Set(shadowEngine.prepared.keys()));
      refreshed = exactQuotes.length > 0;
    } catch { /* Durable evidence remains valid; the next normal refresh reapplies it. */ }
    return json(response, 200, { observation, scope: 'BOOKMAKER_EVENT_MARKET_TEAMS', refreshed, executionEnabled: false });
  }
  if (request.method === 'POST' && pathname === '/api/preparation/window') {
    const payload = await readJson(request);
    const result = shadowEngine.acknowledgeWindow(payload.preparationId, {
      prepared: payload.prepared === true,
      operatorConfirmed: payload.operatorConfirmed === true,
      expectedIdentity: payload.expectedIdentity
    });
    return json(response, result.ok ? 200 : 409, { ...result, operatorAcknowledgementOnly: true, executionEnabled: false });
  }
  if (request.method === 'GET' && pathname === '/api/diagnostics/operator-timing') return json(response, 200, operatorTiming.report());
  if (request.method === 'POST' && pathname === '/api/shadow/operator-event') {
    const payload = await readJson(request);
    const trace = [...shadowEngine.active.values()].find((t) => t.shadow?.shadowId === payload.shadowId);
    const sample = trace && operatorTiming.record(payload.shadowId, trace.shadow.planAt, payload.action);
    if (sample) evidenceJournal.observeShadowEvent('OPERATOR_ACTION', { ...sample, action: payload.action });
    return json(response, sample ? 202 : 409, { accepted: Boolean(sample) });
  }
  if (request.method === 'GET' && pathname === '/api/shadow/workspace') {
    const traces = shadowEngine.report().traces.filter((t) => t.shadow);
    const trace = traces.at(-1) ?? null;
    return json(response, 200, trace ? { ...trace, capitalScales: shadowEngine.capitalScales(trace.shadow.snapshot) } : null);
  }
  if (request.method === 'POST' && pathname === '/api/shadow/prepare') {
    const payload = await readJson(request);
    const plan = shadowEngine.prepareOrder(String(payload.shadowId ?? ''));
    return json(response, plan.state === 'READY_TO_SUBMIT' ? 200 : 409, plan);
  }
  if (request.method === 'POST' && pathname === '/api/shadow/prepare-trade') {
    const payload = await readJson(request);
    const shadowId = String(payload.shadowId ?? '');
    const trace = [...shadowEngine.active.values()].find((t) => t.shadow?.shadowId === shadowId);
    if (trace) operatorTiming.record(shadowId, trace.shadow.planAt, 'T_PREPARE_TRADE');
    const plan = shadowEngine.prepareTrade(shadowId, { capitalRub: payload.capitalRub ?? null });
    if (trace && plan.state === 'READY_TO_ACT') {
      const sample = operatorTiming.record(shadowId, trace.shadow.planAt, 'T_PLAN_READY', plan);
      evidenceJournal.observeShadowEvent('OPERATOR_ACTION', { ...sample, action: 'T_PLAN_READY' });
    }
    return json(response, plan.state === 'READY_TO_ACT' ? 200 : 409, plan);
  }
  if (request.method === 'POST' && pathname === '/api/diagnostics/browser-timing') {
    const payload = await readJson(request);
    const sample = normalizeBrowserTiming(payload);
    browserTimingSamples.push(sample);
    if (browserTimingSamples.length > 1_000) browserTimingSamples.shift();
    return json(response, 202, { accepted: true, sample });
  }
  if (request.method === 'GET' && pathname === '/api/settings') return json(response, 200, publicSettings(settings, { fx: fxState, paperStatsResetAt }));
  if (request.method === 'PUT' && pathname === '/api/settings') {
    const payload = await readJson(request);
    updateSettings(payload);
    void refreshAndBroadcast().catch(err => { console.error('Initial refresh failed:', err.message); });
    return json(response, 200, publicSettings(settings, { fx: fxState, paperStatsResetAt }));
  }
  if (request.method === 'POST' && pathname === '/api/paper/stats/reset') {
    if (!settings.paperMode || settings.liveTradingEnabled || settings.autoExecution) return json(response, 409, { error: 'PAPER_MODE_REQUIRED' });
    paperStatsResetAt = resetPaperStats(repository);
    const stats = getStats();
    broadcast({ type: 'paper-stats', data: stats });
    return json(response, 200, { resetAt: paperStatsResetAt, stats, historyPreserved: true });
  }
  if (request.method === 'POST' && pathname === '/api/telegram/test') {
    if (!notifier.isConfigured()) return json(response, 409, { error: 'TELEGRAM_NOT_CONFIGURED', message: 'Telegram is not configured.' });
    await notifier.sendConnectionTest();
    return json(response, 200, { sent: true });
  }
  const calibrationSignalMatch = pathname.match(/^\/api\/calibration\/signals\/([^/]+)$/);
  if (request.method === 'GET' && calibrationSignalMatch) {
    const signal = calibrationStore.get(decodeURIComponent(calibrationSignalMatch[1]));
    return signal ? json(response, 200, signal) : json(response, 404, { error: 'NOT_FOUND' });
  }
  if (request.method === 'GET' && pathname === '/api/calibration/report') return json(response, 200, calibrationStore.report());
  if (request.method === 'GET' && pathname === '/api/marathon-orientation/candidates') return json(response, 200, marathonOrientationCandidates());
  if (request.method === 'GET' && pathname === '/api/marathon-orientation/report') return json(response, 200, marathonOrientationStore.report());
  if (request.method === 'GET' && pathname === '/api/bookmaker-orientation/candidates') return json(response, 200, bookmakerOrientationCandidates());
  if (request.method === 'GET' && pathname === '/api/bookmaker-orientation/report') return json(response, 200, {
    marathon: marathonOrientationStore.report(),
    other: bookmakerOrientationStore.report()
  });
  if (request.method === 'POST' && (pathname === '/api/marathon-orientation/verify' || pathname === '/api/bookmaker-orientation/verify')) {
    if (!settings.paperMode || settings.liveTradingEnabled || settings.autoExecution) return json(response, 409, { error: 'PAPER_MODE_REQUIRED' });
    const payload = await readJson(request);
    const requestedBookmaker = String(payload.bookmakerSlug ?? payload.bookmaker ?? '').toLowerCase();
    const candidates = pathname === '/api/marathon-orientation/verify'
      ? marathonOrientationCandidates()
      : bookmakerOrientationCandidates();
    const candidate = candidates.find((row) => row.candidateId === String(payload.candidateId ?? ''));
    if (!candidate || (requestedBookmaker && candidate.bookmakerSlug !== requestedBookmaker)) return json(response, 404, { error: 'ORIENTATION_CANDIDATE_NOT_FOUND' });
    if ([candidate.homeTeam, candidate.awayTeam].includes(payload.actualFirstOutcomeTeam) && payload.operatorConfirmed !== true)
      return json(response, 409, { error: 'OPERATOR_CONFIRMATION_REQUIRED' });
    const store = candidate.bookmakerSlug === 'marathon' ? marathonOrientationStore : bookmakerOrientationStore;
    const row = store.append({
      ...candidate,
      bookmakerSlug: candidate.bookmakerSlug,
      actualFirstOutcomeTeam: payload.actualFirstOutcomeTeam,
      actualHomeOdds: payload.actualHomeOdds,
      actualAwayOdds: payload.actualAwayOdds,
      verificationTimestamp: payload.verificationTimestamp,
      note: payload.note
    });
    // Re-run the normal PAPER detector once so event-specific evidence becomes
    // visible immediately. This never changes production orientation rules or
    // enables execution; it only refreshes the existing local opportunity view.
    let refreshed = false;
    try { bookmakerConnector.refreshOrientationEvidence?.(); shadowEngine.prepare(); shadowEngine.evaluate(new Set(shadowEngine.prepared.keys())); refreshed = true; } catch { /* Evidence is saved even if the local view is temporarily unavailable. */ }
    return json(response, 200, { observation: row, report: store.report(), refreshed });
  }
  if (request.method === 'GET' && pathname === '/api/analysis') { const { loadEvidence } = await import('../scripts/paper-evidence.js'); return json(response, 200, await loadEvidence()); }
  if (request.method === 'GET' && pathname === '/api/calibration/latest') return json(response, 200, calibrationStore.listUnresolved());
  if (request.method === 'POST' && pathname === '/api/calibration/verify') {
    if (!settings.paperMode || settings.liveTradingEnabled || settings.autoExecution) return json(response, 409, { error: 'PAPER_MODE_REQUIRED' });
    const payload = await readJson(request);
    const signal = calibrationStore.get(String(payload.signalId ?? ''));
    if (!signal) return json(response, 404, { error: 'NOT_FOUND' });
    const book = signal.polymarketTokenId && typeof polymarketConnector.getCachedOrderBook === 'function' ? polymarketConnector.getCachedOrderBook(signal.polymarketTokenId) : null;
    const observedAt = Number(payload.observedAt) || Date.now();
    evidenceJournal.observeManual('MANUAL_VERIFY_REQUESTED', { ...signalEvidenceFields(signal), signalId: signal.signalId, manualObservedAt: observedAt, channel: 'web' });
    const result = calibrationStore.verify(signal.signalId, { observedAt, actualBookmakerOdds: payload.actualBookmakerOdds, note: payload.note, polymarketBook: book });
    evidenceJournal.observeManual('MANUAL_VERIFY_RESULT', { ...signalEvidenceFields(signal), signalId: signal.signalId, manualObservedAt: observedAt, channel: 'web', polymarketVerification: book ? 'LOCAL_CACHE' : 'UNAVAILABLE', result });
    return json(response, 200, result);
  }
  if (request.method === 'GET' && pathname === '/api/events') {
    return json(response, 200, detector.getSourceEvents());
  }
  if (request.method === 'GET' && pathname === '/api/markets') return json(response, 200, await polymarketConnector.getMarkets());
  if (request.method === 'GET' && pathname === '/api/quotes') {
    return json(response, 200, detector.list().map((item) => ({ id: item.id, bookmaker: item.bookmaker, polymarket: item.polymarket, quoteAgeMs: item.quoteAgeMs })));
  }
  if (request.method === 'GET' && pathname === '/api/opportunities') {
    const opportunities = detector.list({
      includeDisappeared: url.searchParams.get('includeDisappeared') === 'true',
      includeStale: url.searchParams.get('includeStale') === 'true'
    });
    return json(response, 200, { opportunities: publicOpportunities(opportunities), history: publicOpportunityHistory(), stats: getStats(opportunities), generatedAt: lastSuccessfulRefreshAt || null });
  }
  if (request.method === 'GET' && pathname === '/api/diagnostics') {
    return json(response, 200, repository.listDiagnostics(url.searchParams.get('limit') ?? 100));
  }
  if (request.method === 'GET' && pathname === '/api/diagnostics/funnel') {
    const { getFunnelSummary } = await import('../diagnostics/funnel.js');
    return json(response, 200, getFunnelSummary());
  }
  if (request.method === 'GET' && pathname === '/api/quality') {
    return json(response, 200, repository.listOpportunityQuality(url.searchParams.get('limit') ?? 100));
  }
  const opportunityMatch = pathname.match(/^\/api\/opportunities\/([^/]+)$/);
  const opportunityVerifyMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/verify$/);
  if (request.method === 'POST' && opportunityVerifyMatch) {
    if (settings.paperMode !== true || settings.liveTradingEnabled === true || settings.autoExecution === true) return json(response, 409, { error: 'PAPER_MODE_REQUIRED' });
    const id = decodeURIComponent(opportunityVerifyMatch[1]);
    let verification = shadowEngine.verifyById(id);
    if (verification.reason === 'EDGE_GONE') {
      const previous = detector.get(id);
      if (previous) verification = shadowEngine.verifyById(previous.matchKey);
    }
    if (!verification.pass) return json(response, verification.reason === 'EDGE_GONE' ? 404 : 409, { error: verification.reason, verification, message: verification.detail });
    return json(response, 200, { opportunity: { ...verification.snapshot, id }, verifiedAt: Date.now(), revalidated: true, verification });
  }
  if (request.method === 'GET' && opportunityMatch) {
    const opportunity = detector.get(decodeURIComponent(opportunityMatch[1]));
    return opportunity ? json(response, 200, opportunity) : json(response, 404, { error: 'NOT_FOUND' });
  }
  if (request.method === 'POST' && pathname === '/api/execution/prepare') {
    const payload = await readJson(request);
    const result = await executionEngine.prepare(payload.opportunityId);
    return result.error ? json(response, 409, result) : json(response, 201, result);
  }
  const confirmationMatch = pathname.match(/^\/api\/execution\/([^/]+)\/confirm$/);
  if (request.method === 'POST' && confirmationMatch) {
    const result = await executionEngine.confirm(decodeURIComponent(confirmationMatch[1]));
    return result.error ? json(response, 409, result) : json(response, 200, result);
  }
  const executionMatch = pathname.match(/^\/api\/execution\/([^/]+)$/);
  if (request.method === 'GET' && executionMatch) {
    const execution = repository.getExecution(decodeURIComponent(executionMatch[1]));
    return execution ? json(response, 200, execution) : json(response, 404, { error: 'NOT_FOUND' });
  }
  if (request.method === 'GET' && pathname === '/api/history') return json(response, 200, repository.listExecutions());
  json(response, 404, { error: 'NOT_FOUND' });
}

function updateSettings(payload) {
  const numericKeys = ['bankRub', 'minOpportunityEdge', 'minExecutableEdge', 'minPotentialProfitRub', 'minExecutableStakeRub', 'maxQuoteAgeMs', 'maxBankPerOpportunityRub', 'maxSingleOrderRub', 'alertMinEdge'];
  for (const key of numericKeys) {
    if (!(key in payload)) continue;
    const value = Number(payload[key]);
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid setting: ${key}`);
    if (key === 'alertMinEdge' && value > 0.5) throw new Error(`Invalid setting: ${key}`);
    settings[key] = value;
  }
  if ('alertsEnabled' in payload) settings.alertsEnabled = settings.alertsHardDisabled ? false : payload.alertsEnabled === true;
  if ('alertVerifiedEnabled' in payload) settings.alertVerifiedEnabled = payload.alertVerifiedEnabled === true;
  if ('alertTestCandidatesEnabled' in payload) settings.alertTestCandidatesEnabled = payload.alertTestCandidatesEnabled === true;
  if ('alertBookmakers' in payload) settings.alertBookmakers = Array.isArray(payload.alertBookmakers) ? payload.alertBookmakers : String(payload.alertBookmakers).split(',').map(s => s.trim()).filter(Boolean);
  if ('alertDisciplines' in payload) settings.alertDisciplines = Array.isArray(payload.alertDisciplines) ? payload.alertDisciplines : String(payload.alertDisciplines).split(',').map(s => s.trim()).filter(Boolean);
  if ('alertPhases' in payload) settings.alertPhases = Array.isArray(payload.alertPhases) ? payload.alertPhases.map((item) => String(item).toLowerCase()) : String(payload.alertPhases).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  notifier.setAlertPreferences({ enabled: settings.alertsEnabled, verifiedEnabled: settings.alertVerifiedEnabled, testCandidatesEnabled: settings.alertTestCandidatesEnabled, minEdge: settings.alertMinEdge, bookmakers: settings.alertBookmakers, disciplines: settings.alertDisciplines, phases: settings.alertPhases });
  repository.setPreference('runtime_settings', Object.fromEntries(persistedSettingKeys.map((key) => [key, settings[key]])));
}

function readJson(request) {
  return new Promise((resolvePromise, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 100_000) reject(new Error('Request body too large.'));
    });
    request.on('end', () => {
      if (!body) return resolvePromise({});
      try { resolvePromise(JSON.parse(body)); } catch { reject(new Error('Invalid JSON.')); }
    });
    request.on('error', reject);
  });
}

function json(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(payload));
}

function serveStatic(response, rawPath) {
  const requestPath = rawPath === '/' ? '/index.html' : decodeURIComponent(rawPath);
  const file = resolve(publicDirectory, `.${requestPath}`);
  if (!file.startsWith(`${publicDirectory}${sep}`) || !existsSync(file)) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
  response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
  createReadStream(file).pipe(response);
}

function serveUtils(response, rawPath) {
  const requestPath = rawPath === '/utils' ? '/utils/index.js' : decodeURIComponent(rawPath);
  if (!requestPath.startsWith('/utils/')) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }
  const file = resolve('utils', `.${requestPath.slice(6)}`);
  const utilsDir = resolve('utils');
  if (!file.startsWith(`${utilsDir}${sep}`) || !existsSync(file)) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }
  const types = { '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' };
  response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
  createReadStream(file).pipe(response);
}

function broadcast(payload) {
  for (const socket of wsClients) sendWebSocket(socket, payload);
}

function loadDotEnv() {
  const file = resolve('.env');
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}

// Realtime API-Sport and Polymarket deltas schedule scoped scans. This slower
// fallback protects against missed stream events without competing every second
// with latency-sensitive delta work.
setInterval(refreshAndBroadcast, 15_000).unref();
// Maintenance is opt-in and runs outside refreshes. Each slice archives or
// deletes at most one small batch of diagnostic rows, never protected evidence.
setInterval(() => {
  if (settings.evidenceStoreMaintenanceEnabled !== true || refreshInFlight || realtimeCoordinator?.active) return;
  try {
    lastEvidenceStoreMaintenance = evidenceStoreMaintenance.runSlice();
    evidenceStoreStatus = {
      ...evidenceStoreMaintenance.status(),
      retentionStatus: settings.evidenceStoreMaintenanceEnabled === true ? 'ENABLED' : 'OPT_IN_REQUIRED'
    };
  } catch (error) {
    lastEvidenceStoreMaintenance = { status: 'ERROR', message: String(error?.message ?? error).slice(0, 300) };
  }
}, Math.max(60_000, settings.evidenceStoreMaintenanceIntervalMs)).unref();
setInterval(() => broadcast({ type: 'heartbeat', data: heartbeatPayload() }), 1_000).unref();
const FX_RETRY_WHEN_MISSING_MS = 60_000;
function scheduleFxRefresh() {
  const hasRate = Number.isFinite(Number(fxState?.rate)) && Number(fxState.rate) > 0;
  const timer = setTimeout(async () => {
    try {
      // On failure the provider keeps returning its last known good cache value.
      fxState = await fxProvider.getRate({ force: true });
      settings.usdcRubRate = fxState.rate;
    } catch (error) {
      console.error('CBR FX refresh failed:', error?.message ?? error);
    }
    broadcast({ type: 'heartbeat', data: heartbeatPayload() });
    scheduleFxRefresh();
  }, hasRate ? fxProvider.refreshIntervalMs : FX_RETRY_WHEN_MISSING_MS);
  timer.unref();
}
scheduleFxRefresh();
server.listen(settings.port, '127.0.0.1', () => console.log(`ArbPulse running on http://127.0.0.1:${settings.port} (${settings.paperMode ? 'PAPER MODE' : 'READ ONLY'})`));
let evidenceShutdownStarted = false;
async function closeEvidenceJournal(reason) {
  if (evidenceShutdownStarted) return;
  evidenceShutdownStarted = true;
  stopping = true;
  hotDecisionScheduler?.dispose();
  wsOddsRefreshScheduler.dispose();
  polymarketRefreshScheduler?.dispose();
  bookmakerConnector.stopRealtime?.({ permanent: true });
  polymarketConnector.stopRealtime?.();
  eventLoopDelay.disable();
  clearInterval(shadowCheckpointTimer);
  try { await evidenceJournal.close(reason); } catch (error) { console.error('Critical evidence drain failed:', error.message); }
}
server.on('close', () => { void closeEvidenceJournal('server-close'); });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    for (const socket of wsClients) socket.destroy();
    void closeEvidenceJournal(signal).finally(() => {
      for (const socket of wsClients) socket.destroy();
      server.close(() => process.exit(0));
      server.closeIdleConnections();
    });
  });
}
// Private parent/child IPC for a bounded PAPER validation process. It exposes
// no HTTP shutdown endpoint and is available only to the launching parent.
process.on('message', (message) => {
  if (message?.type !== 'paper-validation-stop' || !settings.paperMode || settings.liveTradingEnabled || settings.autoExecution) return;
  for (const socket of wsClients) socket.destroy();
  void closeEvidenceJournal('paper-validation-stop').finally(() => {
    // UI reconnects during the journal drain can create new upgrade sockets.
    for (const socket of wsClients) socket.destroy();
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
});
// A process-level alert hard-disable is an operational safety boundary. Keep
// the startup path gated as well as the notifier methods so persisted/runtime
// preferences can never start Telegram polling when it is disabled.
if (!settings.alertsHardDisabled) notifier.startCommandPolling(() => {
  const opportunities = publicOpportunities(detector.list()).filter((item) => item.lifecycleStatus !== 'DISAPPEARED');
  const bookmaker = bookmakerConnector.getStatus?.() ?? {};
  const polymarket = polymarketConnector.getStatus?.() ?? {};
  const executable = opportunities.filter((item) => item.status === 'EXECUTABLE').length;
  return [
    '📡 ArbPulse status',
    `Режим: ${settings.paperMode ? 'PAPER' : settings.liveTradingEnabled ? 'LIVE' : 'READ ONLY'}`,
    `Букмекерские данные: ${bookmaker.connected ? 'online' : 'offline'}${bookmaker.realtime ? ' · realtime' : ''}`,
    `Polymarket: ${polymarket.connected ? 'online' : 'offline'}${polymarket.realtime ? ' · realtime' : ''}`,
    `Положительные вилки: ${opportunities.length}`,
    `Исполнимые сейчас: ${executable}`,
    `Telegram: ${settings.alertsEnabled ? `включён · edge от ${(settings.alertMinEdge * 100).toFixed(1)}%` : 'на паузе'}`,
    `Обновлено: ${new Date(lastSuccessfulRefreshAt || Date.now()).toLocaleTimeString('ru-RU')}`
  ].join('\n');
});
refreshAndBroadcast().catch(err => { console.error('Initial refresh failed:', err.message); });
