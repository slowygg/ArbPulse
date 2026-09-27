import { acceptSnapshot, isPositiveOpportunity, withFreshness } from './realtime.js';
import { KNOWN_BOOKMAKERS, KNOWN_DISCIPLINES, getBookmakerLabel, getDisciplineLabel, matchesBookmakerFilter, matchesDisciplineFilter } from '../utils/alert-filters.js';

const FILTER_KEY = 'arbpulse.liveFilters.v2';
const defaultFilters = { discipline: 'all', phase: 'all', bookmaker: 'all', minRoi: 0, maxAge: 15, state: 'all', extreme: false, sort: 'edge' };
const state = {
  opportunities: [], diagnostics: [], quality: { stats: {}, records: [] }, executions: [],
  events: { bookmaker: [], polymarket: [], commonEventCount: 0 }, settings: null, stats: null,
  health: null, funnel: null, plan: null, socket: null, reconnectTimer: null,
  lastHeartbeatAt: 0, lastDataAt: 0, activity: [], opportunityStates: new Map(), providerStates: new Map(),
  filters: loadStoredFilters()
};
const $ = (selector) => document.querySelector(selector);
const rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 });
const pct = (value) => Number.isFinite(Number(value)) ? `${Number(value) >= 0 ? '+' : ''}${Number(value).toFixed(2)}%` : '—';
const ratioPct = (value) => Number.isFinite(Number(value)) ? pct(Number(value) * 100) : '—';
const opportunityNotificationState = new Map();
let browserAlertsEnabled = localStorage.getItem('arbpulse.browserAlerts') === 'enabled';
let alertAudioContext = null;
let renderedStatuses = '';
let funnelRefreshTimer = null;

async function api(path, options = {}) {
  const response = await fetch(path, { signal: AbortSignal.timeout(30_000), ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message ?? body.error ?? 'Request failed');
  return body;
}

async function load() {
  try {
    const [opportunities, diagnostics, quality, settings, history, health, events, funnel] = await Promise.all([
      api('/api/opportunities'), api('/api/diagnostics?limit=100'), api('/api/quality?limit=100'),
      api('/api/settings'), api('/api/history'), api('/api/health'), api('/api/events'),
      api('/api/diagnostics/funnel').catch(() => null)
    ]);
    acceptSnapshot(state, { ...opportunities, diagnostics, quality, events });
    state.settings = settings;
    state.executions = history;
    state.health = health;
    state.funnel = funnel;
    trackExecutableTransitions(state.opportunities, false);
    recordOpportunityActivity(state.opportunities, true);
    pushActivity('info', `Snapshot loaded · ${state.opportunities.length} opportunities`);
    applyFiltersToControls();
    render();
  } catch (error) {
    showToast(`Не удалось загрузить данные: ${error.message}`, true);
  }
}

function render() {
  renderRoute(); renderStats(); renderCards(); renderProviders(); renderDiagnostics();
  renderQuality(); renderHistory(); renderActivity(); renderNotificationButton();
  renderRealtimeClock(); populateSettings();
}

function baseOpportunities() {
  return state.opportunities
    .map((item) => withFreshness(item, state.lastDataAt, state.settings?.maxQuoteAgeMs))
    .filter(isPositiveOpportunity)
    .filter((item) => matchesBookmakerFilter(item, state.settings?.alertBookmakers))
    .filter((item) => matchesDisciplineFilter(item, state.settings?.alertDisciplines));
}

function filteredOpportunities() {
  const filters = state.filters;
  const rows = baseOpportunities().filter((item) => {
    const discipline = normalizeDiscipline(item.discipline ?? item.sport);
    const phase = normalizePhase(item.phase, item.startsAt);
    const operationalState = cardState(item);
    const roi = guaranteedRoi(item);
    const ageSeconds = Number(item.quoteAgeMs) / 1000;
    return (filters.discipline === 'all' || discipline === filters.discipline)
      && (filters.phase === 'all' || phase === filters.phase)
      && (filters.bookmaker === 'all' || item.bookmaker?.name === filters.bookmaker)
      && (!Number.isFinite(Number(filters.minRoi)) || roi >= Number(filters.minRoi))
      && (!Number.isFinite(Number(filters.maxAge)) || ageSeconds <= Number(filters.maxAge))
      && (filters.state === 'all' || operationalState === filters.state)
      && (!filters.extreme || item.extremeArb === true || roi >= 20);
  });
  const sorters = {
    edge: (a, b) => guaranteedRoi(b) - guaranteedRoi(a),
    profit: (a, b) => guaranteedProfit(b) - guaranteedProfit(a),
    freshness: (a, b) => (a.quoteAgeMs ?? Infinity) - (b.quoteAgeMs ?? Infinity),
    time: (a, b) => (b.lifetimeMs ?? 0) - (a.lifetimeMs ?? 0)
  };
  return rows.sort(sorters[filters.sort] ?? sorters.edge);
}

function renderStats() {
  const positive = baseOpportunities().filter((item) => item.lifecycleStatus !== 'DISAPPEARED');
  const confirmed = positive.filter((item) => cardState(item) === 'CONFIRMED');
  $('#bank-value').textContent = rub.format(state.settings?.bankRub ?? 0);
  $('#opportunity-count').textContent = positive.length;
  $('#executable-count').textContent = confirmed.length;
  $('#top-live-count').textContent = positive.length;
  $('#top-confirmed-count').textContent = confirmed.length;
  $('#paper-pnl').textContent = signedRub(state.stats?.paperPnlRub ?? 0);
  $('#mode-label').textContent = state.settings?.paperMode === false ? 'READ ONLY' : 'PAPER MODE';
}

function renderCards() {
  const rows = filteredOpportunities();
  renderedStatuses = baseOpportunities().map((item) => `${item.id}:${item.status}:${Math.round(item.quoteAgeMs ?? 0)}`).join('|');
  $('#visible-count').textContent = rows.length;
  $('#opportunities').innerHTML = rows.length ? rows.map(cardTemplate).join('') : emptyStateTemplate();
  document.querySelectorAll('[data-action="inspect"]').forEach((button) => button.addEventListener('click', () => prepare(button.dataset.id)));
  document.querySelectorAll('[data-action="bookmaker"]').forEach((button) => button.addEventListener('click', () => openBookmaker(button.dataset.id)));
  document.querySelectorAll('[data-action="polymarket"]').forEach((button) => button.addEventListener('click', () => openPolymarket(button.dataset.id)));
  document.querySelectorAll('[data-action="copy"]').forEach((button) => button.addEventListener('click', () => copyOpportunity(button.dataset.id)));
}

function cardTemplate(item) {
  const stateName = cardState(item);
  const discipline = normalizeDiscipline(item.discipline ?? item.sport);
  const phase = normalizePhase(item.phase, item.startsAt);
  const raw = Number(item.rawArbRoiPct);
  const roi = guaranteedRoi(item);
  const profit = guaranteedProfit(item);
  const capital = Number(item.totalCapitalRequired ?? item.deployedRub);
  const bookmakerStake = Number(item.bookmakerStakeRub);
  const polymarketStake = Number(item.polymarketCostUsdc);
  const bestAsk = Number(item.bestAsk);
  const extreme = item.extremeArb === true || roi >= 20;
  const verified = item.bookmaker?.verification?.verified === true;
  const confirmed = stateName === 'CONFIRMED';
  const polymarketUrl = item.polymarket?.url ?? null;
  return `<article class="opportunity-card ${stateName.toLowerCase()}">
    <div class="card-head"><div class="card-badges"><span class="discipline-badge">${escapeHtml(disciplineLabel(discipline))}</span><span class="phase-badge ${phase}">${escapeHtml(phase.toUpperCase())}</span><span class="state-badge ${stateName.toLowerCase()}">${escapeHtml(stateName)}</span>${extreme ? '<span class="extreme-badge">EXTREME</span>' : ''}</div><span class="card-source">${escapeHtml(item.bookmaker?.sourceName ?? 'source')}</span></div>
    <div class="match-title"><h3>${escapeHtml(item.homeTeam)} <span>vs</span> ${escapeHtml(item.awayTeam)}</h3><span>${formatStart(item.startsAt)}</span></div><p class="tournament">${escapeHtml(item.league ?? 'Tournament')} · ${escapeHtml(item.marketType ?? 'winner')}</p>
    <div class="legs"><div class="leg"><div><small>${escapeHtml(item.bookmaker?.name ?? 'Bookmaker')}</small><b>${escapeHtml(item.bookmaker?.outcome ?? '—')}</b><em>Stake ${moneyOrDash(bookmakerStake)}</em></div><div class="leg-price"><strong>${numberOrDash(item.bookmaker?.odds)}</strong><span>decimal odds</span></div></div>
    <div class="leg"><div><small>Polymarket</small><b>${escapeHtml(item.polymarket?.outcome ?? '—')}</b><em>Stake ${Number.isFinite(polymarketStake) ? `${decimal.format(polymarketStake)} USDC` : '—'}</em></div><div class="leg-price"><strong>${Number.isFinite(bestAsk) ? decimal.format(bestAsk) : '—'}</strong><span>${bestAsk > 0 ? `≈ ${decimal.format(1 / bestAsk)} odds` : 'market price'}</span></div></div></div>
    <div class="roi-grid"><div class="roi-metric primary"><small>Guaranteed ROI</small><strong>${pct(roi)}</strong></div><div class="roi-metric"><small>Guaranteed profit</small><strong class="${profit >= 0 ? 'pnl' : ''}">${Number.isFinite(profit) ? signedRub(profit) : '—'}</strong></div><div class="roi-metric neutral"><small>Raw arb ROI</small><strong>${pct(raw)}</strong><small>Capital ${Number.isFinite(capital) ? rub.format(capital) : '—'}</small></div></div>
    <div class="card-meta"><div><small>Quote age</small><b>${formatAge(item.quoteAgeMs)}</b></div><div><small>Lifetime</small><b>${formatDuration(item.lifetimeMs)}</b></div><div><small>Verification</small><b class="verification ${verified ? 'verified' : 'required'}">${verified ? 'VERIFIED' : 'REQUIRED'}</b></div><div><small>Last seen</small><b>${formatClock(item.lastSeen)}</b></div></div>
    ${item.reason && !confirmed ? `<div class="card-reason">${escapeHtml(item.reason)}</div>` : ''}
    <div class="card-actions"><button class="action-button" data-action="copy" data-id="${escapeHtml(item.id)}">COPY</button><button class="action-button" data-action="bookmaker" data-id="${escapeHtml(item.id)}" ${item.bookmaker?.url ? '' : 'disabled'}>BOOKMAKER</button><button class="action-button" data-action="polymarket" data-id="${escapeHtml(item.id)}" ${polymarketUrl ? '' : 'disabled'}>POLYMARKET</button><button class="primary-button" data-action="inspect" data-id="${escapeHtml(item.id)}" ${confirmed ? '' : 'disabled'}>INSPECT</button></div>
  </article>`;
}

function emptyStateTemplate() {
  const bookmaker = state.health?.services?.bookmaker ?? {};
  const polymarket = state.health?.services?.polymarket ?? {};
  const rejected = Object.values(state.funnel?.current?.rejectionReasons ?? {}).reduce((sum, value) => sum + Number(value || 0), 0);
  return `<div class="empty-cards"><h3>No confirmed opportunities right now</h3><p>Scanner is watching supported CS2 and Dota 2 winner markets. A card appears only after mapping, orientation, freshness, liquidity and executable economics pass backend checks.</p><div class="empty-status"><span>API-Sport ${serviceConnected(bookmaker, 'api-sport') ? 'online' : 'waiting'}</span><span>Polymarket ${polymarket.connected ? 'online' : 'waiting'}</span><span>Last update ${state.lastDataAt ? formatClock(state.lastDataAt) : '—'}</span><span>${rejected} rejected checks</span></div></div>`;
}

function renderProviders() {
  const providers = providerModels();
  $('#provider-chips').innerHTML = providers.length ? providers.map((provider) => `<div class="provider-chip ${provider.tone}"><i></i><span><b>${escapeHtml(provider.name)}</b><small>${escapeHtml(provider.detail)}</small></span><em>${escapeHtml(provider.label)}</em></div>`).join('') : '<div class="provider-chip waiting"><i></i><span><b>Providers</b><small>No provider status reported</small></span><em>WAITING</em></div>';
  const polymarketOnline = providers.some((provider) => provider.name === 'Polymarket' && provider.tone === 'online');
  const actionableBookmakerOnline = providers.some((provider) => provider.name !== 'Polymarket' && provider.tone === 'online');
  const anyProviderOnline = providers.some((provider) => provider.tone === 'online');
  const systemReady = polymarketOnline && actionableBookmakerOnline;
  const systemTone = systemReady ? 'online' : anyProviderOnline ? 'degraded' : 'offline';
  const systemLabel = systemReady ? 'SYSTEM ONLINE' : anyProviderOnline ? 'SYSTEM DEGRADED' : 'SYSTEM OFFLINE';
  for (const selector of ['#system-status', '#diagnostic-system-state']) {
    const node = $(selector);
    node.className = `system-state ${systemTone}`;
    node.innerHTML = `<i></i> ${systemLabel}`;
  }
  recordProviderActivity(providers);
}

function providerModels() {
  const bookmaker = state.health?.services?.bookmaker ?? {};
  const sources = Array.isArray(bookmaker.sources) ? bookmaker.sources : (bookmaker.source ? [bookmaker] : []);
  const models = sources.map((source) => {
    const name = sourceName(source);
    const reference = source.referenceOnly === true || /pulsescore/i.test(source.source ?? '');
    const limited = /pinnwire/i.test(source.source ?? '') || source.mappingOnly === true;
    const connected = source.connected === true;
    const tone = connected ? reference ? 'reference' : limited ? 'limited' : 'online' : source.nextRetryAt > Date.now() ? 'degraded' : 'offline';
    const quotes = source.actionableQuoteCount ?? source.quoteCount ?? source.quotesFetched;
    const detail = connected
      ? `${source.realtime ? 'realtime' : 'snapshot'} · ${source.fixtureCount ?? source.eventsFetched ?? 0} events${Number.isFinite(Number(quotes)) ? ` · ${quotes} quotes` : ''}`
      : source.nextRetryAt > Date.now() ? `retry ${formatClock(source.nextRetryAt)}` : cleanProviderError(source.lastError ?? 'not configured');
    return { name, tone, label: reference ? 'REFERENCE' : limited ? 'LIMITED' : connected ? 'ONLINE' : tone === 'degraded' ? 'PAUSED' : 'OFFLINE', detail, raw: source };
  });
  const polymarket = state.health?.services?.polymarket ?? {};
  models.push({ name: 'Polymarket', tone: polymarket.connected ? 'online' : 'offline', label: polymarket.connected ? (polymarket.realtime ? 'REALTIME' : 'ONLINE') : 'OFFLINE', detail: polymarket.connected ? `${polymarket.freshBookCount ?? polymarket.marketCount ?? 0} fresh books` : cleanProviderError(polymarket.lastError ?? 'market data unavailable'), raw: polymarket });
  return models;
}

function renderDiagnostics() {
  const funnel = state.funnel?.current ?? null;
  const counts = funnel?.counts ?? {};
  const summary = [['Bookmaker events', counts.bookmakerEventsFetched ?? counts.bookmakerEvents], ['Quotes fetched', counts.bookmakerQuotesFetched], ['Quote candidates', counts.bookmakerQuoteCandidates], ['Market candidates', counts.marketCandidates], ['Positive opportunities', counts.positiveOpportunities]];
  $('#diagnostic-summary').innerHTML = summary.map(([label, value]) => `<article><span class="metric-label">${escapeHtml(label)}</span><strong>${value ?? '—'}</strong></article>`).join('');
  $('#provider-diagnostics').innerHTML = providerModels().map((provider) => providerDetailTemplate(provider)).join('');
  const funnelRows = Object.entries(counts);
  $('#funnel-metrics').innerHTML = funnelRows.length ? funnelRows.map(([key, value]) => `<div class="funnel-row"><span>${escapeHtml(funnelLabel(key))}</span><b>${value}</b></div>`).join('') : '<div class="empty-inline">No completed funnel snapshot yet.</div>';
  const rows = state.diagnostics ?? [];
  $('#diagnostics-body').innerHTML = rows.length ? rows.map((item) => `<tr><td>${formatClock(item.checkedAt ?? item.lastSeen)}</td><td><b>${escapeHtml(item.bookmaker)}</b></td><td><b>${escapeHtml(item.homeTeam)} — ${escapeHtml(item.awayTeam)}</b><small>${escapeHtml(item.league)} · ${formatStart(item.startsAt)}</small></td><td><span class="diagnostic-status ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></td><td>${escapeHtml(item.reason)}</td><td>${item.checkCount ?? 1}</td></tr>`).join('') : '<tr><td colspan="6" class="empty-inline">No comparison attempts recorded yet.</td></tr>';
}

function providerDetailTemplate(provider) {
  const raw = provider.raw ?? {};
  const metrics = [['Status', provider.label], ['Transport', raw.realtime ? 'WebSocket' : raw.transport ?? 'REST'], ['Events', raw.fixtureCount ?? raw.eventsFetched], ['Quotes', raw.quotesFetched ?? raw.quoteCount], ['Actionable', raw.actionableQuoteCount], ['Reference', raw.referenceQuoteCount], ['Mapping only', raw.mappingOnlyQuoteCount], ['Last update', raw.lastStreamMessageAt ? formatClock(raw.lastStreamMessageAt) : '—'], ['Resync', raw.streamNeedsResync == null ? '—' : raw.streamNeedsResync ? 'REQUIRED' : 'OK']];
  return `<details class="provider-detail" open><summary><i></i><b>${escapeHtml(provider.name)}</b><span>${escapeHtml(provider.detail)}</span></summary><dl>${metrics.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${value ?? '—'}</dd></div>`).join('')}</dl></details>`;
}

function renderQuality() {
  const stats = state.quality?.stats ?? {};
  $('#quality-summary').textContent = `${stats.liveObserved ?? 0} live · ${stats.actionableWindows ?? 0} actionable windows · ${stats.mockObserved ?? 0} demo`;
  const rows = [...(state.quality?.records ?? [])];
  const sort = $('#history-sort')?.value ?? 'newest';
  const sorters = { newest: (a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0), roi: (a, b) => Number(b.executableGuaranteedRoiPct ?? -Infinity) - Number(a.executableGuaranteedRoiPct ?? -Infinity), profit: (a, b) => Number(b.executableGuaranteedProfit ?? -Infinity) - Number(a.executableGuaranteedProfit ?? -Infinity), lifetime: (a, b) => (b.lifetimeMs ?? 0) - (a.lifetimeMs ?? 0) };
  rows.sort(sorters[sort] ?? sorters.newest);
  $('#quality-body').innerHTML = rows.length ? rows.map((item) => `<tr><td>${formatClock(item.lastSeen)}<small>${formatDate(item.lastSeen)}</small></td><td>${escapeHtml((item.phase ?? '—').toUpperCase())}</td><td>${escapeHtml(disciplineLabel(normalizeDiscipline(item.discipline)))}</td><td><b>${escapeHtml(item.homeTeam)} — ${escapeHtml(item.awayTeam)}</b><small>${escapeHtml(item.marketType ?? 'winner')} · ${escapeHtml(item.id)}</small></td><td>${escapeHtml(item.bookmaker)}</td><td>${pct(item.rawArbRoiPct)}</td><td>${pct(item.executableGuaranteedRoiPct)}</td><td class="${Number(item.executableGuaranteedProfit) >= 0 ? 'pnl' : ''}">${Number.isFinite(Number(item.executableGuaranteedProfit)) ? signedRub(Number(item.executableGuaranteedProfit)) : '—'}</td><td>${formatDuration(item.lifetimeMs)}</td><td><span class="quality-status ${escapeHtml(item.qualityOutcome)}">${escapeHtml(item.qualityOutcome)}</span><small>${escapeHtml(item.reasonDisappeared ?? (item.lifecycleStatus === 'DISAPPEARED' ? 'No longer observed' : 'Monitoring'))}</small></td></tr>`).join('') : '<tr><td colspan="10" class="empty-inline">Opportunity history is empty.</td></tr>';
}

function renderHistory() {
  const rows = state.executions ?? [];
  $('#history-body').innerHTML = rows.length ? rows.map((item) => `<tr><td>${formatClock(item.createdAt)}<small>${formatDate(item.createdAt)}</small></td><td>${escapeHtml(item.id)}</td><td>${escapeHtml(item.opportunityId)}</td><td><span class="diagnostic-status ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></td><td>${rub.format(item.plannedAmountRub ?? 0)}</td><td>${item.filledAmountRub ? rub.format(item.filledAmountRub) : '—'}</td><td class="${item.realizedPnlRub != null ? 'pnl' : ''}">${item.realizedPnlRub != null ? signedRub(item.realizedPnlRub) : '—'}</td></tr>`).join('') : '<tr><td colspan="7" class="empty-inline">No paper executions yet.</td></tr>';
}

function renderActivity() {
  $('#activity-list').innerHTML = state.activity.length ? state.activity.map((item) => `<div class="activity-item ${item.type}"><time>${formatClock(item.at)}</time><i></i><b>${escapeHtml(item.message)}</b></div>`).join('') : '<div class="empty-inline">Waiting for the first update…</div>';
}

function recordOpportunityActivity(opportunities, initial = false) {
  const currentIds = new Set();
  for (const item of opportunities) {
    currentIds.add(item.id);
    const next = cardState(item);
    const previous = state.opportunityStates.get(item.id);
    state.opportunityStates.set(item.id, next);
    if (!initial && previous !== next) pushActivity(next === 'CONFIRMED' ? 'confirmed' : next === 'STALE' ? 'warning' : 'info', `${item.homeTeam} — ${item.awayTeam} · ${previous ? `${previous} → ` : ''}${next}`);
  }
  for (const [id, previous] of state.opportunityStates) if (!currentIds.has(id)) { if (!initial) pushActivity('warning', `${id} · ${previous} → CLOSED`); state.opportunityStates.delete(id); }
}

function recordProviderActivity(providers) {
  for (const provider of providers) {
    const previous = state.providerStates.get(provider.name);
    state.providerStates.set(provider.name, provider.label);
    if (previous && previous !== provider.label) pushActivity(provider.tone === 'online' ? 'confirmed' : 'warning', `${provider.name} · ${previous} → ${provider.label}`);
  }
}

function pushActivity(type, message) {
  if (state.activity[0]?.message === message) return;
  state.activity.unshift({ type, message, at: Date.now() });
  state.activity = state.activity.slice(0, 20);
}

function renderNotificationButton() {
  const button = $('#notification-button');
  const permission = 'Notification' in window ? Notification.permission : 'unsupported';
  button.classList.toggle('active', browserAlertsEnabled);
  button.textContent = browserAlertsEnabled ? '●' : '◇';
  button.title = browserAlertsEnabled ? `Alerts enabled (${permission})` : 'Enable opportunity alerts';
}

async function toggleBrowserAlerts() {
  if (browserAlertsEnabled) { browserAlertsEnabled = false; localStorage.removeItem('arbpulse.browserAlerts'); renderNotificationButton(); return showToast('Browser alerts disabled.'); }
  if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  browserAlertsEnabled = true; localStorage.setItem('arbpulse.browserAlerts', 'enabled'); ensureAlertAudio(); renderNotificationButton(); showToast('Opportunity alerts enabled.');
}

function trackExecutableTransitions(opportunities, notify = true) {
  const present = new Set(opportunities.map((item) => item.id));
  for (const id of opportunityNotificationState.keys()) if (!present.has(id)) opportunityNotificationState.delete(id);
  for (const item of opportunities) {
    const previousStatus = opportunityNotificationState.get(item.id);
    opportunityNotificationState.set(item.id, item.status);
    if (notify && browserAlertsEnabled && item.status === 'EXECUTABLE' && previousStatus !== 'EXECUTABLE') sendBrowserOpportunityAlert(item);
  }
}

function sendBrowserOpportunityAlert(item) {
  playAlertTone();
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const notification = new Notification('ArbPulse: confirmed opportunity', { body: `${item.homeTeam} — ${item.awayTeam}\n${item.bookmaker.name}: ${item.bookmaker.outcome} @ ${decimal.format(item.bookmaker.odds)}\nGuaranteed ROI ${pct(guaranteedRoi(item))}`, tag: `arbpulse-${item.id}`, requireInteraction: true });
  notification.onclick = () => { window.focus(); location.hash = 'live'; notification.close(); };
}

function ensureAlertAudio() {
  if (!alertAudioContext) { const AudioContext = window.AudioContext ?? window.webkitAudioContext; if (AudioContext) alertAudioContext = new AudioContext(); }
  if (alertAudioContext?.state === 'suspended') void alertAudioContext.resume();
}

function playAlertTone() {
  ensureAlertAudio(); if (!alertAudioContext) return;
  const oscillator = alertAudioContext.createOscillator(); const gain = alertAudioContext.createGain();
  oscillator.frequency.setValueAtTime(880, alertAudioContext.currentTime); gain.gain.setValueAtTime(0.0001, alertAudioContext.currentTime); gain.gain.exponentialRampToValueAtTime(0.16, alertAudioContext.currentTime + 0.02); gain.gain.exponentialRampToValueAtTime(0.0001, alertAudioContext.currentTime + 0.3); oscillator.connect(gain).connect(alertAudioContext.destination); oscillator.start(); oscillator.stop(alertAudioContext.currentTime + 0.31);
}

async function prepare(opportunityId) {
  try {
    const plan = await api('/api/execution/prepare', { method: 'POST', body: JSON.stringify({ opportunityId }) }); state.plan = plan;
    $('#plan-title').textContent = `Plan ${plan.id} · ${plan.paperMode ? 'PAPER' : 'READ ONLY'}`;
    const passedChecks = plan.preflight?.checks?.filter((check) => check.passed).length ?? 0; const totalChecks = plan.preflight?.checks?.length ?? 0;
    $('#plan-content').innerHTML = `<div class="plan-grid"><div><small>${escapeHtml(plan.bookmaker.name)}</small><b>${escapeHtml(plan.bookmaker.outcome)} @ ${decimal.format(plan.bookmaker.odds)}</b><b>${rub.format(plan.bookmaker.stakeRub)}</b></div><div><small>POLYMARKET</small><b>${escapeHtml(plan.polymarket.outcome)} · VWAP ${decimal.format(plan.polymarket.vwap)}</b><b>${decimal.format(plan.polymarket.stakeUsdc)} USDC</b></div><div><small>EXECUTABLE EDGE</small><b class="pnl">${ratioPct(plan.executableEdge)}</b></div><div><small>EXPECTED PROFIT</small><b class="pnl">${signedRub(plan.expectedProfitRub)}</b></div></div><p class="preflight-result ${plan.preflight?.passed ? 'passed' : 'failed'}">PREFLIGHT ${plan.preflight?.passed ? 'PASSED' : 'FAILED'} · ${passedChecks}/${totalChecks}</p><p class="plan-note">PAPER MODE: confirmation performs a fresh server-side preflight and records only a simulation. No real order is placed.</p>`;
    $('#confirm-execution').textContent = 'CONFIRM PAPER SIMULATION'; $('#execution-dialog').showModal();
  } catch (error) { showToast(error.message, true); }
}

async function confirmExecution() {
  if (!state.plan) return;
  const button = $('#confirm-execution'); button.disabled = true; button.textContent = 'CHECKING…';
  try { const result = await api(`/api/execution/${encodeURIComponent(state.plan.id)}/confirm`, { method: 'POST', body: '{}' }); $('#execution-dialog').close(); showToast(`Paper execution: ${result.status}`); await refreshHistory(); }
  catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; button.textContent = 'CONFIRM PAPER SIMULATION'; }
}

function openBookmaker(opportunityId) { const opportunity = state.opportunities.find((item) => item.id === opportunityId); if (!opportunity?.bookmaker?.url) return showToast('No bookmaker deep link for this quote.', true); window.open(opportunity.bookmaker.url, '_blank', 'noopener,noreferrer'); }
function openPolymarket(opportunityId) { const opportunity = state.opportunities.find((item) => item.id === opportunityId); if (!opportunity?.polymarket?.url) return showToast('No Polymarket market link for this quote.', true); window.open(opportunity.polymarket.url, '_blank', 'noopener,noreferrer'); }

async function copyOpportunity(opportunityId) {
  const item = state.opportunities.find((opportunity) => opportunity.id === opportunityId); if (!item) return;
  const text = `${item.homeTeam} — ${item.awayTeam}\n${item.bookmaker?.name}: ${item.bookmaker?.outcome} @ ${item.bookmaker?.odds}\nPolymarket: ${item.polymarket?.outcome} @ ${item.bestAsk}\nGuaranteed ROI: ${pct(guaranteedRoi(item))}`;
  try { await navigator.clipboard.writeText(text); showToast('Opportunity copied.'); } catch { showToast('Clipboard is unavailable.', true); }
}

async function refreshHistory() { try { state.executions = await api('/api/history'); renderHistory(); } catch { /* WebSocket will retry. */ } }

function populateSettings() {
  if (!state.settings) return;
  const form = $('#settings-form');
  for (const [key, value] of Object.entries(state.settings)) { const field = form.elements.namedItem(key); if (!field || document.activeElement === field) continue; if (field.type === 'checkbox') field.checked = Boolean(value); else field.value = ['minExecutableEdge', 'alertMinEdge'].includes(key) ? value * 100 : value; }
  renderFilterChips('bookmaker-chips', 'alertBookmakers', KNOWN_BOOKMAKERS, getBookmakerLabel); renderFilterChips('discipline-chips', 'alertDisciplines', KNOWN_DISCIPLINES, getDisciplineLabel); $('#trading-warning').textContent = 'PAPER MODE is enforced. Real orders remain disabled.';
}

function renderFilterChips(containerId, settingName, knownValues, labelFn) {
  const selected = new Set(state.settings?.[settingName] ?? []);
  $('#' + containerId).innerHTML = knownValues.map((value) => `<label class="filter-chip"><input type="checkbox" name="${settingName}" value="${escapeHtml(value)}" ${selected.has(value) ? 'checked' : ''} /> ${escapeHtml(labelFn(value))}</label>`).join('');
}

async function saveSettings(event) {
  event.preventDefault(); const form = event.currentTarget; const payload = Object.fromEntries(new FormData(form).entries());
  payload.alertBookmakers = Array.from(form.querySelectorAll('input[name="alertBookmakers"]:checked')).map((input) => input.value); payload.alertDisciplines = Array.from(form.querySelectorAll('input[name="alertDisciplines"]:checked')).map((input) => input.value); payload.minExecutableEdge = Number(payload.minExecutableEdge) / 100; payload.alertMinEdge = Number(payload.alertMinEdge) / 100; payload.alertsEnabled = form.elements.namedItem('alertsEnabled').checked;
  try { state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) }); render(); $('#settings-panel').classList.remove('open'); showToast('Settings saved.'); }
  catch (error) { showToast(error.message, true); }
}

function connectWebSocket() {
  if ([WebSocket.OPEN, WebSocket.CONNECTING].includes(state.socket?.readyState)) return;
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws'; const socket = new WebSocket(`${protocol}://${location.host}/ws/opportunities`); state.socket = socket;
  socket.addEventListener('open', () => { if (state.socket === socket) { state.lastHeartbeatAt = Date.now(); $('#connection-label').textContent = 'Connected'; } });
  socket.addEventListener('close', () => { if (state.socket === socket) { state.socket = null; $('#connection-label').textContent = 'Reconnecting…'; clearTimeout(state.reconnectTimer); state.reconnectTimer = setTimeout(connectWebSocket, 1500); } });
  socket.addEventListener('error', () => socket.close());
  socket.addEventListener('message', (event) => {
    if (state.socket !== socket) return; let message; try { message = JSON.parse(event.data); } catch { return; } state.lastHeartbeatAt = Date.now();
    if (message.type === 'heartbeat') {
      $('#connection-label').textContent = message.data.lastRefreshError ? 'Connected · scan degraded' : message.data.refreshInFlight ? 'Connected · scanning' : 'Connected';
      if (message.data.services) { state.health = { ...state.health, services: message.data.services }; const notifications = message.data.services.notifications; if (state.settings && notifications) { state.settings.alertsEnabled = notifications.alertsEnabled; state.settings.alertMinEdge = notifications.minAlertEdge; if (Array.isArray(notifications.alertBookmakers)) state.settings.alertBookmakers = notifications.alertBookmakers; if (Array.isArray(notifications.alertDisciplines)) state.settings.alertDisciplines = notifications.alertDisciplines; } renderProviders(); populateSettings(); renderActivity(); }
      renderRealtimeClock();
    }
    if (message.type === 'opportunities') { const previous = [...state.opportunities]; if (!acceptSnapshot(state, message.data)) return; trackExecutableTransitions(state.opportunities); recordOpportunityActivity(state.opportunities, previous.length === 0 && state.opportunityStates.size === 0); renderStats(); renderCards(); renderDiagnostics(); renderQuality(); renderActivity(); renderRealtimeClock(); scheduleFunnelRefresh(); }
    if (message.type === 'executions') { state.executions = message.data; renderHistory(); }
  });
}

function scheduleFunnelRefresh() {
  if (funnelRefreshTimer) return;
  funnelRefreshTimer = setTimeout(async () => { funnelRefreshTimer = null; try { state.funnel = await api('/api/diagnostics/funnel'); renderDiagnostics(); } catch { /* Non-critical diagnostic endpoint. */ } }, 1000);
}

function renderRealtimeClock() {
  $('#clock-at').textContent = new Date().toLocaleTimeString('ru-RU'); $('#updated-at').textContent = state.lastDataAt ? formatClock(state.lastDataAt) : '—';
  const stale = !state.lastDataAt || Date.now() - state.lastDataAt > (state.settings?.maxQuoteAgeMs ?? 15000); $('#updated-at').style.color = stale ? '#e7ad55' : ''; $('#updated-at').title = stale ? 'No fresh scanner snapshot.' : 'Last scanner snapshot';
}

function renderRoute() {
  const raw = location.hash.replace('#', '').toLowerCase(); const route = ['history', 'diagnostics'].includes(raw) ? raw : 'live';
  document.querySelectorAll('[data-view]').forEach((view) => view.classList.toggle('active', view.dataset.view === route)); document.querySelectorAll('[data-view-link]').forEach((link) => link.classList.toggle('active', link.dataset.viewLink === route));
}

function bindFilterControls() {
  const bindings = { '#filter-discipline': 'discipline', '#filter-phase': 'phase', '#filter-bookmaker': 'bookmaker', '#filter-min-roi': 'minRoi', '#filter-max-age': 'maxAge', '#filter-state': 'state', '#filter-extreme': 'extreme', '#sort-by': 'sort' };
  for (const [selector, key] of Object.entries(bindings)) $(selector).addEventListener('change', (event) => { state.filters[key] = event.target.type === 'checkbox' ? event.target.checked : event.target.type === 'number' ? Number(event.target.value) : event.target.value; storeFilters(); renderCards(); });
  $('#reset-filters').addEventListener('click', () => { state.filters = { ...defaultFilters }; storeFilters(); applyFiltersToControls(); renderCards(); });
}

function applyFiltersToControls() {
  const values = { '#filter-discipline': state.filters.discipline, '#filter-phase': state.filters.phase, '#filter-bookmaker': state.filters.bookmaker, '#filter-min-roi': state.filters.minRoi, '#filter-max-age': state.filters.maxAge, '#filter-state': state.filters.state, '#filter-extreme': state.filters.extreme, '#sort-by': state.filters.sort };
  for (const [selector, value] of Object.entries(values)) { const node = $(selector); if (!node) continue; if (node.type === 'checkbox') node.checked = Boolean(value); else node.value = value; }
}

function loadStoredFilters() { try { return { ...defaultFilters, ...JSON.parse(localStorage.getItem(FILTER_KEY) ?? '{}') }; } catch { return { ...defaultFilters }; } }
function storeFilters() { localStorage.setItem(FILTER_KEY, JSON.stringify(state.filters)); }
function cardState(item) { if (item.status === 'EXECUTABLE') return 'CONFIRMED'; if (item.status === 'UNVERIFIED_MAPPING') return 'VERIFYING'; if (item.status === 'STALE') return 'STALE'; if (['INVALID', 'BLOCKED', 'SUSPICIOUS'].includes(item.status)) return 'REJECTED'; return 'DETECTED'; }
function normalizeDiscipline(value) { const normalized = String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, ''); if (normalized.includes('dota')) return 'dota2'; if (normalized.includes('counter') || normalized.includes('cs2') || normalized === 'csgo') return 'cs2'; return normalized || 'unknown'; }
function disciplineLabel(value) { return ({ cs2: 'CS2', dota2: 'DOTA 2', unknown: 'ESPORTS' })[value] ?? String(value).toUpperCase(); }
function normalizePhase(value, startsAt) { const normalized = String(value ?? '').toLowerCase(); if (normalized === 'live' || normalized === 'prematch') return normalized; return Date.parse(startsAt) <= Date.now() ? 'live' : 'prematch'; }
function guaranteedRoi(item) { const direct = Number(item.executableGuaranteedRoiPct); return Number.isFinite(direct) ? direct : Number(item.executableEdge) * 100; }
function guaranteedProfit(item) { const direct = Number(item.executableGuaranteedProfit ?? item.potentialProfitRub); return Number.isFinite(direct) ? direct : -Infinity; }
function serviceConnected(service, sourcePattern) { return (service.sources ?? [service]).some((source) => source.connected && String(source.source ?? '').includes(sourcePattern)); }
function sourceName(source) { return ({ 'api-sport-rest': 'API-Sport', 'api-sport-websocket': 'API-Sport', 'oddspapi-rest': 'OddsPapi', 'odds-api-io-rest': 'Odds-API.io', 'odds-api-io-websocket': 'Odds-API.io', 'pulsescore-rest': 'PulseScore', 'esports-odds-rest': 'EsportsOdds', 'pinnwire-rest': 'PinnWire' })[source.source] ?? source.bookmaker ?? source.source ?? 'Bookmaker'; }
function cleanProviderError(value) { return String(value ?? '').replace(/https?:\/\/\S+/gi, '[redacted-url]').replace(/[?&](token|key|api_key)=[^&\s]+/gi, '$1=[redacted]').slice(0, 120); }
function funnelLabel(key) { return ({ bookmakerEventsFetched: 'Bookmaker events fetched', bookmakerQuotesFetched: 'Bookmaker quotes fetched', bookmakerQuoteCandidates: 'Quote candidates', bookmakerQuotesFresh: 'Fresh candidate quotes', bookmakerQuotesStale: 'Stale candidate quotes', polymarketEventsFetched: 'Polymarket events fetched', eventCandidatePairs: 'Comparison attempts', eventsMatched: 'Events matched', marketCandidates: 'Market candidates', marketsMatched: 'Markets matched', positiveOpportunities: 'Positive opportunities', executableOpportunities: 'Executable opportunities', telegramEligible: 'Telegram eligible' })[key] ?? key.replace(/([A-Z])/g, ' $1').toLowerCase(); }
function numberOrDash(value) { return Number.isFinite(Number(value)) ? decimal.format(Number(value)) : '—'; }
function moneyOrDash(value) { return Number.isFinite(value) ? rub.format(value) : '—'; }
function signedRub(value) { return `${value >= 0 ? '+' : ''}${rub.format(value)}`; }
function formatAge(value) { return Number.isFinite(Number(value)) ? Number(value) < 1000 ? `${Math.round(Number(value))} ms` : `${(Number(value) / 1000).toFixed(1)} s` : '—'; }
function formatDuration(value) { if (!Number.isFinite(Number(value))) return '—'; const ms = Number(value); if (ms < 1000) return `${Math.round(ms)} ms`; if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`; return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`; }
function formatStart(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? 'time unknown' : date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); }
function formatClock(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('ru-RU'); }
function formatDate(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('ru-RU'); }
function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;' })[char]); }
let toastTimer;
function showToast(message, error = false) { const toast = $('#toast'); toast.textContent = message; toast.className = `toast show${error ? ' error' : ''}`; clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast.className = 'toast'; }, 4000); }

window.addEventListener('hashchange', renderRoute);
window.setInterval(() => {
  renderRealtimeClock(); const statuses = baseOpportunities().map((item) => `${item.id}:${item.status}:${Math.round(item.quoteAgeMs ?? 0)}`).join('|'); if (statuses !== renderedStatuses) { renderCards(); renderStats(); }
  if (state.socket?.readyState === WebSocket.OPEN && state.lastHeartbeatAt && Date.now() - state.lastHeartbeatAt > 5000) state.socket.close();
}, 1000);

bindFilterControls();
$('#history-sort').addEventListener('change', renderQuality);
$('#refresh-button').addEventListener('click', load);
$('#notification-button').addEventListener('click', toggleBrowserAlerts);
$('#open-settings').addEventListener('click', () => $('#settings-panel').classList.add('open'));
$('#close-settings').addEventListener('click', () => $('#settings-panel').classList.remove('open'));
$('#settings-form').addEventListener('submit', saveSettings);
$('#confirm-execution').addEventListener('click', confirmExecution);

applyFiltersToControls(); renderRoute(); renderNotificationButton(); renderRealtimeClock(); connectWebSocket(); await load();
