import { acceptSnapshot, isPositiveOpportunity, withFreshness } from './realtime.js';
import { matchesBookmakerFilter, matchesDisciplineFilter, KNOWN_BOOKMAKERS, KNOWN_DISCIPLINES, getDisciplineLabel, getBookmakerLabel } from '../utils/alert-filters.js';

const state = { opportunities: [], diagnostics: [], quality: { stats: {}, records: [] }, executions: [], events: { bookmaker: [], polymarket: [] }, settings: null, stats: null, health: null, plan: null, socket: null, reconnectTimer: null, lastHeartbeatAt: 0, lastDataAt: 0 };
const currentOpportunities = () => state.opportunities
  .map((item) => withFreshness(item, state.lastDataAt, state.settings?.maxQuoteAgeMs))
  .filter(isPositiveOpportunity)
  .filter((item) => matchesBookmakerFilter(item, state.settings?.alertBookmakers))
  .filter((item) => matchesDisciplineFilter(item, state.settings?.alertDisciplines));
const $ = (selector) => document.querySelector(selector);
const rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 });
const percent = (value) => `${value >= 0 ? '+' : ''}${(value * 100).toFixed(2)}%`;
const percentagePoints = (value) => `${value >= 0 ? '+' : ''}${Number(value).toFixed(2)}%`;
const opportunityNotificationState = new Map();
let browserAlertsEnabled = localStorage.getItem('arbpulse.browserAlerts') === 'enabled';
let alertAudioContext = null;
let renderedStatuses = '';

async function api(path, options = {}) {
  const response = await fetch(path, { signal: AbortSignal.timeout(30_000), ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message ?? body.error ?? 'Request failed');
  return body;
}

async function load() {
  try {
    const [opportunities, diagnostics, quality, settings, history, health, events] = await Promise.all([api('/api/opportunities'), api('/api/diagnostics?limit=100'), api('/api/quality?limit=100'), api('/api/settings'), api('/api/history'), api('/api/health'), api('/api/events')]);
    acceptSnapshot(state, { ...opportunities, diagnostics, quality, events });
    state.settings = settings;
    state.executions = history;
    state.health = health;
    trackExecutableTransitions(state.opportunities, false);
    renderRealtimeClock();
    render();
  } catch (error) {
    showToast(`Не удалось загрузить данные: ${error.message}`, true);
  }
}

function render() {
  renderStats();
  renderCards();
  renderDiagnostics();
  renderQuality();
  renderHistory();
  renderConnections();
  renderNotificationButton();
  populateSettings();
}

function renderNotificationButton() {
  const button = $('#notification-button');
  const notificationAvailable = 'Notification' in window;
  const permission = notificationAvailable ? Notification.permission : 'unsupported';
  button.classList.toggle('active', browserAlertsEnabled);
  button.textContent = browserAlertsEnabled ? '●' : '♢';
  button.title = browserAlertsEnabled
    ? `Уведомления включены (${permission})`
    : notificationAvailable ? 'Включить уведомления о вилках' : 'Включить звуковые уведомления';
}

async function toggleBrowserAlerts() {
  if (browserAlertsEnabled) {
    browserAlertsEnabled = false;
    localStorage.removeItem('arbpulse.browserAlerts');
    renderNotificationButton();
    showToast('Локальные уведомления выключены.');
    return;
  }

  if ('Notification' in window && Notification.permission === 'default') {
    await Notification.requestPermission();
  }
  browserAlertsEnabled = true;
  localStorage.setItem('arbpulse.browserAlerts', 'enabled');
  ensureAlertAudio();
  renderNotificationButton();
  const desktopReady = 'Notification' in window && Notification.permission === 'granted';
  showToast(desktopReady ? 'Уведомления Windows и звук включены.' : 'Звуковой сигнал включён; системные уведомления недоступны.');
}

function trackExecutableTransitions(opportunities, notify = true) {
  const present = new Set(opportunities.map((item) => item.id));
  for (const id of opportunityNotificationState.keys()) {
    if (!present.has(id)) opportunityNotificationState.delete(id);
  }
  for (const item of opportunities) {
    const previousStatus = opportunityNotificationState.get(item.id);
    opportunityNotificationState.set(item.id, item.status);
    if (notify && browserAlertsEnabled && item.status === 'EXECUTABLE' && previousStatus !== 'EXECUTABLE') {
      sendBrowserOpportunityAlert(item);
    }
  }
}

function sendBrowserOpportunityAlert(item) {
  playAlertTone();
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const edge = item.executableEdge == null ? '—' : percent(item.executableEdge);
  const profit = item.potentialProfitRub == null ? '—' : signedRub(item.potentialProfitRub);
  const notification = new Notification('ArbPulse: найдена исполнимая вилка', {
    body: `${item.homeTeam} — ${item.awayTeam}\n${item.bookmaker.name}: ${item.bookmaker.outcome} @ ${decimal.format(item.bookmaker.odds)}\nEdge ${edge} · ${profit}`,
    tag: `arbpulse-${item.id}`,
    requireInteraction: true
  });
  notification.onclick = () => {
    window.focus();
    location.hash = 'opportunities';
    notification.close();
  };
}

function ensureAlertAudio() {
  if (!alertAudioContext) {
    const AudioContext = window.AudioContext ?? window.webkitAudioContext;
    if (AudioContext) alertAudioContext = new AudioContext();
  }
  if (alertAudioContext?.state === 'suspended') void alertAudioContext.resume();
}

function playAlertTone() {
  ensureAlertAudio();
  if (!alertAudioContext) return;
  const oscillator = alertAudioContext.createOscillator();
  const gain = alertAudioContext.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(880, alertAudioContext.currentTime);
  gain.gain.setValueAtTime(0.0001, alertAudioContext.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.18, alertAudioContext.currentTime + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, alertAudioContext.currentTime + 0.35);
  oscillator.connect(gain).connect(alertAudioContext.destination);
  oscillator.start();
  oscillator.stop(alertAudioContext.currentTime + 0.36);
}

function renderStats() {
  const stats = state.stats ?? { opportunities: 0, executable: 0, paperPnlRub: 0 };
  const positive = currentOpportunities().filter((item) => item.lifecycleStatus !== 'DISAPPEARED');
  $('#bank-value').textContent = rub.format(state.settings?.bankRub ?? 0);
  $('#opportunity-count').textContent = positive.length;
  $('#executable-count').textContent = positive.filter((item) => item.status === 'EXECUTABLE').length;
  $('#paper-pnl').textContent = signedRub(stats.paperPnlRub);
  const sample = positive[0];
  $('#latency-value').textContent = sample ? `LATENCY ${Math.round(sample.latencyMs)}ms` : 'LATENCY —';
}

function renderCards() {
  const onlyExecutable = $('#only-executable').checked;
  const sort = $('#sort-by').value;
  let rows = currentOpportunities();
  renderedStatuses = rows.map((item) => `${item.id}:${item.status}`).join('|');
  if (onlyExecutable) rows = rows.filter((item) => item.status === 'EXECUTABLE');
  const sorters = {
    edge: (a, b) => (b.executableEdge ?? -1) - (a.executableEdge ?? -1),
    profit: (a, b) => (b.potentialProfitRub ?? -1) - (a.potentialProfitRub ?? -1),
    liquidity: (a, b) => (b.availableLiquidityUsdc ?? -1) - (a.availableLiquidityUsdc ?? -1),
    freshness: (a, b) => (a.quoteAgeMs ?? Infinity) - (b.quoteAgeMs ?? Infinity),
    time: (a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0)
  };
  rows.sort(sorters[sort]);
  $('#visible-count').textContent = rows.length;
  const bookmakerService = state.health?.services?.bookmaker;
  const bookmakerEvents = bookmakerService?.fixtureCount ?? 0;
  const polymarketOutcomes = state.health?.services?.polymarket?.marketCount ?? 0;
  const commonEventCount = state.events?.commonEventCount ?? 0;
  const hiddenUnprofitable = state.stats?.hiddenUnprofitable
    ?? state.opportunities.filter((item) => !isPositiveOpportunity(item)).length;
  const emptyMessage = bookmakerService?.lastError && !bookmakerService?.connected
    ? 'Источник букмекерских цен недоступен или достиг лимита запросов. Автопроверка возобновится после паузы; свежие вилки пока не подтверждены. Подробности — в блоке подключений.'
    : currentOpportunities().length === 0 && hiddenUnprofitable > 0
      ? `Положительных вилок сейчас нет. ${hiddenUnprofitable} убыточных или нулевых связок скрыто.`
    : (state.stats?.opportunities ?? 0) === 0
    ? commonEventCount > 0
      ? `Найдено общих событий: ${commonEventCount}, но у подключённых букмекеров сейчас нет активного рынка победителя П1/П2 для этих матчей. Карточка появится автоматически при следующем обновлении линии.`
      : `Сканер работает, но общих событий сейчас нет. ${bookmakerService?.bookmaker ?? 'Букмекеры'}: ${bookmakerEvents} событий · Polymarket: ${polymarketOutcomes} исходов. Карточка появится автоматически, когда один матч будет доступен в обоих источниках.`
    : onlyExecutable
      ? 'Общие события найдены, но свежих котировок для безопасного расчёта сейчас нет. Старые коэффициенты скрыты, чтобы не вводить в заблуждение.'
      : 'Активных сопоставлений сейчас нет. Дождитесь обновления источников или измените настройки фильтров.';
  $('#opportunities').innerHTML = rows.length
    ? rows.map(cardTemplate).join('')
    : `<div class="empty-cards">${escapeHtml(emptyMessage)}</div>${sourceEventPreviews()}`;
  document.querySelectorAll('[data-action="execute"]').forEach((button) => button.addEventListener('click', () => prepare(button.dataset.id)));
  document.querySelectorAll('[data-action="bookmaker"]').forEach((button) => button.addEventListener('click', () => openBookmaker(button.dataset.id)));
}

function sourceEventPreviews() {
  const unique = (events) => {
    const seen = new Set();
    return events.filter((event) => {
      const key = `${event.homeTeam}|${event.awayTeam}|${event.startsAt}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)).slice(0, 5);
  };
  const column = (title, events) => `<div class="source-preview"><h3>${title}</h3>${events.length
    ? events.map((event) => `<div class="source-event"><b>${escapeHtml(event.homeTeam)} — ${escapeHtml(event.awayTeam)}</b><small>${escapeHtml(event.league)} · ${formatStart(event.startsAt)}</small></div>`).join('')
    : '<div class="source-event"><small>Ближайших событий нет.</small></div>'}</div>`;
  return `<div class="source-previews">${column('BOOKMAKERS · EVENTS', unique(state.events.bookmaker ?? []))}${column('POLYMARKET · MARKETS', unique(state.events.polymarket ?? []))}</div>`;
}

function cardTemplate(item) {
  const executable = item.status === 'EXECUTABLE';
  const paper = state.settings?.paperMode !== false;
  const liveReady = state.settings?.liveTradingEnabled && state.settings?.polymarketTradingReady;
  const independentlyVerified = item.bookmaker?.verification?.verified === true;
  const liveActionReady = liveReady && independentlyVerified;
  const mappingBlocked = item.status === 'UNVERIFIED_MAPPING';
  const rawArbRoi = Number.isFinite(Number(item.rawArbRoiPct)) ? percentagePoints(item.rawArbRoiPct) : '—';
  const guaranteedRoi = Number.isFinite(Number(item.executableGuaranteedRoiPct))
    ? percentagePoints(item.executableGuaranteedRoiPct)
    : item.executableEdge == null ? '—' : percent(item.executableEdge);
  const guaranteedProfit = item.executableGuaranteedProfit ?? item.potentialProfitRub;
  const totalCapital = item.totalCapitalRequired ?? item.deployedRub;
  const actionLabel = mappingBlocked ? 'TEAM MAPPING BLOCKED' : paper ? 'SIMULATE POLYMARKET' : !liveReady ? 'LIVE LOCKED' : independentlyVerified ? 'BUY ON POLYMARKET' : 'NEEDS 2ND SOURCE';
  return `<article class="opportunity-card ${executable ? 'executable' : ''}">
    <div class="card-head"><span class="sport">${escapeHtml(item.sport)} · ${escapeHtml(item.league)}</span><div class="card-badges"><span class="lifecycle ${escapeHtml(item.lifecycleStatus)}">${escapeHtml(item.lifecycleStatus)}</span><span class="status ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></div></div>
    <div class="match-line"><b>${escapeHtml(item.homeTeam)}</b><span>vs</span><b>${escapeHtml(item.awayTeam)}</b></div>
    <div class="leg-row"><div><small>${escapeHtml(item.bookmaker.name)} · ${escapeHtml(item.bookmaker.sourceName ?? 'SOURCE')}</small><b>${escapeHtml(item.bookmaker.outcome)}</b></div><b class="leg-price">@ ${decimal.format(item.bookmaker.odds)}</b></div>
    <div class="leg-row"><div><small>POLYMARKET</small><b>${escapeHtml(item.polymarket.outcome)}</b></div><b class="leg-price">${item.bestAsk ? decimal.format(item.bestAsk) : '—'}</b></div>
    <div class="edge-panel"><div class="edge-box"><small>RAW ARB ROI</small><strong>${rawArbRoi}</strong></div><div class="edge-box primary"><small>GUARANTEED ROI</small><strong>${guaranteedRoi}</strong></div></div>
    <div class="stake-row"><div><small>${escapeHtml(item.bookmaker.name)} STAKE</small><b>${item.bookmakerStakeRub ? rub.format(item.bookmakerStakeRub) : '—'}</b></div><div><small>POLYMARKET</small><b>${item.polymarketCostUsdc ? `${decimal.format(item.polymarketCostUsdc)} USDC` : '—'}</b></div></div>
    <div class="stake-row"><div><small>GUARANTEED PROFIT</small><b class="${guaranteedProfit >= 0 ? 'pnl' : ''}">${guaranteedProfit == null ? '—' : signedRub(guaranteedProfit)}</b></div><div><small>TOTAL CAPITAL</small><b>${totalCapital ? rub.format(totalCapital) : '—'}</b></div></div>
    <div class="detail-grid"><div><small>VWAP</small><b>${item.vwap ? decimal.format(item.vwap) : '—'}</b></div><div><small>SLIPPAGE</small><b>${item.slippage == null ? '—' : decimal.format(item.slippage)}</b></div><div><small>LIQUIDITY</small><b>${item.availableLiquidityUsdc ? `$${decimal.format(item.availableLiquidityUsdc)}` : '—'}</b></div><div><small>QUOTE AGE</small><b>${item.quoteAgeMs == null ? '—' : `${Math.round(item.quoteAgeMs)} ms`}</b></div><div><small>LATENCY</small><b>${item.latencyMs == null ? '—' : `${Math.round(item.latencyMs)} ms`}</b></div><div><small>FEES</small><b>${item.feesRub == null ? '—' : rub.format(item.feesRub)}</b></div><div><small>LIFETIME</small><b>${formatDuration(item.lifetimeMs)}</b></div><div><small>EXECUTABLE TIME</small><b>${formatDuration(item.executableLifetimeMs)}</b></div><div><small>PEAK EDGE</small><b>${item.peakEdge == null ? '—' : percent(item.peakEdge)}</b></div><div><small>2ND SOURCE</small><b>${independentlyVerified ? 'VERIFIED' : 'REQUIRED'}</b></div></div>
    ${item.reason ? `<div class="card-reason">${escapeHtml(item.reason)}</div>` : ''}
    <div class="card-actions"><button class="execute-button" data-action="execute" data-id="${escapeHtml(item.id)}" ${executable && (paper || liveActionReady) ? '' : 'disabled'}>${actionLabel}</button><button class="link-button" data-action="bookmaker" data-id="${escapeHtml(item.id)}">OPEN ${escapeHtml(item.bookmaker.name)}</button></div>
  </article>`;
}

function renderHistory() {
  const rows = state.executions;
  $('#history-body').innerHTML = rows.length ? rows.map((item) => `<tr><td>${escapeHtml(item.id)}</td><td>${escapeHtml(item.opportunityId)}</td><td><span class="status ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></td><td>${rub.format(item.plannedAmountRub ?? 0)}</td><td>${item.filledAmountRub ? rub.format(item.filledAmountRub) : '—'}</td><td class="${item.realizedPnlRub != null ? 'pnl' : ''}">${item.realizedPnlRub != null ? signedRub(item.realizedPnlRub) : '—'}</td></tr>`).join('') : '<tr><td colspan="6" class="empty-state">Исполнений пока нет.</td></tr>';
}

function renderDiagnostics() {
  const rows = state.diagnostics ?? [];
  $('#diagnostics-body').innerHTML = rows.length ? rows.map((item) => `<tr>
    <td>${new Date(item.checkedAt ?? item.lastSeen).toLocaleTimeString('ru-RU')}</td>
    <td><b>${escapeHtml(item.bookmaker)}</b></td>
    <td><b>${escapeHtml(item.homeTeam)} — ${escapeHtml(item.awayTeam)}</b><small class="table-subline">${escapeHtml(item.league)} · ${formatStart(item.startsAt)}</small></td>
    <td><span class="diagnostic-status ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></td>
    <td>${escapeHtml(item.reason)}</td>
    <td>${item.checkCount ?? 1}</td>
  </tr>`).join('') : '<tr><td colspan="6" class="empty-state">Общие события пока не проверялись.</td></tr>';
}

function renderQuality() {
  const stats = state.quality?.stats ?? {};
  $('#quality-summary').textContent = `${stats.liveObserved ?? 0} live-наблюдений · ${stats.actionableWindows ?? 0} окон ≥3 с · ${stats.mockObserved ?? 0} демо · ${stats.unverifiedObserved ?? 0} старых без проверки`;
  const rows = state.quality?.records ?? [];
  $('#quality-body').innerHTML = rows.length ? rows.map((item) => `<tr>
    <td><b>${escapeHtml(item.homeTeam)} — ${escapeHtml(item.awayTeam)}</b><small class="table-subline">${escapeHtml(item.id)}</small></td>
    <td>${escapeHtml(item.bookmaker)}</td>
    <td><span class="quality-status ${escapeHtml(item.qualityOutcome)}">${escapeHtml(item.qualityOutcome)}</span></td>
    <td>${formatDuration(item.lifetimeMs)}</td>
    <td>${formatDuration(item.executableLifetimeMs)}</td>
    <td>${item.peakEdge == null ? '—' : percent(item.peakEdge)}</td>
    <td class="${item.estimatedPnlRub >= 0 ? 'pnl' : ''}">${item.estimatedPnlRub == null ? '—' : signedRub(item.estimatedPnlRub)}</td>
    <td>${escapeHtml(item.reasonDisappeared ?? (item.lifecycleStatus === 'DISAPPEARED' ? 'Источник перестал подтверждать связку.' : 'Наблюдается'))}</td>
  </tr>`).join('') : '<tr><td colspan="8" class="empty-state">История пока пуста.</td></tr>';
}

function renderConnections() {
  const bookmaker = state.health?.services?.bookmaker;
  const polymarket = state.health?.services?.polymarket;
  $('#bookmaker-name').textContent = bookmaker?.bookmaker ?? 'Bookmakers';
  $('#bookmaker-dot').classList.toggle('off', !bookmaker?.connected);
  $('#polymarket-dot').classList.toggle('off', !polymarket?.connected);
  const sourceLabel = (source) => ({
    'api-sport-rest': 'API-Sport REST',
    'api-sport-websocket': 'API-Sport WebSocket',
    'oddspapi-rest': 'OddsPapi REST',
    'odds-api-io-rest': 'Odds-API.io REST',
    'odds-api-io-websocket': 'Odds-API.io WebSocket',
    'pulsescore-rest': 'PulseScore · MelBet labels',
    'esports-odds-rest': 'EsportsOdds consensus'
  })[source] ?? source;
  const bookmakerSource = bookmaker?.source === 'multi-bookmaker'
    ? (bookmaker.sources ?? []).map((source) => sourceLabel(source.source)).join(' + ')
    : sourceLabel(bookmaker?.source ?? 'Mock');
  const quotaNote = (bookmaker?.sources ?? [bookmaker]).filter((source) => source?.nextRetryAt > Date.now()).map((source) =>
    ` · ${source.source === 'oddspapi-rest' ? 'OddsPapi' : 'API-Sport'}: повтор ${new Date(source.nextRetryAt).toLocaleTimeString('ru-RU')}`).join('');
  $('#bookmaker-status').textContent = bookmaker?.connected
    ? `${bookmakerSource} · ${bookmaker.fixtureCount ?? 0} событий${quotaNote}`
    : `Источник недоступен${quotaNote}`;
  $('#bookmaker-status').title = bookmaker?.lastError ?? '';
  $('#polymarket-status').textContent = polymarket?.connected
    ? `Gamma + CLOB ${polymarket.realtime ? 'WebSocket' : 'REST'} · ${polymarket.marketCount ?? 0} исходов · ${polymarket.freshBookCount ?? 0} свежих стаканов`
    : (polymarket?.lastError ?? 'Источник недоступен');
  const paper = state.settings?.paperMode !== false;
  const tradingReady = state.settings?.liveTradingEnabled && state.settings?.polymarketTradingReady;
  $('#mode-label').innerHTML = `<span class="pulse"></span> ${paper ? 'PAPER MODE' : tradingReady ? 'LIVE MODE' : 'READ ONLY'}`;
  $('#mode-description').innerHTML = paper
    ? 'Только симуляция.<br />Реальные ордера отключены.'
    : tradingReady ? 'Polymarket подключён.<br />Букмекерская ставка вручную.' : 'LIVE не готов.<br />Проверьте локальный .env.';
  $('#risk-title').textContent = paper ? 'Paper mode включён' : tradingReady ? 'Live Polymarket включён' : 'Реальные ордера заблокированы';
  $('#risk-description').textContent = paper
    ? 'Кнопка моделирует исполнение без реальных средств.'
    : tradingReady ? 'Каждое нажатие повторно проверяет вилку и отправляет защищённый FAK-ордер.' : 'Нужны ключ, кошелёк и явное включение LIVE.';
  $('#trading-warning').textContent = state.settings?.polymarketTradingReady
    ? `Polymarket-ключ найден на сервере. ${state.settings.liveTradingEnabled && !paper ? 'LIVE включён.' : 'LIVE пока выключен.'}`
    : state.settings?.polymarketAccountType === 'magic'
      ? 'Google/Magic аккаунт: нужны экспортированный signer key и публичный адрес Profile Wallet. Добавляйте их только в локальный .env.'
      : 'Polymarket-аккаунт ещё не подключён. Добавьте секреты только в локальный .env — браузер их не получает.';
  renderLiveReadiness();
}

function renderLiveReadiness() {
  const bookmaker = state.health?.services?.bookmaker ?? {};
  const polymarket = state.health?.services?.polymarket ?? {};
  const notifications = state.health?.services?.notifications ?? {};
  const sources = bookmaker.sources ?? [bookmaker];
  const activeOddsSources = sources.filter((source) => source?.connected && !source.referenceOnly);
  const independentOddsReady = new Set(activeOddsSources.map((source) => source.source)).size >= 2;
  const mappingConflicts = new Set(currentOpportunities()
    .filter((item) => item.status === 'UNVERIFIED_MAPPING')
    .map((item) => `${[item.homeTeam, item.awayTeam].map((team) => String(team ?? '').trim().toLowerCase()).sort().join('|')}|${item.startsAt ?? ''}`))
    .size;
  const paper = state.settings?.paperMode !== false;
  const liveExecutionReady = !paper && state.settings?.liveTradingEnabled && state.settings?.polymarketTradingReady;
  const checks = [
    {
      label: 'Polymarket market data',
      ready: Boolean(polymarket.connected && polymarket.realtime && polymarket.freshBookCount > 0),
      detail: polymarket.connected ? `${polymarket.freshBookCount ?? 0} свежих стаканов · WebSocket ${polymarket.realtime ? 'online' : 'offline'}` : 'Gamma/CLOB недоступны'
    },
    {
      label: 'Основная линия букмекера',
      ready: activeOddsSources.length > 0,
      detail: activeOddsSources.length ? `${activeOddsSources.length} активный источник · ${bookmaker.fixtureCount ?? 0} событий` : 'Нет свежей линии букмекера'
    },
    {
      label: 'Независимая проверка коэффициента',
      ready: independentOddsReady,
      detail: independentOddsReady ? 'Минимум два источника доступны' : 'Нужен Odds-API.io или другой второй агрегатор'
    },
    {
      label: 'Сопоставление команд',
      ready: independentOddsReady && mappingConflicts === 0,
      detail: mappingConflicts ? `${mappingConflicts} матчей требуют независимого подтверждения P1/P2` : independentOddsReady ? 'Конфликтов не найдено' : 'Автокоррекция работает, исполнение ждёт второй источник'
    },
    {
      label: 'Уведомления',
      ready: Boolean((notifications.configured && notifications.alertsEnabled !== false) || browserAlertsEnabled),
      detail: notifications.configured
        ? notifications.alertsEnabled === false ? 'Telegram настроен · уведомления на паузе' : `Telegram настроен · edge от ${percent(notifications.minAlertEdge ?? 0)}`
        : browserAlertsEnabled ? 'Уведомления этого браузера включены' : 'Telegram и уведомления браузера выключены'
    },
    {
      label: 'Реальное исполнение Polymarket',
      ready: Boolean(liveExecutionReady),
      detail: liveExecutionReady ? 'LIVE включён; каждая заявка проходит preflight' : paper ? 'PAPER MODE — реальные ордера выключены' : 'Нужна полная настройка Polymarket и LIVE-флаг'
    }
  ];
  const readyCount = checks.filter((check) => check.ready).length;
  $('#readiness-score').textContent = `${readyCount}/${checks.length}`;
  $('#readiness-score').classList.toggle('complete', readyCount === checks.length);
  $('#readiness-checks').innerHTML = checks.map((check) => `<div class="readiness-item ${check.ready ? 'ready' : 'blocked'}">
    <span class="readiness-mark">${check.ready ? '✓' : '!'}</span><div><b>${escapeHtml(check.label)}</b><small>${escapeHtml(check.detail)}</small></div>
  </div>`).join('');

  const sourceName = (source) => ({
    'api-sport-rest': 'API-Sport',
    'api-sport-websocket': 'API-Sport',
    'oddspapi-rest': 'OddsPapi',
    'odds-api-io-rest': 'Odds-API.io',
    'odds-api-io-websocket': 'Odds-API.io',
    'pulsescore-rest': 'PulseScore',
    'esports-odds-rest': 'EsportsOdds'
  })[source.source] ?? source.bookmaker ?? source.source ?? 'Источник';
  $('#source-statuses').innerHTML = sources.map((source) => {
    const stateLabel = source.connected ? (source.realtime ? 'REALTIME' : 'ONLINE') : source.nextRetryAt > Date.now() ? 'PAUSED' : 'OFFLINE';
    const detail = source.connected
      ? `${source.fixtureCount ?? 0} событий${source.referenceOnly ? ' · контрольная линия' : ''}`
      : source.nextRetryAt > Date.now()
        ? `Повтор ${new Date(source.nextRetryAt).toLocaleTimeString('ru-RU')}`
        : source.lastError ?? 'Ключ не настроен';
    return `<div class="source-status ${source.connected ? 'online' : 'offline'}"><span></span><div><b>${escapeHtml(sourceName(source))}</b><small>${escapeHtml(detail)}</small></div><em>${stateLabel}</em></div>`;
  }).join('');

  $('#bookmaker-account-note').textContent = 'MelBet: котировки отслеживаются через агрегатор; ставка подтверждается вручную на сайте. Пароль и cookies аккаунта ArbPulse не хранит.';
}

async function prepare(opportunityId) {
  try {
    const plan = await api('/api/execution/prepare', { method: 'POST', body: JSON.stringify({ opportunityId }) });
    state.plan = plan;
    $('#plan-title').textContent = `Plan ${plan.id} · ${plan.paperMode ? 'PAPER' : 'LIVE'}`;
    const passedChecks = plan.preflight?.checks?.filter((check) => check.passed).length ?? 0;
    const totalChecks = plan.preflight?.checks?.length ?? 0;
    $('#plan-content').innerHTML = `<div class="plan-grid"><div><small>${escapeHtml(plan.bookmaker.name)}</small><b>${escapeHtml(plan.bookmaker.outcome)} @ ${decimal.format(plan.bookmaker.odds)}</b><b>${rub.format(plan.bookmaker.stakeRub)}</b></div><div><small>POLYMARKET</small><b>${escapeHtml(plan.polymarket.outcome)} · VWAP ${decimal.format(plan.polymarket.vwap)}</b><b>${decimal.format(plan.polymarket.stakeUsdc)} USDC</b></div><div><small>EXECUTABLE EDGE</small><b class="pnl">${percent(plan.executableEdge)}</b></div><div><small>EXPECTED PROFIT</small><b class="pnl">${signedRub(plan.expectedProfitRub)}</b></div></div><p class="preflight-result ${plan.preflight?.passed ? 'passed' : 'failed'}">PREFLIGHT ${plan.preflight?.passed ? 'PASSED' : 'FAILED'} · ${passedChecks}/${totalChecks} проверок</p><p class="plan-note">${plan.paperMode ? 'На подтверждении сервер ещё раз проверит матч, котировки, задержку, движение цены и ликвидность, затем смоделирует исполнение.' : `Сервер повторно проверит вилку и отправит FAK BUY не дороже ${decimal.format(plan.polymarket.maxPrice)}. После ответа Polymarket нужно сразу поставить ${rub.format(plan.bookmaker.stakeRub)} у ${escapeHtml(plan.bookmaker.name)}.`}</p>`;
    $('#confirm-execution').textContent = plan.paperMode ? 'CONFIRM PAPER EXECUTION' : 'BUY ON POLYMARKET';
    $('#execution-dialog').showModal();
  } catch (error) { showToast(error.message, true); }
}

async function confirmExecution() {
  if (!state.plan) return;
  const button = $('#confirm-execution');
  button.disabled = true;
  button.textContent = 'ПРОВЕРКА…';
  try {
    const result = await api(`/api/execution/${encodeURIComponent(state.plan.id)}/confirm`, { method: 'POST', body: '{}' });
    $('#execution-dialog').close();
    showToast(result.status === 'PARTIALLY_FILLED'
      ? 'Paper order частично заполнен; отслеживаю остаток.'
      : result.status === 'POLYMARKET_MATCHED' ? 'Polymarket исполнен. Теперь сразу откройте букмекера и поставьте вторую ногу.' : `Execution: ${result.status}`);
    await refreshHistory();
  } catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; button.textContent = state.plan?.paperMode ? 'CONFIRM PAPER EXECUTION' : 'BUY ON POLYMARKET'; }
}

function openBookmaker(opportunityId) {
  const opportunity = state.opportunities.find((item) => item.id === opportunityId);
  if (!opportunity?.bookmaker.url) return showToast('Для этой котировки нет deep link.', true);
  window.open(opportunity.bookmaker.url, '_blank', 'noopener,noreferrer');
}

async function refreshHistory() {
  try { state.executions = await api('/api/history'); renderHistory(); } catch { /* websocket will retry */ }
}

function populateSettings() {
  if (!state.settings) return;
  const form = $('#settings-form');
  for (const [key, value] of Object.entries(state.settings)) {
    const field = form.elements.namedItem(key);
    if (!field || document.activeElement === field) continue;
    if (field.type === 'checkbox') field.checked = Boolean(value);
    else field.value = ['minExecutableEdge', 'alertMinEdge'].includes(key) ? value * 100 : value;
  }
  renderFilterChips('bookmaker-chips', 'alertBookmakers', KNOWN_BOOKMAKERS, getBookmakerLabel);
  renderFilterChips('discipline-chips', 'alertDisciplines', KNOWN_DISCIPLINES, getDisciplineLabel);
}

function renderFilterChips(containerId, settingName, knownValues, labelFn) {
  const container = $('#' + containerId);
  const selected = new Set(state.settings?.[settingName] ?? []);
  container.innerHTML = knownValues.map((value) => {
    const label = labelFn(value);
    const checked = selected.has(value);
    return `<label class="filter-chip"><input type="checkbox" name="${settingName}" value="${escapeHtml(value)}" ${checked ? 'checked' : ''} /> ${escapeHtml(label)}</label>`;
  }).join('');
}

async function saveSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const formData = new FormData(form);
  const payload = Object.fromEntries(formData.entries());

  // Handle multi-value checkbox fields (they only keep last value in FormData)
  payload.alertBookmakers = Array.from(form.querySelectorAll('input[name="alertBookmakers"]:checked')).map(el => el.value);
  payload.alertDisciplines = Array.from(form.querySelectorAll('input[name="alertDisciplines"]:checked')).map(el => el.value);

  payload.minExecutableEdge = Number(payload.minExecutableEdge) / 100;
  payload.alertMinEdge = Number(payload.alertMinEdge) / 100;
  payload.alertsEnabled = form.elements.namedItem('alertsEnabled').checked;
  try {
    state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
    render();
    $('#settings-panel').classList.remove('open');
    showToast('Настройки применены к следующему расчёту.');
  } catch (error) { showToast(error.message, true); }
}

function connectWebSocket() {
  if (state.socket?.readyState === WebSocket.OPEN || state.socket?.readyState === WebSocket.CONNECTING) return;
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${protocol}://${location.host}/ws/opportunities`);
  state.socket = socket;
  socket.addEventListener('open', () => {
    if (state.socket !== socket) return;
    state.lastHeartbeatAt = Date.now();
    $('#connection-label').textContent = 'Connected';
  });
  socket.addEventListener('close', () => {
    if (state.socket !== socket) return;
    state.socket = null;
    $('#connection-label').textContent = 'Reconnecting…';
    window.clearTimeout(state.reconnectTimer);
    state.reconnectTimer = window.setTimeout(connectWebSocket, 1500);
  });
  socket.addEventListener('error', () => socket.close());
  socket.addEventListener('message', (event) => {
    if (state.socket !== socket) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    state.lastHeartbeatAt = Date.now();
    if (message.type === 'heartbeat') {
      $('#connection-label').textContent = message.data.lastRefreshError ? 'Связь есть · ошибка сканирования' : message.data.refreshInFlight ? 'Connected · scanning…' : 'Connected';
      if (message.data.services) {
        state.health = { ...state.health, services: message.data.services };
        const notificationSettings = message.data.services.notifications;
        if (state.settings && notificationSettings) {
          state.settings.alertsEnabled = notificationSettings.alertsEnabled;
          state.settings.alertMinEdge = notificationSettings.minAlertEdge;
          if (Array.isArray(notificationSettings.alertBookmakers)) state.settings.alertBookmakers = notificationSettings.alertBookmakers;
          if (Array.isArray(notificationSettings.alertDisciplines)) state.settings.alertDisciplines = notificationSettings.alertDisciplines;
          populateSettings();
        }
        renderConnections();
      }
      renderRealtimeClock();
    }
    if (message.type === 'opportunities') {
      if (!acceptSnapshot(state, message.data)) return;
      trackExecutableTransitions(currentOpportunities());
      renderRealtimeClock();
      renderStats(); renderCards(); renderDiagnostics(); renderQuality();
    }
    if (message.type === 'executions') { state.executions = message.data; renderHistory(); }
  });
}

function renderRealtimeClock() {
  $('#clock-at').textContent = new Date().toLocaleTimeString('ru-RU');
  $('#updated-at').textContent = state.lastDataAt ? new Date(state.lastDataAt).toLocaleTimeString('ru-RU') : '—';
  const stale = !state.lastDataAt || Date.now() - state.lastDataAt > (state.settings?.maxQuoteAgeMs ?? 15_000);
  $('#updated-at').title = stale ? 'Нет свежего снимка данных. Часы и связь не подтверждают свежесть котировок.' : 'Время последнего полученного снимка сканера';
  $('#updated-at').style.color = stale ? '#f4bd50' : '';
}

window.setInterval(() => {
  renderRealtimeClock();
  const statuses = currentOpportunities().map((item) => `${item.id}:${item.status}`).join('|');
  if (statuses !== renderedStatuses) { renderCards(); renderStats(); }
  const socket = state.socket;
  if (socket?.readyState === WebSocket.OPEN && state.lastHeartbeatAt && Date.now() - state.lastHeartbeatAt > 5_000) {
    $('#connection-label').textContent = 'Reconnecting…';
    socket.close();
  }
}, 1_000);

function signedRub(value) { return `${value >= 0 ? '+' : ''}${rub.format(value)}`; }
function formatDuration(value) {
  if (!Number.isFinite(value)) return '—';
  if (value < 1_000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(1)} s`;
  return `${Math.floor(value / 60_000)}m ${Math.floor((value % 60_000) / 1_000)}s`;
}
function formatStart(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'время не указано' : date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;' }[char])); }
let toastTimer;
function showToast(message, error = false) { const toast = $('#toast'); toast.textContent = message; toast.className = `toast show${error ? ' error' : ''}`; clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast.className = 'toast'; }, 4_000); }

$('#only-executable').addEventListener('change', renderCards);
$('#sort-by').addEventListener('change', renderCards);
$('#refresh-button').addEventListener('click', load);
$('#notification-button').addEventListener('click', toggleBrowserAlerts);
$('#open-settings').addEventListener('click', () => $('#settings-panel').classList.add('open'));
$('#filter-settings').addEventListener('click', () => $('#settings-panel').classList.add('open'));
$('#readiness-settings').addEventListener('click', () => $('#settings-panel').classList.add('open'));
$('#close-settings').addEventListener('click', () => $('#settings-panel').classList.remove('open'));
$('#settings-form').addEventListener('submit', saveSettings);
$('#confirm-execution').addEventListener('click', confirmExecution);

renderNotificationButton();
renderRealtimeClock();
connectWebSocket();
await load();
