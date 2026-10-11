import { acceptSnapshot, isPositiveOpportunity, withFreshness } from './realtime.js';
import { bookmakerProviderModel, meaningfulProviderTransition, polymarketProviderModel } from './provider-status.js';
import { KNOWN_BOOKMAKERS, KNOWN_DISCIPLINES, KNOWN_PHASES, getBookmakerLabel, getDisciplineLabel, matchesBookmakerFilter, matchesDisciplineFilter } from '../utils/alert-filters.js';
import { DEFAULT_MIN_OPPORTUNITY_EDGE, meetsMinimumRawEdge } from '../utils/opportunity-feed.js';
import { buildMarketWatchPreview, finiteWatchNumber, marketWatchRawEdge } from './market_watch.js';
import { workspaceState, canPreparePolymarket } from './workspace_state.js';
import { renderPreparationQueue } from './preparation.js';

const FILTER_KEY = 'arbpulse.liveFilters.v2';
const renderedShadows = new Set();
let paperTradePlan = null;
const defaultFilters = { discipline: 'all', phase: 'all', bookmaker: 'all', minRoi: DEFAULT_MIN_OPPORTUNITY_EDGE * 100, maxAge: 15, state: 'all', extreme: false, sort: 'edge' };
const state = {
  opportunities: [], opportunityHistory: [], diagnostics: [], quality: { stats: {}, records: [] }, executions: [],
  events: { bookmaker: [], polymarket: [], commonEventCount: 0 }, settings: null, stats: null,
  health: null, funnel: null, plan: null, marathonOrientation: [], socket: null, reconnectTimer: null,
  canary: null,
  preparationEvents: [],
  pendingOrientationConfirmation: null,
  pendingWindowConfirmation: null,
  selectedWorkspaceKey: null,
  workspacePhase: 'all',
  canaryReadyDisplayedAtByPlan: new Map(),
  lastHeartbeatAt: 0, lastDataAt: 0, activity: [], opportunityStates: new Map(), providerStates: new Map(),
  filters: loadStoredFilters(), selectedOpportunityId: null
};
const $ = (selector) => document.querySelector(selector);
const rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 });
const pct = (value) => { const number = finiteWatchNumber(value); return number === null ? '—' : `${number >= 0 ? '+' : ''}${number.toFixed(2)}%`; };
const ratioPct = (value) => { const number = finiteWatchNumber(value); return number === null ? '—' : pct(number * 100); };
const opportunityNotificationState = new Map();
let browserAlertsEnabled = localStorage.getItem('arbpulse.browserAlerts') === 'enabled';
let alertAudioContext = null;
let renderedStatuses = '';
let funnelRefreshTimer = null;

async function api(path, options = {}) {
  const response = await fetch(path, { signal: AbortSignal.timeout(30_000), credentials: 'same-origin', ...options, headers: { 'Content-Type': 'application/json', ...(options.method === 'POST' ? { 'X-ArbPulse-Operator-Action': '1' } : {}), ...options.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message ?? body.error ?? 'Request failed');
  return body;
}

async function load() {
  try {
    const [opportunities, diagnostics, quality, settings, history, health, events, funnel, marathonOrientation] = await Promise.all([
      api('/api/opportunities'), api('/api/diagnostics?limit=100'), api('/api/quality?limit=100'),
      api('/api/settings'), api('/api/history'), api('/api/health'), api('/api/events'),
      api('/api/diagnostics/funnel').catch(() => null), api('/api/bookmaker-orientation/candidates').catch(() => api('/api/marathon-orientation/candidates').catch(() => []))
    ]);
    acceptSnapshot(state, { ...opportunities, diagnostics, quality, events });
    state.settings = settings;
    syncRawEdgeSetting(settings.minOpportunityEdge);
    state.executions = history;
    state.health = health;
    state.funnel = funnel;
    state.marathonOrientation = marathonOrientation;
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
  renderRealtimeClock(); populateSettings(); renderFx(); renderSettingsActions(); renderMarathonOrientation();
}

function renderMarathonOrientation() {
  const count = $('#marathon-orientation-count');
  const list = $('#marathon-orientation-list');
  if (!count || !list) return;
  const rows = Array.isArray(state.marathonOrientation) ? state.marathonOrientation : [];
  count.textContent = String(rows.length);
  if (!rows.length) {
    list.innerHTML = '<div class="empty-inline">No current bookmaker orientation pairs.</div>';
    return;
  }
  list.innerHTML = rows.map((row) => `<article class="marathon-orientation-card">
    <div class="card-head"><div class="card-badges"><span class="phase-badge">${escapeHtml(String(row.phase ?? 'UNKNOWN'))}</span><span class="state-badge ${row.fresh ? 'detected' : 'stale'}">${escapeHtml(row.status ?? 'STALE')}</span></div><span class="card-source">${escapeHtml(String(row.bookmaker ?? 'BOOKMAKER').toUpperCase())} — ${row.orientationVerified ? 'EVENT VERIFIED ONLY' : 'ORIENTATION REQUIRED'}</span></div>
    <h3>${escapeHtml(row.discipline ?? 'Esports')} · ${escapeHtml(row.providerEventId ?? '—')}</h3>
    <p class="workspace-note">Event teams${row.orientationVerified ? '' : ' (orientation not assigned)'}: Home/event side: <b>${escapeHtml(row.homeTeam ?? '—')}</b> · Away/event side: <b>${escapeHtml(row.awayTeam ?? '—')}</b></p>
    <div class="workspace-kv"><span>${escapeHtml(String(row.bookmaker ?? 'Bookmaker'))} w1 <b>${numberOrDash(row.w1?.odds)}</b></span><span>${escapeHtml(String(row.bookmaker ?? 'Bookmaker'))} w2 <b>${numberOrDash(row.w2?.odds)}</b></span><span>Quote age <b>${formatAge(row.quoteAgeMs)}</b></span><span>Orientation <b>${row.orientationVerified ? 'VERIFIED FOR THIS EVENT ONLY' : 'UNVERIFIED'}</b></span></div>
    ${row.orientationVerified ? `<p class="workspace-note">${escapeHtml(String(row.bookmaker ?? 'Bookmaker'))} orientation verified for this event only: w1 → <b>${escapeHtml(row.w1Team ?? '—')}</b>; w2 → <b>${escapeHtml(row.w2Team ?? '—')}</b>. This is not a bookmaker-global rule.</p>` : ''}
    <label class="orientation-field">Team shown as first outcome<input data-marathon-first-team data-id="${escapeHtml(row.candidateId)}" placeholder="Enter Marathon's first outcome team" /></label>
    <div class="workspace-kv"><label>Actual home odds<input type="number" min="1.01" step="0.01" data-marathon-home-odds data-id="${escapeHtml(row.candidateId)}" /></label><label>Actual away odds<input type="number" min="1.01" step="0.01" data-marathon-away-odds data-id="${escapeHtml(row.candidateId)}" /></label></div>
    <label class="orientation-field">Note (optional)<input data-marathon-note data-id="${escapeHtml(row.candidateId)}" /></label>
    <div class="orientation-actions"><button class="primary-button" data-marathon-verify data-choice="home" data-id="${escapeHtml(row.candidateId)}">W1 = ${escapeHtml(row.homeTeam ?? 'HOME')}</button><button class="action-button" data-marathon-verify data-choice="away" data-id="${escapeHtml(row.candidateId)}">W1 = ${escapeHtml(row.awayTeam ?? 'AWAY')}</button><button class="action-button" data-marathon-verify data-choice="inconclusive" data-id="${escapeHtml(row.candidateId)}">INCONCLUSIVE</button></div>
  </article>`).join('');
  document.querySelectorAll('[data-marathon-verify]').forEach((button) => button.addEventListener('click', () => verifyMarathonOrientation(button.dataset.id, button.dataset.choice)));
}

async function refreshPreparation() {
  const queue = $('#prepared-events'), workspace = $('#shadow-workspace');
  if (!queue || !workspace) return;
  try {
    const [report, trace, canary] = await Promise.all([api('/api/preparation/summary'), api('/api/shadow/workspace'), api('/api/canary').catch(() => null)]);
    state.canary = canary;
    const events = Array.isArray(report.events) ? report.events : [];
    state.preparationEvents = events;
    const prepared = Number(report.preparedLiveEvents);
    const matched = Number(report.matchedLiveEvents);
    $('#top-prepared-count').textContent = Number.isFinite(prepared) && Number.isFinite(matched) ? `${prepared} / ${matched}` : '— / —';
    queue.innerHTML = renderPreparationQueue(report);
    renderWorkspace(filteredOpportunities());
    queue.querySelectorAll('[data-preparation-map]').forEach((button) => button.addEventListener('click', async () => {
      const e = events.find((e) => e.preparationId === button.dataset.preparationMap);
      const reversed = button.dataset.reverse === 'true';
      const w1Team = reversed ? e.awayTeam : e.homeTeam, w2Team = reversed ? e.homeTeam : e.awayTeam;
      if (!confirm(`I independently checked ${e.bookmaker}, event ${e.providerEventId}, ${e.market}: W1 = ${w1Team}; W2 = ${w2Team}. Save ONLY for this exact event/market/teams?`)) return;
      try { await api('/api/preparation/orientation', { method: 'POST', body: JSON.stringify({ preparationId: e.preparationId, w1Team, w2Team, operatorConfirmed: true, expectedIdentity: eventOrientationIdentity(e) }) }); await refreshPreparation(); }
      catch (error) { showToast(error.message, true); }
    }));
    if (!trace) return;
    const readyDisplayedFirst = Boolean(trace.readyPlan?.planId && !state.canaryReadyDisplayedAtByPlan.has(trace.readyPlan.planId));
    if (readyDisplayedFirst) state.canaryReadyDisplayedAtByPlan.set(trace.readyPlan.planId, Date.now());
    const p = trace.shadow.snapshot;
    const freshnessEnd = Math.min(p.sourceTimestamps.bookmaker, p.sourceTimestamps.polymarket) + (state.settings?.maxQuoteAgeMs ?? 15000);
    const valid = !trace.exit && Date.now() < freshnessEnd;
    const link = p.bookmakerLink;
    workspace.innerHTML = `<p><b>${valid ? 'SHADOW_EXECUTABLE' : 'HISTORICAL · STALE / REPRICE REQUIRED'}</b> · ${escapeHtml(p.homeTeam)} — ${escapeHtml(p.awayTeam)} · ${escapeHtml(p.preparedIdentity.market)}</p><div class="workspace-kv"><section><h3>${escapeHtml(p.bookmaker.name)}</h3><p>${escapeHtml(p.bookmaker.outcome)} @ ${numberOrDash(p.bookmaker.odds)}</p><p>Stake ${moneyOrDash(p.bookmakerStakeRub)} · source age at plan ${formatAge(p.ages.bookmaker)}</p>${link?.url ? `<a href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer" class="ghost-button">OPEN ${escapeHtml(link.specificity)}</a>` : '<p>Bookmaker destination unavailable</p>'}</section><section><h3>Polymarket · ${escapeHtml(p.polymarket.outcome)}</h3><p>Ask ${numberOrDash(p.bestAsk)} · VWAP ${numberOrDash(p.vwap)}</p><p>${numberOrDash(p.polymarketShares)} shares · $${numberOrDash(p.polymarketCostUsd)} / ${moneyOrDash(p.polymarketCostRub)}</p><p>Source age at plan ${formatAge(p.ages.polymarket)}</p><button class="primary-button" id="shadow-prepare" ${valid ? '' : 'disabled'}>PREPARE POLYMARKET · PAPER</button></section></div><p>Raw ${pct(p.rawArbRoiPct)} · Preview ${pct(p.previewRoiPct)} · Profit ${signedRub(p.guaranteedProfitRub)} · Opportunity age ${formatDuration(Date.now() - trace.enteredAt)}</p><p>Market lifetime remaining: UNKNOWN. Source freshness budget: ${formatAge(Math.max(0, freshnessEnd - Date.now()))}. ${trace.exit ? `First exit: ${escapeHtml(trace.exit.firstExitReason)}` : 'Current cache is revalidated on prepare.'}</p><p>Orientation: ${escapeHtml(p.bookmaker.orientationEvidence)} · Evidence ${escapeHtml(p.bookmaker.orientationObservationId ?? 'provider identity')} · PAPER only · No orders submitted.</p><table><thead><tr><th>Capital</th><th>BK stake</th><th>PM cost RUB</th><th>VWAP</th><th>Profit</th><th>ROI</th><th>Capacity</th></tr></thead><tbody>${trace.capitalScales.map((c) => `<tr><td>${moneyOrDash(c.capitalRub)}</td><td>${moneyOrDash(c.bookmakerStakeRub)}</td><td>${moneyOrDash(c.polymarketCostRub)}</td><td>${numberOrDash(c.vwap)}</td><td>${moneyOrDash(c.guaranteedProfitRub)}</td><td>${pct(c.previewRoiPct)}</td><td>${escapeHtml(c.capacityBlocker ?? 'UNKNOWN')}</td></tr>`).join('')}</tbody></table><p>Capital scale uses the recorded book; bookmaker limit UNKNOWN.</p>`;
    const shadowId = trace.shadow.shadowId;
    const recordOperator = (action) => api('/api/shadow/operator-event', { method: 'POST', body: JSON.stringify({ shadowId, action }) }).catch(() => {});
    if (readyDisplayedFirst) requestAnimationFrame(() => { void recordOperator('T_READY_DISPLAYED'); });
    if (valid && !renderedShadows.has(shadowId)) {
      renderedShadows.add(shadowId);
      if (renderedShadows.size > 256) renderedShadows.delete(renderedShadows.values().next().value);
      requestAnimationFrame(() => { void recordOperator('T_TERMINAL_RENDERED'); });
    }
    workspace.querySelector('a')?.addEventListener('click', () => { void recordOperator('T_BOOKMAKER_OPEN_ACTION'); });
    const prep = events.find((e) => e.preparationId === p.preparedIdentity.preparationId);
    workspace.insertAdjacentHTML('beforeend', `<p>Exact event pre-opened: ${prep?.bookmakerWindowPrepared ? 'OPERATOR CONFIRMED' : 'NOT CONFIRMED'}. Leg ordering is UNPROVEN; no real action is recommended.</p><label>CANARY SIMULATION · total hypothetical capital cap<select id="canary-cap"><option value="">Configured bank</option><option value="100">100 RUB</option><option value="250">250 RUB</option><option value="500">500 RUB</option></select></label><p>Canary retains all configured profit/edge/safety gates. A small cap can be rejected.</p>`);
    workspace.insertAdjacentHTML('beforeend', assistedCanaryMarkup(canary, trace));
    bindAssistedCanaryActions(shadowId, canary, trace?.readyPlan?.planId);
    if (paperTradePlan) workspace.insertAdjacentHTML('beforeend', `${readyPlanMarkup(paperTradePlan)}<section class="plan-summary"><p>Plan ${escapeHtml(paperTradePlan.shadowId ?? '—')}: ${escapeHtml(paperTradePlan.detail ?? '')}</p><p>BK ${escapeHtml(paperTradePlan.bookmakerOutcome ?? '—')} · ${moneyOrDash(paperTradePlan.bookmakerStakeRub)} · PM ${escapeHtml(paperTradePlan.outcome ?? '—')} ${numberOrDash(paperTradePlan.shares)} shares · max ${numberOrDash(paperTradePlan.maxPrice)} · cost ${moneyOrDash(paperTradePlan.costRub)}</p><p>Profit ${moneyOrDash(paperTradePlan.guaranteedProfitRub)} · ROI ${pct(paperTradePlan.previewRoiPct)} · frozen plan expires ${escapeHtml(paperTradePlan.expiresAt ? new Date(paperTradePlan.expiresAt).toISOString() : 'N/A')}</p></section>`);
    if ($('#shadow-prepare')) $('#shadow-prepare').textContent = 'PREPARE TRADE · PAPER ONLY';
    $('#shadow-prepare')?.addEventListener('click', async () => {
      try {
        const cap = $('#canary-cap').value;
        const response = await fetch('/api/shadow/prepare-trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shadowId, capitalRub: cap ? Number(cap) : null }) });
        paperTradePlan = await response.json();
        showToast(`${paperTradePlan.state} · ${paperTradePlan.detail ?? 'PAPER only, no orders'}`, !response.ok);
        await refreshPreparation();
      }
      catch (error) { showToast(error.message, true); }
    });
  } catch { /* Read-only workspace is optional during reconnect. */ }
}

function assistedCanaryMarkup(canary, trace) {
  if (!canary) return '';
  const current = canary.current;
  const plan = current?.plan;
  const ticket = current?.pmTicket;
  const enabled = canary.armed === true;
  const rehearsal = canary.rehearsalArmed === true;
  const realPm = canary.realPmHedge ?? {};
  const health = state.health?.services ?? {};
  const bookOnline = health.bookmaker?.connected === true && health.bookmaker?.streamNeedsResync !== true;
  const pmOnline = health.polymarket?.connected === true && health.polymarket?.streamNeedsResync !== true;
  const sourceAges = plan ? `${formatAge(plan.bookmakerAgeMs)} / ${formatAge(ticket?.polymarketAgeMs ?? plan.polymarketAgeMs)}` : '—';
  const blockedReason = current?.unresolvedExposure?.reason ?? current?.abort?.reason ?? null;
  return `<section class="assisted-canary ${enabled ? 'armed' : 'disabled'}" data-canary-expiry="${escapeHtml(String(ticket?.expiresAt ?? plan?.readyExpiresAt ?? trace?.readyPlan?.expiresAt ?? ''))}">
    ${rehearsal ? '<div class="canary-banner">PAPER CANARY REHEARSAL · NO REAL MONEY</div>' : enabled ? '<div class="canary-banner">ASSISTED CANARY — 100 RUB MAX</div>' : ''}
    <div class="section-head"><h3>${rehearsal ? 'PAPER CANARY REHEARSAL' : 'ASSISTED CANARY'}</h3><span>${enabled ? escapeHtml(current?.state ?? 'READY FOR PREFLIGHT') : 'HARD DISABLED'}</span></div>
    <div class="workspace-kv"><span>Planned bookmaker leg <b>${moneyOrDash(plan?.bookmakerStakeRub)}</b></span><span>Planned odds <b>${numberOrDash(plan?.bookmakerOdds ?? trace?.readyPlan?.bookmakerOdds)}</b></span><span>Accepted bookmaker leg <b>${moneyOrDash(current?.acceptedBookmaker?.stakeRub)}</b></span><span>Accepted odds <b>${numberOrDash(current?.acceptedBookmaker?.odds)}</b></span><span>PM hedge <b>${escapeHtml(plan?.polymarketOutcome ?? trace?.readyPlan?.outcome ?? '—')}</b></span><span>Recalculated PM shares / cost <b>${numberOrDash(ticket?.requestedShares ?? plan?.polymarketShares)} / ${moneyOrDash(ticket?.costRub ?? plan?.polymarketCostRub)}</b></span><span>Recalculated VWAP / max <b>${numberOrDash(ticket?.vwap ?? plan?.vwap)} / ${numberOrDash(ticket?.maxPrice ?? plan?.maxPrice)}</b></span><span>Combined <b>${moneyOrDash(ticket?.totalCapitalRub ?? plan?.totalCapitalRub)}</b></span><span>Guaranteed profit <b>${signedRub(ticket?.guaranteedProfitRub ?? plan?.guaranteedProfitRub)}</b></span><span>ROI <b>${pct(ticket?.executableRoiPct ?? plan?.executableRoiPct)}</b></span><span>READY remaining <b data-canary-countdown>${formatAge(Math.max(0, Number(plan?.readyExpiresAt ?? trace?.readyPlan?.expiresAt ?? 0) - Date.now()))}</b></span><span>Source ages BK / PM <b>${sourceAges}</b></span><span>Providers <b>${bookOnline ? 'BK ONLINE' : 'BK BLOCKED'} · ${pmOnline ? 'PM ONLINE' : 'PM BLOCKED'}</b></span><span>Orientation evidence <b>${escapeHtml(current?.evidence?.orientationEvidenceId ?? trace?.readyPlan?.orientationEvidenceId ?? '—')}</b></span><span>Mode <b>${canary.paperSimulationOnly ? 'PAPER SIMULATION ONLY' : 'ASSISTED REAL — EXPLICIT CONFIRMATION'}</b></span></div>
    <div class="workspace-kv"><span>Real PM hedge <b>${escapeHtml(realPm.state ?? 'DISARMED')}</b></span><span>Credentials <b>${realPm.credentialsReady ? 'READY' : 'NOT READY'}</b></span><span>Wallet identity <b>${realPm.walletReady ? 'READY' : 'NOT READY'}</b></span><span>USDC balance <b>${realPm.balanceReady ? 'READY' : 'NOT READY'}</b></span><span>Allowance <b>${realPm.allowanceReady ? 'READY' : 'NOT READY'}</b></span><span>Reconciliation <b>${realPm.reconciliationReady ? 'READY' : 'BLOCKED'}</b></span><span>Real blocker <b>${escapeHtml(realPm.blocker ?? '—')}</b></span></div>
    ${current?.unresolvedExposure ? `<div class="canary-exposure"><b>UNRESOLVED ONE-LEG EXPOSURE</b><pre>${escapeHtml(JSON.stringify(current.unresolvedExposure, null, 2))}</pre></div>` : ''}
    ${blockedReason ? `<p class="workspace-reason blocked"><b>BLOCKED</b> · ${escapeHtml(blockedReason)}</p>` : ''}
    <div class="orientation-actions"><label>Displayed bookmaker odds<input type="number" step="0.001" min="1.001" data-canary-displayed-odds value="${escapeHtml(String(trace?.readyPlan?.bookmakerOdds ?? ''))}" /></label><button class="primary-button" data-canary-action="preflight" ${enabled && trace?.planState === 'READY_TO_ACT' && !current ? '' : 'disabled'}>PREFLIGHT</button></div>
    <div class="orientation-actions">${rehearsal ? '<strong>PAPER DRILL — no bookmaker bet is placed</strong>' : ''}<label>${rehearsal ? 'Simulated accepted stake, RUB' : 'Stake accepted, RUB'}<input type="number" step="0.01" min="0.01" max="${escapeHtml(String(canary.limits?.maxBookmakerLegRub ?? 70))}" data-canary-actual-stake value="${escapeHtml(String(plan?.bookmakerStakeRub ?? ''))}" /></label><label>${rehearsal ? 'Simulated accepted odds' : 'Odds accepted'}<input type="number" step="0.001" min="1.001" data-canary-actual-odds value="${escapeHtml(String(plan?.bookmakerOdds ?? ''))}" /></label><button class="primary-button" data-canary-action="accepted" ${current?.state === 'BOOK_PENDING' ? '' : 'disabled'}>${rehearsal ? 'SIMULATE BOOK ACCEPTED EXACT' : 'CONFIRM BOOK ACCEPTED'}</button><button class="action-button" data-canary-action="rejected" ${current?.state === 'BOOK_PENDING' ? '' : 'disabled'}>BOOK REJECTED</button><button class="action-button" data-canary-action="simulate-pm" ${rehearsal && current?.state === 'PM_REVALIDATED' ? '' : 'disabled'}>SIMULATE PM FULL FILL</button><button class="primary-button" data-canary-action="confirm-real-pm" ${realPm.state === 'READY_FOR_CONFIRMATION' && current?.state === 'PM_REVALIDATED' ? '' : 'disabled'}>CONFIRM REAL PM FAK</button><button class="action-button" data-canary-action="abort" ${current && !['CANARY_ABORT','CANARY_PARTIAL','CANARY_FAIL','SETTLEMENT_PENDING'].includes(current.state) ? '' : 'disabled'}>ABORT</button></div>
    <p class="workspace-note">Bookmaker placement remains manual. Real PM submission is separately hard-gated, exact-ticket confirmed, FAK-only, and currently blocked unless every server-side safety and reconciliation capability is ready.</p>
  </section>`;
}

function bindAssistedCanaryActions(shadowId, canary, planId) {
  document.querySelector('[data-canary-action="preflight"]')?.addEventListener('click', async () => {
    const displayedOdds = Number(document.querySelector('[data-canary-displayed-odds]')?.value);
    try { await api('/api/canary/preflight', { method: 'POST', body: JSON.stringify({ shadowId, displayedOdds, readyDisplayedAt: state.canaryReadyDisplayedAtByPlan.get(planId) ?? Date.now() }) }); await refreshPreparation(); }
    catch (error) { showToast(error.message, true); await refreshPreparation(); }
  });
  document.querySelector('[data-canary-action="accepted"]')?.addEventListener('click', async () => {
    const actualStake = Number(document.querySelector('[data-canary-actual-stake]')?.value);
    const actualOdds = Number(document.querySelector('[data-canary-actual-odds]')?.value);
    if (!(actualStake > 0) || !(actualOdds > 1)) return showToast('Explicit accepted stake and odds are required.', true);
    try {
      await api(`/api/canary/${encodeURIComponent(canary.current.canaryId)}/book-accepted`, { method: 'POST', body: JSON.stringify({ actualStake, actualOdds }) });
      await refreshPreparation();
    }
    catch (error) { showToast(error.message, true); await refreshPreparation(); }
  });
  document.querySelector('[data-canary-action="rejected"]')?.addEventListener('click', async () => {
    try { await api(`/api/canary/${encodeURIComponent(canary.current.canaryId)}/book-rejected`, { method: 'POST', body: JSON.stringify({ reason: 'BOOKMAKER_REJECTED' }) }); await refreshPreparation(); }
    catch (error) { showToast(error.message, true); await refreshPreparation(); }
  });
  document.querySelector('[data-canary-action="simulate-pm"]')?.addEventListener('click', async () => {
    try { await api(`/api/canary/${encodeURIComponent(canary.current.canaryId)}/simulate-pm`, { method: 'POST', body: JSON.stringify({ outcome: 'FULL_FILL' }) }); await refreshPreparation(); }
    catch (error) { showToast(error.message, true); await refreshPreparation(); }
  });
  document.querySelector('[data-canary-action="confirm-real-pm"]')?.addEventListener('click', async () => {
    const current = canary.current;
    const ticket = current?.pmTicket;
    if (!current || !ticket) return showToast('No exact PM ticket is available.', true);
    const summary = `Submit one real Polymarket FAK hedge?\n\nBookmaker: ${current.acceptedBookmaker?.stakeRub} RUB @ ${current.acceptedBookmaker?.odds}\nPM: ${ticket.outcome}, ${ticket.requestedShares} shares\nMax price: ${ticket.maxPrice}\nMax spend: ${ticket.maxSpendUsd ?? ticket.costUsd} USDC\nPM cost: ${ticket.costRub} RUB\nFees: ${ticket.feesRub} RUB\nTotal capital: ${ticket.totalCapitalRub} RUB\nGuaranteed profit: ${ticket.guaranteedProfitRub} RUB\nExecutable ROI: ${ticket.executableRoiPct}%\nTicket: ${ticket.ticketId}`;
    if (!window.confirm(summary)) return;
    try {
      await api(`/api/canary/${encodeURIComponent(current.canaryId)}/confirm-real-pm`, { method: 'POST', body: JSON.stringify({ ticketId: ticket.ticketId, confirmationDigest: ticket.confirmationDigest, operatorConfirmed: true }) });
      await refreshPreparation();
    }
    catch (error) { showToast(error.message, true); await refreshPreparation(); }
  });
  document.querySelector('[data-canary-action="abort"]')?.addEventListener('click', async () => {
    try { await api(`/api/canary/${encodeURIComponent(canary.current.canaryId)}/abort`, { method: 'POST', body: '{}' }); await refreshPreparation(); }
    catch (error) { showToast(error.message, true); await refreshPreparation(); }
  });
}
setInterval(() => { if (!document.hidden) void refreshPreparation(); }, 2000);
void refreshPreparation();

function renderFx() {
  const fx = state.settings?.fx ?? state.health?.services?.fx ?? null;
  const rate = Number(fx?.rate);

  const rateNode = $('#fx-rate');
  if (rateNode) {
    rateNode.textContent =
      Number.isFinite(rate) && rate > 0 ? rate.toFixed(2) : '—';
  }

  const sourceNode = $('#fx-source');
  if (sourceNode) {
    sourceNode.textContent = fx?.source ?? 'CBR';
  }

  const statusNode = $('#fx-status');
  if (statusNode) {
    statusNode.dataset.state = fx?.status ?? 'UNAVAILABLE';
  }

  const updatedNode = $('#fx-updated');
  if (updatedNode) {
    updatedNode.textContent = fx?.updatedAt
      ? `updated ${formatClock(fx.updatedAt)}${fx.status === 'STALE' ? ' · cached' : ''}`
      : 'no CBR rate received yet';
  }

  const dashboardRate = $('#dashboard-fx-rate');
  if (dashboardRate) {
    dashboardRate.textContent =
      Number.isFinite(rate) && rate > 0 ? rate.toFixed(2) : '—';
  }

  const dashboardMeta = $('#dashboard-fx-meta');
  if (dashboardMeta) {
    dashboardMeta.textContent =
      `${fx?.source ?? 'CBR'} · ${
        fx?.status === 'STALE'
          ? 'STALE'
          : fx?.updatedAt
            ? `updated ${formatClock(fx.updatedAt)}`
            : 'unavailable'
      }`;
  }
}

function renderSettingsActions() {
  const telegramTest = $('#telegram-test');
  if (telegramTest) telegramTest.disabled = !state.settings?.notificationsConfigured;
  const telegramStatus = $('#telegram-status');
  if (telegramStatus) telegramStatus.textContent = state.settings?.notificationsConfigured ? 'Telegram: CONFIGURED' : 'Telegram: NOT CONFIGURED';
}

function baseOpportunities() {
  return state.opportunities
    .map((item) => withFreshness(item, state.lastDataAt, state.settings?.maxQuoteAgeMs))
    .filter(isPositiveOpportunity)
    .filter((item) => meetsMinimumRawEdge(item, state.settings?.minOpportunityEdge ?? DEFAULT_MIN_OPPORTUNITY_EDGE))
    .filter((item) => matchesBookmakerFilter(item, state.settings?.alertBookmakers))
    .filter((item) => matchesDisciplineFilter(item, state.settings?.alertDisciplines));
}

function filteredOpportunities() {
  const filters = state.filters;
  const rows = baseOpportunities().filter((item) => {
    const discipline = normalizeDiscipline(item.discipline ?? item.sport);
    const phase = normalizePhase(item.phase, item.startsAt);
    const operationalState = cardState(item);
    const roi = displayRoi(item);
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
    edge: (a, b) => displayRoi(b) - displayRoi(a),
    profit: (a, b) => guaranteedProfit(b) - guaranteedProfit(a),
    freshness: (a, b) => (a.quoteAgeMs ?? Infinity) - (b.quoteAgeMs ?? Infinity),
    time: (a, b) => (b.lifetimeMs ?? 0) - (a.lifetimeMs ?? 0)
  };
  return rows.sort(sorters[filters.sort] ?? sorters.edge);
}

function renderStats() {
  const positive = baseOpportunities().filter((item) => item.lifecycleStatus !== 'DISAPPEARED');
  const confirmed = positive.filter((item) => cardState(item) === 'CONFIRMED');
  const blocked = positive.filter((item) => cardState(item) !== 'CONFIRMED');

  const setText = (selector, value) => {
    const node = $(selector);
    if (node) node.textContent = value;
  };

  setText('#bank-value', rub.format(state.settings?.bankRub ?? 0));
  setText('#top-bank-value', rub.format(state.settings?.bankRub ?? 0));
  setText('#opportunity-count', blocked.length);
  setText('#executable-count', confirmed.length);
  setText('#top-live-count', positive.length);
  setText('#top-confirmed-count', confirmed.length);
  setText('#paper-pnl', signedRub(state.stats?.paperPnlRub ?? 0));
  setText('#mode-label', state.settings?.paperMode === false ? 'READ ONLY' : 'PAPER MODE');
}

function syncRawEdgeSetting(value) {
  const edge = Number(value);
  if (!Number.isFinite(edge) || edge < 0) return;
  state.filters.minRoi = edge * 100;
  storeFilters();
  const input = $('#filter-min-roi');
  if (input && document.activeElement !== input) input.value = state.filters.minRoi;
}

function rawEdgeLabel() {
  const edge = Number(state.settings?.minOpportunityEdge ?? DEFAULT_MIN_OPPORTUNITY_EDGE) * 100;
  return Number.isFinite(edge) ? `${edge.toFixed(1).replace(/\.0$/, '')}%` : 'configured raw-edge';
}

function renderCards() {
  const rows = filteredOpportunities();
  const confirmedRows = rows.filter((item) => cardState(item) === 'CONFIRMED');
  const blockedRows = rows.filter((item) => cardState(item) !== 'CONFIRMED');
  renderedStatuses = baseOpportunities().map((item) => `${item.id}:${item.status}:${Math.round(item.quoteAgeMs ?? 0)}`).join('|');
  $('#visible-count').textContent = confirmedRows.length;
  $('#blocked-visible-count').textContent = blockedRows.length;
  $('#opportunities').innerHTML = confirmedRows.length ? confirmedRows.map(cardTemplate).join('') : emptyStateTemplate();
  $('#blocked-opportunities').innerHTML = blockedRows.length ? blockedRows.map(cardTemplate).join('') : '<div class="empty-cards"><h3>No blocked candidates right now</h3><p>Fresh positive candidates that fail mapping, orientation, liquidity or another safety check will appear here.</p></div>';
  renderWorkspace(rows);
  document.querySelectorAll('[data-action="inspect"]').forEach((button) => button.addEventListener('click', () => prepare(button.dataset.id)));
  document.querySelectorAll('[data-action="bookmaker"]').forEach((button) => button.addEventListener('click', () => openBookmaker(button.dataset.id)));
  document.querySelectorAll('[data-action="polymarket"]').forEach((button) => button.addEventListener('click', () => openPolymarket(button.dataset.id)));
  document.querySelectorAll('[data-action="copy"]').forEach((button) => button.addEventListener('click', () => copyOpportunity(button.dataset.id)));
  document.querySelectorAll('[data-action="bet-details"]').forEach((button) => button.addEventListener('click', () => copyBetDetails(button.dataset.id)));
}

function renderWorkspace(rows) {
  const feed = $('#workspace-feed-list');
  const history = $('#workspace-history-list');
  const detail = $('#selected-opportunity');
  const count = $('#workspace-feed-count');
  if (!feed || !detail) return;

  delete detail.dataset.watchStatus;
  const expired = Array.isArray(state.opportunityHistory) ? state.opportunityHistory : [];
  if (history) history.innerHTML = expired.length ? expired.map((item) => `<div class="workspace-feed-item expired"><span class="workspace-feed-top"><b>${escapeHtml(item.homeTeam ?? '—')} <i>vs</i> ${escapeHtml(item.awayTeam ?? '—')}</b><em class="state-badge stale">EXPIRED</em></span><span class="workspace-feed-bottom"><span>${escapeHtml(item.bookmaker?.name ?? 'Bookmaker')} · peak ${pct(item.peakRawEdgePct ?? item.rawArbRoiPct)}</span><small>lived ${formatAge(item.lifetimeMs)} · last seen ${formatClock(item.lastSeen)}</small></span></div>`).join('') : '<div class="empty-inline">No recently expired opportunities.</div>';
  count.textContent = rows.length;
  if (Array.isArray(state.preparationEvents)) {
    // ARBPULSE_MATCHED_MARKET_WATCH_V2
    const workspacePhase = state.workspacePhase ?? 'all';

    const allMatchedRows = Array.isArray(state.preparationEvents)
      ? [...state.preparationEvents]
      : [];

    const liveCount = allMatchedRows.filter(
      (item) => normalizePhase(item.phase, item.startsAt) === 'live'
    ).length;

    const prematchCount = allMatchedRows.filter(
      (item) => normalizePhase(item.phase, item.startsAt) === 'prematch'
    ).length;

    const matchedRows = allMatchedRows.filter((item) => {
      const phase = normalizePhase(item.phase, item.startsAt);

      return workspacePhase === 'all' || phase === workspacePhase;
    });

    let phaseTabs = document.querySelector('#workspace-phase-tabs');

    if (!phaseTabs && feed.parentElement) {
      phaseTabs = document.createElement('div');
      phaseTabs.id = 'workspace-phase-tabs';
      phaseTabs.className = 'workspace-phase-tabs';

      feed.parentElement.insertBefore(phaseTabs, feed);
    }

    if (phaseTabs) {
      phaseTabs.innerHTML = `
        <button
          type="button"
          class="workspace-phase-tab ${workspacePhase === 'all' ? 'active' : ''}"
          data-workspace-phase="all"
        >
          ALL <span>${allMatchedRows.length}</span>
        </button>

        <button
          type="button"
          class="workspace-phase-tab ${workspacePhase === 'live' ? 'active' : ''}"
          data-workspace-phase="live"
        >
          LIVE <span>${liveCount}</span>
        </button>

        <button
          type="button"
          class="workspace-phase-tab ${workspacePhase === 'prematch' ? 'active' : ''}"
          data-workspace-phase="prematch"
        >
          PREMATCH <span>${prematchCount}</span>
        </button>
      `;

      phaseTabs
        .querySelectorAll('[data-workspace-phase]')
        .forEach((button) => {
          button.addEventListener('click', () => {
            state.workspacePhase = button.dataset.workspacePhase;
            state.selectedWorkspaceKey = null;
            renderWorkspace(rows);
          });
        });
    }

    if (matchedRows.length) {
      const watchKey = (item, index) =>
        `prep:${item.preparationId ?? item.providerEventId ?? index}`;

      const watchOdds = (value) => {
        const number = Number(value);
        return Number.isFinite(number) ? number.toFixed(2) : '—';
      };

      const watchNumber = finiteWatchNumber;
      const edgeGatePct = finiteWatchNumber(
        Number(state.settings?.minOpportunityEdge ?? DEFAULT_MIN_OPPORTUNITY_EDGE) * 100
      );
      const watchRawEdge = marketWatchRawEdge;

      const watchStatus = (item) => {
        const rawEdge = watchRawEdge(item);

        if (item.bookmakerFresh === false || item.polymarketFresh === false) {
          return 'STALE';
        }

        if (item.orientationVerified !== true) {
          return 'UNPREPARED';
        }

        if (rawEdge !== null && edgeGatePct !== null && rawEdge >= edgeGatePct) {
          return 'ARB GATE';
        }

        if (rawEdge !== null && edgeGatePct !== null && rawEdge >= edgeGatePct - 1) {
          return 'NEAR ARB';
        }

        return 'WATCHING';
      };

      const statusRank = {
        'ARB GATE': 0,
        'NEAR ARB': 1,
        'WATCHING': 2,
        'UNPREPARED': 3,
        'STALE': 4
      };

      matchedRows.sort((a, b) => {
        const aStatus = watchStatus(a);
        const bStatus = watchStatus(b);

        const statusDifference =
          (statusRank[aStatus] ?? 9) -
          (statusRank[bStatus] ?? 9);

        if (statusDifference !== 0) {
          return statusDifference;
        }

        const aPhase = normalizePhase(a.phase, a.startsAt);
        const bPhase = normalizePhase(b.phase, b.startsAt);

        if (aPhase !== bPhase) {
          if (aPhase === 'live') return -1;
          if (bPhase === 'live') return 1;
        }

        const aEdge = watchRawEdge(a);
        const bEdge = watchRawEdge(b);

        return (
          (bEdge ?? -999) -
          (aEdge ?? -999)
        );
      });

      if (!matchedRows.some(
        (item, index) => watchKey(item, index) === state.selectedWorkspaceKey
      )) {
        state.selectedWorkspaceKey = watchKey(matchedRows[0], 0);
      }

      state.selectedOpportunityId = null;

      if (count) {
        count.textContent = String(matchedRows.length);
      }

      feed.innerHTML = matchedRows.map((item, index) => {
        const key = watchKey(item, index);
        const selected = key === state.selectedWorkspaceKey;
        const phase = normalizePhase(item.phase, item.startsAt);

        const w1 = (item.providerOutcomes ?? [])
          .find((row) => row.sourceKey === 'w1');

        const w2 = (item.providerOutcomes ?? [])
          .find((row) => row.sourceKey === 'w2');

        const rawEdge = watchRawEdge(item);

        const proximityText = rawEdge !== null
          ? `${rawEdge.toFixed(2)}%`
          : '\u2014';

        return `
          <button
            type="button"
            class="workspace-feed-item ${selected ? 'selected' : ''}"
            data-watch-status="${watchStatus(item).toLowerCase().replace(/\s+/g, '-')}"
            data-watch-key="${escapeHtml(key)}"
          >
            <span class="workspace-feed-top">
              <b>
                ${escapeHtml(item.homeTeam ?? '—')}
                <i>vs</i>
                ${escapeHtml(item.awayTeam ?? '—')}
              </b>

              <em class="phase-badge ${phase}">
                ${phase.toUpperCase()}
              </em>
            </span>

            <span class="feed-bookmaker">
              ${escapeHtml(item.bookmaker ?? 'Bookmaker')}
              · ${escapeHtml(
                disciplineLabel(
                  normalizeDiscipline(item.discipline ?? item.sport)
                )
              )}
              · POLYMARKET
            </span>

            <span class="feed-market">
              MATCH WINNER
              · W1 ${watchOdds(w1?.odds)}
              · W2 ${watchOdds(w2?.odds)}
            </span>

            <span class="workspace-feed-bottom">
              <span>RAW EDGE</span>
              <strong>${proximityText}</strong>
              <b class="feed-profit">${watchStatus(item)}</b>
            </span>

            <span class="feed-state-line">
              <small>
                BOOK ${item.bookmakerFresh ? 'FRESH' : 'STALE'}
                · PM ${item.polymarketFresh ? 'FRESH' : 'STALE'}
              </small>

              <em>
                ${item.orientationVerified
                  ? 'ORIENTATION OK'
                  : 'ORIENTATION REQUIRED'}
              </em>
            </span>
          </button>
        `;
      }).join('');

      const selectedIndex = matchedRows.findIndex(
        (item, index) =>
          watchKey(item, index) === state.selectedWorkspaceKey
      );

      const selectedMarket =
        matchedRows[selectedIndex >= 0 ? selectedIndex : 0];

      const selectedW1 = (selectedMarket.providerOutcomes ?? [])
        .find((row) => row.sourceKey === 'w1');

      const selectedW2 = (selectedMarket.providerOutcomes ?? [])
        .find((row) => row.sourceKey === 'w2');

      const selectedW1Team = selectedMarket.orientationVerified === true
        ? (selectedMarket.orientations ?? []).find((row) => row.sourceKey === 'w1')?.team
        : null;

      const selectedW2Team = selectedMarket.orientationVerified === true
        ? (selectedMarket.orientations ?? []).find((row) => row.sourceKey === 'w2')?.team
        : null;

      const selectedPhase = normalizePhase(
        selectedMarket.phase,
        selectedMarket.startsAt
      );

      const selectedRawEdge =
        watchRawEdge(selectedMarket);

      const opportunityPreview = buildMarketWatchPreview(selectedMarket, rows, {
        maxQuoteAgeMs: Number(state.settings?.maxQuoteAgeMs ?? 15_000)
      });

      const selectedBookAges = [
        Number(selectedW1?.sourceAgeMs),
        Number(selectedW2?.sourceAgeMs)
      ].filter(Number.isFinite);

      const selectedBookAge =
        selectedBookAges.length
          ? Math.max(...selectedBookAges)
          : NaN;

      const selectedPmAges = (
        Array.isArray(selectedMarket.outcomes)
          ? selectedMarket.outcomes
          : []
      )
        .map((outcome) => Number(outcome.sourceAgeMs))
        .filter(Number.isFinite);

      const selectedPmAge =
        selectedPmAges.length
          ? Math.max(...selectedPmAges)
          : NaN;

      const selectedBlockers = [];

      if (selectedRawEdge === null) {
        selectedBlockers.push('RAW EDGE UNAVAILABLE');
      } else if (
        edgeGatePct !== null &&
        selectedRawEdge < edgeGatePct
      ) {
        selectedBlockers.push(
          `RAW EDGE BELOW MINIMUM BY ${(
            edgeGatePct - selectedRawEdge
          ).toFixed(2)}%`
        );
      }

      if (selectedMarket.bookmakerFresh !== true) {
        selectedBlockers.push('BOOKMAKER QUOTE STALE');
      }

      if (selectedMarket.polymarketFresh !== true) {
        selectedBlockers.push('POLYMARKET DATA STALE');
      }

      if (selectedMarket.orientationVerified !== true) {
        selectedBlockers.push('ORIENTATION NOT VERIFIED');
      }

      if (selectedMarket.bookmakerWindowPrepared !== true) {
        selectedBlockers.push('BOOKMAKER WINDOW NOT PREPARED');
      }

      for (const blocker of opportunityPreview.blockers) {
        if (!selectedBlockers.includes(blocker)) selectedBlockers.push(blocker);
      }

      const selectedStatus = watchStatus(selectedMarket);

      const selectedActionable = opportunityPreview.actionable === true &&
        selectedMarket.bookmakerWindowPrepared === true;
      const economics = selectedActionable ? opportunityPreview.economics : null;
      const linkedOpportunity = opportunityPreview.opportunity;

      detail.dataset.watchStatus =
        selectedStatus.toLowerCase().replace(/\s+/g, '-');

      detail.innerHTML = `
        <div class="selected-head">
          <div>
            <p class="eyebrow">MATCHED MARKET · WATCHING</p>

            <h2>
              ${escapeHtml(selectedMarket.homeTeam ?? '—')}
              <span>vs</span>
              ${escapeHtml(selectedMarket.awayTeam ?? '—')}
            </h2>

            <p>
              ${escapeHtml(selectedMarket.bookmaker ?? 'Bookmaker')}
              · ${escapeHtml(
                disciplineLabel(
                  normalizeDiscipline(
                    selectedMarket.discipline ??
                    selectedMarket.sport
                  )
                )
              )}
              · MATCH WINNER
            </p>
          </div>

          <div class="selected-state">
            <span class="phase-badge ${selectedPhase}">
              ${selectedPhase.toUpperCase()}
            </span>
          </div>
        </div>

        <div class="workspace-metrics">
          <div class="primary-metric">
            <small>RAW EDGE</small>
            <strong>
              ${
                selectedRawEdge !== null
                  ? `${selectedRawEdge.toFixed(2)}%`
                  : '—'
              }
            </strong>
          </div>

          <div>
            <small>BOOK DATA</small>
            <strong>
              ${selectedMarket.bookmakerFresh ? 'FRESH' : 'STALE'}
            </strong>
          </div>

          <div>
            <small>PM DATA</small>
            <strong>
              ${selectedMarket.polymarketFresh ? 'FRESH' : 'STALE'}
            </strong>
          </div>
        </div>

        <div class="watch-cockpit-strip">
          <div>
            <small>ARB EDGE GATE</small>
            <strong>
              ${
                edgeGatePct !== null
                  ? `${edgeGatePct.toFixed(2)}%`
                  : '—'
              }
            </strong>
          </div>

          <div>
            <small>BOOK AGE</small>
            <strong>${formatAge(selectedBookAge)}</strong>
          </div>

          <div>
            <small>PM AGE</small>
            <strong>${formatAge(selectedPmAge)}</strong>
          </div>

          <div>
            <small>READINESS</small>
            <strong class="${selectedActionable ? 'ready' : 'blocked'}">
              ${selectedActionable ? 'READY' : 'BLOCKED'}
            </strong>
          </div>
        </div>

        <section class="workspace-card watch-blockers-card">
          <div class="section-head">
            <h3>BLOCKERS</h3>
            <span>
              ${selectedBlockers.length}
            </span>
          </div>

          <div class="watch-blockers">
            ${
              selectedBlockers.length
                ? selectedBlockers
                    .map(
                      (blocker) =>
                        `<span><i></i>${escapeHtml(blocker)}</span>`
                    )
                    .join('')
                : '<span class="clear"><i></i>NO WATCH BLOCKERS</span>'
            }
          </div>
        </section>

        ${marathonOrientationTemplate(null, selectedMarket)}

        ${bookmakerWindowTemplate(selectedMarket)}

        <section class="workspace-card watch-execution-preview">
          <div class="section-head">
            <h3>EXECUTION PREVIEW</h3>
            <span>SERVER VERIFIED ONLY</span>
          </div>

          <div class="watch-preview-state">
            <strong>
              ${!linkedOpportunity
                ? 'WAITING FOR VERIFIED OPPORTUNITY'
                : selectedActionable
                  ? 'SERVER VERIFIED OPPORTUNITY'
                  : 'BLOCKED SERVER OPPORTUNITY'}
            </strong>

            <p>
              ${selectedActionable
                ? 'Values below come directly from the current server opportunity. No frontend economics are calculated.'
                : linkedOpportunity
                  ? `Not actionable: ${escapeHtml(opportunityPreview.blockers.join(' · ') || 'server safety checks have not passed')}.`
                  : 'ArbPulse will show economics only after the server creates an exact current opportunity for this event, bookmaker and market.'}
            </p>
          </div>

          <div class="watch-preview-grid">
            <span>
              WORKING CAPITAL
              <b>${economics ? moneyOrDash(economics.workingCapitalRub) : '—'}</b>
            </span>

            <span>
              BOOKMAKER STAKE
              <b>${economics ? moneyOrDash(economics.bookmakerStakeRub) : '—'}</b>
            </span>

            <span>
              POLYMARKET COST
              <b>${economics ? `${moneyOrDash(economics.polymarketCostRub)}${economics.polymarketCostUsd !== null ? ` / ${decimal.format(economics.polymarketCostUsd)} USD` : ''}` : '—'}</b>
            </span>

            <span>
              GUARANTEED PROFIT
              <b>${economics ? signedRub(economics.guaranteedProfitRub) : '—'}</b>
            </span>

            <span>
              ROI
              <b>${economics ? pct(economics.previewRoiPct) : '—'}</b>
            </span>

            <span>
              BOOKMAKER ODDS
              <b>${economics ? numberOrDash(economics.bookmakerOdds) : '—'}</b>
            </span>

            <span>
              PM VWAP / SHARES
              <b>${economics ? `${numberOrDash(economics.vwap)} / ${numberOrDash(economics.polymarketShares)}` : '—'}</b>
            </span>

            <span>
              PM BEST ASK
              <b>${economics ? numberOrDash(economics.bestAsk) : '—'}</b>
            </span>

            <span>
              SERVER QUOTE AGE
              <b>${economics ? formatAge(economics.quoteAgeMs) : '—'}</b>
            </span>

            <span>
              SERVER EXPIRY
              <b>${economics?.expiresAt ? formatClock(economics.expiresAt) : '—'}</b>
            </span>

            <span>
              OPPORTUNITY STATE
              <b>${linkedOpportunity ? escapeHtml(linkedOpportunity.status ?? 'BLOCKED') : '—'}</b>
            </span>
          </div>
        </section>

        <div class="workspace-panels">
          <section class="workspace-card">
            <div class="section-head">
              <h3>BOOKMAKER</h3>
              <span>${escapeHtml(
                selectedMarket.bookmaker ?? 'BOOKMAKER'
              )}</span>
            </div>

            <div class="workspace-kv">
              <span>
                W1 · ${escapeHtml(selectedW1Team ?? 'PROVIDER OUTCOME')}
                <b>${watchOdds(selectedW1?.odds)}</b>
              </span>

              <span>
                W2 · ${escapeHtml(selectedW2Team ?? 'PROVIDER OUTCOME')}
                <b>${watchOdds(selectedW2?.odds)}</b>
              </span>

              <span>
                Status
                <b>${watchStatus(selectedMarket)}</b>
              </span>
            </div>
          </section>

          <section class="workspace-card">
            <div class="section-head">
              <h3>POLYMARKET</h3>
              <span>
                ${selectedMarket.polymarketFresh ? 'REALTIME' : 'STALE'}
              </span>
            </div>

            <div class="workspace-kv">
              <span>
                Outcomes
                <b>${Array.isArray(selectedMarket.outcomes)
                  ? selectedMarket.outcomes.length
                  : 0}</b>
              </span>

              <span>
                Orientation
                <b>${selectedMarket.orientationVerified
                  ? 'VERIFIED'
                  : 'REQUIRED'}</b>
              </span>
            </div>
          </section>
        </div>

        <div class="workspace-reason ${selectedActionable ? '' : 'blocked'}">
          <b>
            ${selectedActionable ? 'PAPER WATCH' : 'NOT ACTIONABLE'}
          </b>
          &middot; ${selectedStatus}
          &middot; PAPER ONLY
          &middot; NO ORDER CAN BE SUBMITTED
        </div>
      `;

      feed.querySelectorAll('[data-watch-key]').forEach((button) => {
        button.addEventListener('click', () => {
          state.selectedWorkspaceKey = button.dataset.watchKey;
          renderWorkspace(rows);
        });
      });

      bindWorkspaceDetailActions();
      populateWorkspaceControls();
      return;
    }
    const counts = state.funnel?.current?.counts ?? {};
    const apiSport = state.health?.services?.bookmaker ?? {};
    const polymarket = state.health?.services?.polymarket ?? {};

    const matched =
      counts.commonEvents ??
      counts.matchedEvents ??
      state.events?.commonEventCount;

    const emptyTitle =
      workspacePhase === 'live'
        ? 'No live markets right now'
        : workspacePhase === 'prematch'
          ? 'No prematch markets right now'
          : 'Scanning markets';

    const emptyDescription =
      workspacePhase === 'live'
        ? `${prematchCount} prematch market${prematchCount === 1 ? '' : 's'} are currently being tracked.`
        : workspacePhase === 'prematch'
          ? `${liveCount} live market${liveCount === 1 ? '' : 's'} are currently being tracked.`
          : 'Waiting for matched bookmaker and Polymarket markets.';

    const emptySelectionTitle =
      workspacePhase === 'live'
        ? 'No live market selected'
        : workspacePhase === 'prematch'
          ? 'No prematch market selected'
          : 'No market selected';

    const emptySelectionText =
      workspacePhase === 'live'
        ? 'There are currently no matched LIVE markets. Switch to ALL or PREMATCH to view tracked markets.'
        : workspacePhase === 'prematch'
          ? 'There are currently no matched PREMATCH markets. Switch to ALL or LIVE to view tracked markets.'
          : 'A matched market will appear here with bookmaker and Polymarket details.';

    if (count) {
      count.textContent = String(matchedRows.length);
    }

    feed.innerHTML = `
      <div class="feed-empty">
        <b>${emptyTitle}</b>
        <span>${emptyDescription}</span>
        <small>
          Matched events ${Number.isFinite(Number(matched)) ? matched : '&mdash;'}
          &middot;
          API-Sport ${serviceConnected(apiSport, 'api-sport') ? 'ONLINE' : 'OFFLINE'}
          &middot;
          Polymarket ${polymarket.connected ? 'ONLINE' : 'OFFLINE'}
        </small>
      </div>
    `;

    detail.innerHTML = `
      <div class="detail-empty">
        <span class="eyebrow">MARKET WATCH</span>
        <h2>${emptySelectionTitle}</h2>
        <p>${emptySelectionText}</p>
        <b>Scanner continues monitoring markets automatically.</b>
      </div>
    `;

    state.selectedWorkspaceKey = null;

    populateWorkspaceControls();
    return;
  }
  if (!rows.some((item) => item.id === state.selectedOpportunityId)) state.selectedOpportunityId = rows[0].id;
  feed.innerHTML = rows.map((item) => {
    const selected = item.id === state.selectedOpportunityId;
    const phase = normalizePhase(item.phase, item.startsAt);
    return `<button type="button" class="workspace-feed-item ${selected ? 'selected' : ''}" aria-pressed="${selected}" data-workspace-select="${escapeHtml(item.id)}"><span class="workspace-feed-top"><b>${escapeHtml(item.homeTeam ?? '—')} <i>vs</i> ${escapeHtml(item.awayTeam ?? '—')}</b><em class="phase-badge ${phase}">${phase.toUpperCase()}</em></span><span class="feed-bookmaker">${escapeHtml(item.bookmaker?.name ?? 'Bookmaker')} <i>·</i> ${escapeHtml(disciplineLabel(normalizeDiscipline(item.discipline ?? item.sport)))}</span><span class="feed-market">${escapeHtml(item.marketType ?? 'Match Winner')} · ${escapeHtml(bookmakerOutcomeLabel(item))}</span><span class="workspace-feed-bottom"><span>Raw edge</span><strong>${pct(item.rawArbRoiPct)}</strong><b class="feed-profit">${signedRub(guaranteedProfit(item))}</b></span><span class="feed-state-line"><small>${formatAge(item.quoteAgeMs)} quote age</small><em class="state-badge ${workspaceState(item).toLowerCase()}">${workspaceState(item)}</em></span></button>`;
  }).join('');
  detail.innerHTML = workspaceDetailTemplate(rows.find((item) => item.id === state.selectedOpportunityId));
  feed.querySelectorAll('[data-workspace-select]').forEach((button) => button.addEventListener('click', () => { state.selectedOpportunityId = button.dataset.workspaceSelect; renderWorkspace(rows); }));
  bindWorkspaceDetailActions();
  populateWorkspaceControls();
}

function workspaceDetailTemplate(item) {
  if (!item) return '<div class="empty-inline">Select an opportunity to inspect its two-leg economics.</div>';
  const phase = normalizePhase(item.phase, item.startsAt);
  const currentState = workspaceState(item);
  const raw = finiteWatchNumber(item.rawArbRoiPct);
  const preview = finiteWatchNumber(item.previewRoiPct ?? item.executableGuaranteedRoiPct);
  const bestAsk = Number(item.polymarketPrice ?? item.bestAsk);
  const liquidity = Number(item.availableLiquidityUsdc);
  const pmCostUsd = Number(item.polymarketCostUsd ?? item.polymarketCostUsdc);
  const canPrepare = canPreparePolymarket(item);
  const link = bookmakerLink(item);
  const polymarketUrl = item.polymarket?.url;
  return `<div class="selected-head"><div><p class="eyebrow">SELECTED OPPORTUNITY</p><h2>${escapeHtml(item.homeTeam ?? '—')} <span>vs</span> ${escapeHtml(item.awayTeam ?? '—')}</h2><p>${escapeHtml(disciplineLabel(normalizeDiscipline(item.discipline ?? item.sport)))} · ${escapeHtml(item.marketType ?? 'Match Winner')} · ${escapeHtml(bookmakerOutcomeLabel(item))} · ${escapeHtml(item.bookmaker?.name ?? 'Bookmaker')}</p></div><div class="selected-state"><span class="phase-badge ${phase}">${phase.toUpperCase()}</span><b class="workspace-state ${currentState.toLowerCase()}">${currentState}</b></div></div>
    <div class="workspace-metrics"><div class="primary-metric"><small>RAW EDGE</small><strong>${pct(raw)}</strong></div><div><small>PREVIEW EDGE</small><strong>${Number.isFinite(preview) ? pct(preview) : 'N/A'}</strong></div><div><small>QUOTE AGE</small><strong>${formatAge(item.quoteAgeMs)}</strong></div><div><small>BOOK ODDS</small><strong>${numberOrDash(item.bookmaker?.odds)}</strong></div><div><small>PM PRICE</small><strong>${numberOrDash(bestAsk)}</strong></div><div><small>PM LIQUIDITY</small><strong>${Number.isFinite(liquidity) ? `${decimal.format(liquidity)} USDC` : 'N/A'}</strong></div></div>
    <div class="workspace-panels"><section class="workspace-card execution-leg bookmaker-leg"><div class="section-head"><h3>BOOKMAKER LEG</h3><span>${escapeHtml(item.bookmaker?.name ?? 'BOOKMAKER')}</span></div><div class="leg-hero"><strong>${escapeHtml(bookmakerOutcomeLabel(item))}</strong><b>${numberOrDash(item.bookmaker?.odds)}</b></div><p>Stake <strong>${moneyOrDash(Number(item.bookmakerStakeRub))}</strong> · quote age ${formatAge(item.quoteAgeMs)}</p></section>
    <section class="workspace-card execution-leg pm-leg"><div class="section-head"><h3>POLYMARKET LEG</h3><span>${polymarketUrl ? 'MARKET LINK' : 'LOCAL BOOK'}</span></div><div class="leg-hero"><strong>${escapeHtml(item.polymarket?.outcome ?? item.polymarketOutcome ?? 'Hedge outcome')}</strong><b>${numberOrDash(bestAsk)}</b></div><p>VWAP ${numberOrDash(item.vwap)} · ${numberOrDash(item.polymarketShares)} shares · ${formatAge(item.polymarketAgeMs ?? item.pmAgeMs)} age</p></section>
    <section class="workspace-card economics-card"><div class="section-head"><h3>SIZING &amp; ECONOMICS</h3><span>PAPER PREVIEW</span></div>${workspaceSizingTemplate(item)}</section><section class="workspace-card"><div class="section-head"><h3>ORDERBOOK DEPTH</h3><span>${Number.isFinite(liquidity) ? `${decimal.format(liquidity)} USDC` : 'NOT AVAILABLE'}</span></div><div class="workspace-kv"><span>Best ask <b>${numberOrDash(item.bestAsk)}</b></span><span>VWAP <b>${numberOrDash(item.vwap)}</b></span><span>Required shares <b>${numberOrDash(item.polymarketShares)}</b></span><span>Required cost <b>${Number.isFinite(pmCostUsd) ? `${decimal.format(pmCostUsd)} USD` : 'N/A'}</b></span></div></section></div>
    ${marathonOrientationTemplate(item)}<section class="workspace-actions"><button class="primary-button" data-workspace-action="verify" data-id="${escapeHtml(item.id)}">VERIFY</button><button class="action-button" data-workspace-action="bookmaker" data-id="${escapeHtml(item.id)}" ${link.url ? '' : 'disabled'}>${bookmakerLinkLabel(link)}</button><button class="action-button" data-workspace-action="bet-details" data-id="${escapeHtml(item.id)}">COPY BET DETAILS</button><button class="action-button" data-workspace-action="prepare" data-id="${escapeHtml(item.id)}" ${canPrepare ? '' : 'disabled'}>PREPARE POLYMARKET</button></section><div class="workspace-reason ${currentState === 'BLOCKED' ? 'blocked' : ''}">${currentState === 'BLOCKED' ? `<b>BLOCKED</b> · ${escapeHtml(item.reason ?? 'Safety checks have not passed.')}` : currentState === 'MATH_CHECKED' ? 'Math/freshness check only. Execution has not been verified.' : 'PAPER preview only. No orders are submitted.'}</div><details class="technical-details"><summary>TECHNICAL DETAILS</summary>${workspaceTechnicalTemplate(item)}</details>`;
}

function workspaceTechnicalTemplate(item) {
  const fields = [
    ['Candidate', item.candidateId ?? item.id], ['Provider event', item.providerEventId], ['Event ID', item.eventId],
    ['Market', item.marketId ?? item.marketType], ['Source key', item.sourceKey ?? item.providerOutcomeKey],
    ['Book quote version', item.bookmakerQuoteEventId ?? item.bookmakerQuoteVersionId],
    ['PM event / market', [item.polymarket?.eventId ?? item.polymarketEventId, item.polymarket?.marketId ?? item.polymarketMarketId].filter(Boolean).join(' / ')],
    ['PM token', item.polymarket?.tokenId ?? item.tokenId], ['Orientation evidence', item.bookmaker?.orientationObservationId ?? item.bookmaker?.orientationEvidence],
    ['Source timestamp', item.sourceTimestamps?.bookmaker], ['PM book version', item.polymarketBookEventId ?? item.pmBookVersionId],
    ['Raw ROI', item.rawArbRoiPct], ['Plan ID', item.planId]
  ].filter(([, value]) => value !== undefined && value !== null && value !== '');
  return `<dl>${fields.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(String(value))}</dd></div>`).join('') || '<p>Technical identifiers are not present in this snapshot.</p>'}</dl>`;
}

function marathonOrientationTemplate(item, preparationOverride = null) {
  // ARBPULSE_WATCH_ORIENTATION_DIRECT_V12
  const preparation = preparationOverride ??
    (item
      ? state.preparationEvents.find((candidate) =>
          preparationMatchesOpportunity(candidate, item))
      : null);

  if (!preparation) return '';

  const bookmakerSlug = String(
    preparation.bookmakerSlug ??
    preparation.bookmaker ??
    item?.bookmaker?.slug ??
    item?.bookmaker?.name ??
    ''
  ).toLowerCase();

  if (!['marathon', 'melbet', 'pari'].includes(bookmakerSlug)) return '';

  const row = state.marathonOrientation.find((candidate) => {
    const candidateBookmaker = String(
      candidate.bookmakerSlug ?? candidate.bookmaker ?? ''
    ).toLowerCase();

    const sameBookmaker = candidateBookmaker === bookmakerSlug;
    const sameEvent =
      String(candidate.providerEventId ?? '') ===
      String(preparation.providerEventId ?? '');

    const candidateMarket = String(
      candidate.marketId ?? candidate.bookmakerMarketId ?? ''
    );

    const preparationMarket = String(
      preparation.marketId ?? preparation.bookmakerMarketId ?? ''
    );

    const sameMarket =
      candidateMarket !== '' &&
      preparationMarket !== '' &&
      candidateMarket === preparationMarket;

    return sameBookmaker && sameEvent && sameMarket;
  });

  const verified =
    preparation.orientationVerified === true ||
    item?.bookmaker?.orientationVerified === true;

  const orientations = preparation.orientations ?? [];

  if (verified) {
    const w1Team =
      row?.w1Team ??
      orientations.find((entry) => entry.sourceKey === 'w1')?.team ??
      '—';

    const w2Team =
      row?.w2Team ??
      orientations.find((entry) => entry.sourceKey === 'w2')?.team ??
      '—';

    const evidence =
      item?.bookmaker?.orientationObservationId ??
      item?.bookmaker?.orientationEvidence ??
      preparation.orientationObservationId ??
      preparation.orientationEvidence ??
      '—';

    return `<section class="workspace-card marathon-orientation-card">
      <div class="section-head">
        <h3>ORIENTATION VERIFIED</h3>
        <span>EVENT-SPECIFIC</span>
      </div>

      <p class="workspace-note">
        ${escapeHtml(preparation.bookmaker ?? item?.bookmaker?.name ?? bookmakerSlug)}
        &middot; event ${escapeHtml(preparation.providerEventId ?? '—')}
        &middot; ${escapeHtml(preparation.marketId ?? item?.bookmakerMarketId ?? 'MATCH_WINNER')}
      </p>

      <div class="workspace-kv">
        <span>W1 <b>${escapeHtml(w1Team)}</b></span>
        <span>W2 <b>${escapeHtml(w2Team)}</b></span>
        <span>Evidence <b>${escapeHtml(evidence)}</b></span>
      </div>

      <p class="workspace-note">
        Valid only for this exact bookmaker, provider event, market,
        and participant pair. Bookmaker-window preparation remains
        a separate gate.
      </p>
    </section>`;
  }

  const w1 = (preparation.providerOutcomes ?? [])
    .find((entry) => entry.sourceKey === 'w1');

  const w2 = (preparation.providerOutcomes ?? [])
    .find((entry) => entry.sourceKey === 'w2');

  const w1Odds = row?.w1Odds ?? w1?.odds;
  const w2Odds = row?.w2Odds ?? w2?.odds;

  const pending = state.pendingOrientationConfirmation;
  const confirming =
    pending?.preparationId === preparation.preparationId;

  const name = String(
    preparation.bookmaker ??
    row?.bookmaker ??
    item?.bookmaker?.name ??
    bookmakerSlug
  ).toUpperCase();

  const candidateId = row?.candidateId ?? '';

  return `<section class="workspace-card marathon-orientation-card">
    <div class="section-head">
      <h3>VERIFY OUTCOME MAPPING</h3>
      <span>ORIENTATION REQUIRED</span>
    </div>

    <p class="workspace-note">
      Check the exact ${escapeHtml(name)} event page.
      Odds are displayed as context only and never infer identity.
    </p>

    <div class="workspace-kv">
      <span>W1 <b>@ ${numberOrDash(w1Odds)}</b></span>
      <span>W2 <b>@ ${numberOrDash(w2Odds)}</b></span>
      <span>Event <b>${escapeHtml(preparation.providerEventId ?? '—')}</b></span>
    </div>

    <div class="orientation-actions">
      <button
        class="primary-button"
        data-orientation-select
        data-choice="home"
        data-id="${escapeHtml(candidateId)}"
        data-opportunity="${escapeHtml(item?.id ?? '')}"
        data-preparation="${escapeHtml(preparation.preparationId)}"
      >W1 = ${escapeHtml(preparation.homeTeam ?? 'HOME')}</button>

      <button
        class="action-button"
        data-orientation-select
        data-choice="away"
        data-id="${escapeHtml(candidateId)}"
        data-opportunity="${escapeHtml(item?.id ?? '')}"
        data-preparation="${escapeHtml(preparation.preparationId)}"
      >W1 = ${escapeHtml(preparation.awayTeam ?? 'AWAY')}</button>

      <button
        class="action-button"
        data-orientation-select
        data-choice="inconclusive"
        data-id="${escapeHtml(candidateId)}"
        data-opportunity="${escapeHtml(item?.id ?? '')}"
        data-preparation="${escapeHtml(preparation.preparationId)}"
      >INCONCLUSIVE</button>
    </div>

    ${confirming ? `<div class="workspace-reason">
      <b>CONFIRM EVENT-SPECIFIC MAPPING</b>

      <p>
        ${escapeHtml(name)}
        &middot; event ${escapeHtml(pending.providerEventId)}
        &middot; ${escapeHtml(pending.marketId)}
      </p>

      <p>
        W1 = <b>${escapeHtml(pending.w1Team)}</b><br>
        W2 = <b>${escapeHtml(pending.w2Team)}</b>
      </p>

      <div class="orientation-actions">
        <button class="primary-button" data-orientation-confirm>
          CONFIRM EVENT MAPPING
        </button>

        <button class="action-button" data-orientation-cancel>
          CANCEL
        </button>
      </div>
    </div>` : ''}
  </section>`;
}

function bookmakerWindowIdentity(preparation) {
  return {
    preparationId: String(preparation?.preparationId ?? ''),
    bookmakerSlug: String(preparation?.bookmakerSlug ?? '').toLowerCase(),
    providerEventId: String(preparation?.providerEventId ?? ''),
    marketId: String(preparation?.marketId ?? ''),
    homeTeam: String(preparation?.homeTeam ?? ''),
    awayTeam: String(preparation?.awayTeam ?? ''),
    normalizedHomeTeam: String(preparation?.normalizedTeams?.home ?? ''),
    normalizedAwayTeam: String(preparation?.normalizedTeams?.away ?? ''),
    phase: String(preparation?.phase ?? ''),
    startsAt: String(preparation?.startsAt ?? ''),
    polymarketEventId: String(preparation?.polymarketEventId ?? ''),
    polymarketMarketId: String(preparation?.polymarketMarketId ?? ''),
    orientationObservationIds: [...new Set((preparation?.orientations ?? [])
      .map((row) => String(row.observationId ?? ''))
      .filter(Boolean))]
      .sort()
  };
}

function bookmakerWindowTemplate(preparation) {
  if (!preparation) return '';
  const link = preparation.bookmakerLink ?? { url: null, specificity: 'UNAVAILABLE' };
  const pending = state.pendingWindowConfirmation;
  const confirming = pending?.preparationId === preparation.preparationId;
  const acknowledgement = preparation.bookmakerWindowAcknowledgement;

  if (preparation.orientationVerified !== true) {
    return `<section class="workspace-card bookmaker-window-card">
      <div class="section-head"><h3>BOOKMAKER WINDOW</h3><span>WAITING FOR ORIENTATION</span></div>
      <p class="workspace-note">Verify the event-specific W1/W2 mapping before confirming that a bookmaker window is ready.</p>
    </section>`;
  }

  if (preparation.bookmakerWindowPrepared === true) {
    return `<section class="workspace-card bookmaker-window-card">
      <div class="section-head"><h3>BOOKMAKER WINDOW</h3><span>READY — EVENT-SPECIFIC</span></div>
      <div class="workspace-kv">
        <span>Bookmaker <b>${escapeHtml(preparation.bookmaker ?? preparation.bookmakerSlug ?? '—')}</b></span>
        <span>Provider event <b>${escapeHtml(preparation.providerEventId ?? '—')}</b></span>
        <span>Market <b>${escapeHtml(preparation.marketId ?? '—')}</b></span>
        <span>Acknowledgement <b>${escapeHtml(acknowledgement?.id ?? 'RECORDED')}</b></span>
        <span>Confirmed at <b>${acknowledgement?.acknowledgedAt ? escapeHtml(formatClock(acknowledgement.acknowledgedAt)) : '—'}</b></span>
      </div>
      <p class="workspace-note">Valid only for this exact bookmaker, provider event, canonical market, participant pair, phase, start time, and matched Polymarket identity.</p>
    </section>`;
  }

  return `<section class="workspace-card bookmaker-window-card">
    <div class="section-head"><h3>BOOKMAKER WINDOW</h3><span>NOT PREPARED</span></div>
    <p class="workspace-note">Opening a link never marks the window ready. Confirm only after the exact event and market are visible for manual placement.</p>
    <div class="orientation-actions">
      ${link.url ? `<a class="action-button" href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${bookmakerLinkLabel(link)}</a>` : '<button class="action-button" disabled>BOOKMAKER UNAVAILABLE</button>'}
      <button class="primary-button" data-window-stage data-preparation="${escapeHtml(preparation.preparationId)}">MARK WINDOW READY</button>
    </div>
    ${confirming ? `<div class="workspace-reason">
      <b>CONFIRM EXACT BOOKMAKER WINDOW</b>
      <p>Bookmaker: ${escapeHtml(preparation.bookmaker ?? preparation.bookmakerSlug ?? '—')}<br>
      Event: ${escapeHtml(preparation.homeTeam ?? '—')} vs ${escapeHtml(preparation.awayTeam ?? '—')}<br>
      Provider event: ${escapeHtml(preparation.providerEventId ?? '—')}<br>
      Market: ${escapeHtml(preparation.marketId ?? '—')}</p>
      <p>I confirm that this exact bookmaker event and market are open and ready for manual placement.</p>
      <div class="orientation-actions">
        <button class="primary-button" data-window-confirm>CONFIRM WINDOW READY</button>
        <button class="action-button" data-window-cancel>CANCEL</button>
      </div>
    </div>` : ''}
  </section>`;
}

function workspaceSizingTemplate(item) {
  const available = item.sizingPreviewAvailable === true;
  if (!available) return `<div class="workspace-unavailable">${escapeHtml(item.sizingPreviewUnavailableReason ?? item.reason ?? 'Sizing unavailable: required FX or liquidity data is missing.')}</div>`;
  const costUsd = Number(item.polymarketCostUsd ?? item.polymarketCostUsdc);
  return `<div class="workspace-kv"><span>Working capital <b>${moneyOrDash(Number(item.workingCapitalRub))}</b></span><span>Bookmaker stake <b>${moneyOrDash(Number(item.bookmakerStakeRub))}</b></span><span>PM cost USD <b>${Number.isFinite(costUsd) ? `${decimal.format(costUsd)} USD` : 'N/A'}</b></span><span>PM cost RUB <b>${moneyOrDash(Number(item.polymarketCostRub))}</b></span><span>PM shares <b>${numberOrDash(item.polymarketShares)}</b></span><span>Bookmaker wins <b>${signedRub(Number(item.profitIfBookmakerWinsRub))}</b></span><span>Polymarket wins <b>${signedRub(Number(item.profitIfPolymarketWinsRub))}</b></span><span>Guaranteed preview <b>${signedRub(Number(item.guaranteedProfitRub))}</b></span><span>Preview ROI <b>${pct(item.previewRoiPct)}</b></span></div>`;
}

function bindWorkspaceDetailActions() {
  document.querySelectorAll('[data-workspace-action="verify"]').forEach((button) => button.addEventListener('click', () => verifyOpportunity(button.dataset.id)));
  document.querySelectorAll('[data-workspace-action="bookmaker"]').forEach((button) => button.addEventListener('click', () => openBookmaker(button.dataset.id)));
  document.querySelectorAll('[data-workspace-action="prepare"]').forEach((button) => button.addEventListener('click', () => prepare(button.dataset.id)));
  document.querySelectorAll('[data-workspace-action="bet-details"]').forEach((button) => button.addEventListener('click', () => copyBetDetails(button.dataset.id)));
  document.querySelectorAll('[data-marathon-verify]').forEach((button) => button.addEventListener('click', () => verifyMarathonOrientation(button.dataset.id, button.dataset.choice)));
  document.querySelectorAll('[data-orientation-select]').forEach((button) => button.addEventListener('click', () => stageMarketWatchOrientation(button.dataset.id, button.dataset.choice, button.dataset.opportunity, button.dataset.preparation)));
  document.querySelectorAll('[data-orientation-confirm]').forEach((button) => button.addEventListener('click', confirmMarketWatchOrientation));
  document.querySelectorAll('[data-orientation-cancel]').forEach((button) => button.addEventListener('click', () => { state.pendingOrientationConfirmation = null; renderWorkspace(filteredOpportunities()); }));
  document.querySelectorAll('[data-window-stage]').forEach((button) => button.addEventListener('click', () => stageBookmakerWindow(button.dataset.preparation)));
  document.querySelectorAll('[data-window-confirm]').forEach((button) => button.addEventListener('click', confirmBookmakerWindow));
  document.querySelectorAll('[data-window-cancel]').forEach((button) => button.addEventListener('click', () => { state.pendingWindowConfirmation = null; renderWorkspace(filteredOpportunities()); }));
}

function eventOrientationIdentity(event) {
  return {
    bookmakerSlug: event?.bookmakerSlug,
    providerEventId: event?.providerEventId,
    marketId: event?.marketId,
    homeTeam: event?.homeTeam,
    awayTeam: event?.awayTeam,
    normalizedHomeTeam: event?.normalizedTeams?.home ?? event?.homeTeam,
    normalizedAwayTeam: event?.normalizedTeams?.away ?? event?.awayTeam
  };
}

async function stageMarketWatchOrientation(
  candidateId,
  choice,
  opportunityId,
  preparationId
) {
  const row = candidateId
    ? state.marathonOrientation.find(
        (candidate) => candidate.candidateId === candidateId
      )
    : null;

  const item = opportunityId
    ? state.opportunities.find(
        (candidate) => candidate.id === opportunityId
      )
    : null;

  const preparation = preparationId
    ? state.preparationEvents.find(
        (candidate) =>
          String(candidate.preparationId) === String(preparationId)
      )
    : item
      ? state.preparationEvents.find(
          (candidate) => preparationMatchesOpportunity(candidate, item)
        )
      : null;

  if (!preparation) {
    return showToast(
      'Exact event/market preparation is no longer available.',
      true
    );
  }

  if (choice === 'inconclusive') {
    state.pendingOrientationConfirmation = null;

    if (row?.candidateId) {
      return verifyMarathonOrientation(row.candidateId, choice);
    }

    renderWorkspace(filteredOpportunities());
    return showToast(
      'Mapping left unverified. No orientation evidence was saved.'
    );
  }

  const w1Team =
    choice === 'home'
      ? preparation.homeTeam
      : choice === 'away'
        ? preparation.awayTeam
        : null;

  const w2Team =
    choice === 'home'
      ? preparation.awayTeam
      : choice === 'away'
        ? preparation.homeTeam
        : null;

  if (!w1Team || !w2Team || w1Team === w2Team) {
    return showToast(
      'Exact two-team mapping is unavailable.',
      true
    );
  }

  state.pendingOrientationConfirmation = {
    candidateId: row?.candidateId ?? candidateId ?? null,
    opportunityId: item?.id ?? null,
    preparationId: preparation.preparationId,
    providerEventId: String(preparation.providerEventId),
    marketId: String(preparation.marketId),
    w1Team,
    w2Team,
    expectedIdentity: eventOrientationIdentity(preparation)
  };

  renderWorkspace(filteredOpportunities());
}

async function confirmMarketWatchOrientation() {
  const pending = state.pendingOrientationConfirmation;

  const preparation = pending
    ? state.preparationEvents.find(
        (candidate) =>
          String(candidate.preparationId) ===
          String(pending.preparationId)
      )
    : null;

  if (
    !pending ||
    !preparation ||
    preparation.preparationId !== pending.preparationId
  ) {
    state.pendingOrientationConfirmation = null;
    renderWorkspace(filteredOpportunities());

    return showToast(
      'Event identity changed. Mapping was not saved.',
      true
    );
  }

  const currentIdentity = eventOrientationIdentity(preparation);
  const expectedIdentity = pending.expectedIdentity ?? {};

  const identityChanged = Object.keys(expectedIdentity).some(
    (key) =>
      String(currentIdentity[key] ?? '') !==
      String(expectedIdentity[key] ?? '')
  );

  if (identityChanged) {
    state.pendingOrientationConfirmation = null;
    renderWorkspace(filteredOpportunities());

    return showToast(
      'Event identity changed. Mapping was not saved.',
      true
    );
  }

  try {
    await api('/api/preparation/orientation', {
      method: 'POST',
      body: JSON.stringify({
        preparationId: pending.preparationId,
        w1Team: pending.w1Team,
        w2Team: pending.w2Team,
        operatorConfirmed: true,
        expectedIdentity: pending.expectedIdentity
      })
    });

    state.pendingOrientationConfirmation = null;

    await load();
    await refreshPreparation();

    showToast(
      'Event-specific orientation evidence saved. Other safety gates remain active.'
    );
  } catch (error) {
    showToast(error.message, true);
  }
}

function stageBookmakerWindow(preparationId) {
  const preparation = state.preparationEvents.find(
    (candidate) => String(candidate.preparationId) === String(preparationId)
  );
  if (!preparation) return showToast('Exact preparation is no longer available.', true);
  if (preparation.orientationVerified !== true) return showToast('Verify event-specific orientation before preparing the bookmaker window.', true);
  if (preparation.bookmakerWindowPrepared === true) return showToast('This exact bookmaker window is already prepared.');
  state.pendingWindowConfirmation = {
    preparationId: preparation.preparationId,
    expectedIdentity: bookmakerWindowIdentity(preparation)
  };
  renderWorkspace(filteredOpportunities());
}

async function confirmBookmakerWindow() {
  const pending = state.pendingWindowConfirmation;
  const preparation = pending && state.preparationEvents.find(
    (candidate) => String(candidate.preparationId) === String(pending.preparationId)
  );
  if (!pending || !preparation || preparation.orientationVerified !== true
    || JSON.stringify(bookmakerWindowIdentity(preparation)) !== JSON.stringify(pending.expectedIdentity)) {
    state.pendingWindowConfirmation = null;
    renderWorkspace(filteredOpportunities());
    return showToast('Event identity changed. Bookmaker window was not prepared.', true);
  }
  try {
    await api('/api/preparation/window', {
      method: 'POST',
      body: JSON.stringify({
        preparationId: pending.preparationId,
        prepared: true,
        operatorConfirmed: true,
        expectedIdentity: pending.expectedIdentity
      })
    });
    state.pendingWindowConfirmation = null;
    await refreshPreparation();
    showToast('Exact event-specific bookmaker window confirmed. Other safety gates remain active.');
  } catch (error) {
    state.pendingWindowConfirmation = null;
    await refreshPreparation().catch(() => {});
    showToast(error.message, true);
  }
}

async function verifyMarathonOrientation(candidateId, choice = null) {
  const row = state.marathonOrientation.find((candidate) => candidate.candidateId === candidateId);
  const first = document.querySelector(`[data-marathon-first-team][data-id="${CSS.escape(candidateId)}"]`)?.value?.trim();
  const homeInput = document.querySelector(`[data-marathon-home-odds][data-id="${CSS.escape(candidateId)}"]`)?.value;
  const awayInput = document.querySelector(`[data-marathon-away-odds][data-id="${CSS.escape(candidateId)}"]`)?.value;
  const homeOdds = homeInput || row?.w1?.odds || row?.w1Odds;
  const awayOdds = awayInput || row?.w2?.odds || row?.w2Odds;
  const note = document.querySelector(`[data-marathon-note][data-id="${CSS.escape(candidateId)}"]`)?.value;
  const actualFirstOutcomeTeam = choice === 'home' ? row?.homeTeam : choice === 'away' ? row?.awayTeam : choice === 'inconclusive' ? '' : first;
  if (choice && !row) return showToast('Marathon candidate is no longer available.', true);
  if (choice !== 'inconclusive' && !confirm(`${row?.bookmaker ?? 'Bookmaker'} · event ${row?.providerEventId} · ${row?.marketId}: W1 = ${actualFirstOutcomeTeam}; W2 = ${actualFirstOutcomeTeam === row?.homeTeam ? row?.awayTeam : row?.homeTeam}. Save for this exact identity only?`)) return;
  try {
    await api('/api/bookmaker-orientation/verify', { method: 'POST', body: JSON.stringify({ candidateId, bookmakerSlug: row?.bookmakerSlug, actualFirstOutcomeTeam, actualHomeOdds: homeOdds, actualAwayOdds: awayOdds, note, operatorConfirmed: choice !== 'inconclusive' }) });
    await load();
    showToast('Event-specific orientation evidence saved. Actionability remains blocked.');
  } catch (error) { showToast(error.message, true); }
}

function populateWorkspaceControls() {
  if (!state.settings) return;
  const bank = $('#workspace-bank-rub');
  const edge = $('#workspace-min-edge');
  if (bank && document.activeElement !== bank) bank.value = state.settings.bankRub ?? 2_000;
  if (edge && document.activeElement !== edge) edge.value = Number(state.settings.minOpportunityEdge ?? DEFAULT_MIN_OPPORTUNITY_EDGE) * 100;
  const item = state.opportunities.find((candidate) => candidate.id === state.selectedOpportunityId);
  const summary = $('#workspace-control-summary');
  if (summary && item) summary.innerHTML = `<span>Current bookmaker stake <b>${moneyOrDash(Number(item.bookmakerStakeRub))}</b></span><span>PM amount <b>${numberOrDash(item.polymarketShares)} shares</b></span><span>Returns <b>${signedRub(Number(item.guaranteedProfitRub ?? item.executableGuaranteedProfit))}</b></span>`;
}

async function saveWorkspaceControls() {
  const bank = Number($('#workspace-bank-rub')?.value);
  const edge = Number($('#workspace-min-edge')?.value) / 100;
  if (!Number.isFinite(bank) || bank < 0 || !Number.isFinite(edge) || edge < 0) return showToast('Enter valid capital and edge values.', true);
  const button = $('#workspace-save-controls'); button.disabled = true;
  try { state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ bankRub: bank, minOpportunityEdge: edge }) }); await load(); showToast('Workspace controls applied.'); }
  catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; }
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
  const polymarketStake = Number(item.polymarketCostUsd ?? item.polymarketCostUsdc);
  const polymarketShares = Number(item.polymarketShares);
  const bestAsk = Number(item.bestAsk);
  const confirmed = stateName === 'CONFIRMED';
  const extreme = item.extremeArb === true || (confirmed ? roi : raw) >= 20;
  const verified = confirmed && item.bookmaker?.orientationVerified === true && item.bookmaker?.verification?.verified === true;
  const polymarketUrl = item.polymarket?.url ?? null;
  const link = bookmakerLink(item);
  return `<article class="opportunity-card ${stateName.toLowerCase()}">
    <div class="card-head"><div class="card-badges"><span class="discipline-badge">${escapeHtml(disciplineLabel(discipline))}</span><span class="phase-badge ${phase}">${escapeHtml(phase.toUpperCase())}</span><span class="state-badge ${stateName.toLowerCase()}">${escapeHtml(stateName)}</span>${extreme ? '<span class="extreme-badge">EXTREME</span>' : ''}</div><span class="card-source">${escapeHtml(item.bookmaker?.sourceName ?? 'source')}</span></div>
    <div class="match-title"><h3>${escapeHtml(item.homeTeam)} <span>vs</span> ${escapeHtml(item.awayTeam)}</h3><span>${formatStart(item.startsAt)}</span></div><p class="tournament">${escapeHtml(item.league ?? 'Tournament')} · ${escapeHtml(item.marketType ?? 'winner')}</p>
    <div class="legs"><div class="leg"><div><small>${escapeHtml(item.bookmaker?.name ?? 'Bookmaker')}</small><b>${escapeHtml(bookmakerOutcomeLabel(item))}</b><em>Stake ${moneyOrDash(bookmakerStake)}</em></div><div class="leg-price"><strong>${numberOrDash(item.bookmaker?.odds)}</strong><span>decimal odds</span></div></div>
    <div class="leg"><div><small>Polymarket</small><b>${escapeHtml(item.polymarket?.outcome ?? '—')}</b><em>${Number.isFinite(polymarketStake) ? `${decimal.format(polymarketStake)} USD · ${Number.isFinite(polymarketShares) ? decimal.format(polymarketShares) : '—'} shares` : '—'}</em></div><div class="leg-price"><strong>${Number.isFinite(bestAsk) ? decimal.format(bestAsk) : '—'}</strong><span>${bestAsk > 0 ? `≈ ${decimal.format(1 / bestAsk)} odds` : 'market price'}</span></div></div></div>
    <div class="roi-grid"><div class="roi-metric primary"><small>Guaranteed ROI</small><strong>${confirmed ? pct(roi) : 'UNVERIFIED'}</strong></div><div class="roi-metric"><small>Guaranteed profit</small><strong class="${confirmed && profit >= 0 ? 'pnl' : ''}">${confirmed && Number.isFinite(profit) ? signedRub(profit) : 'N/A'}</strong></div><div class="roi-metric neutral"><small>Raw arb ROI</small><strong>${pct(raw)}</strong><small>${confirmed ? `Capital ${Number.isFinite(capital) ? rub.format(capital) : '—'}` : 'ACTIONABLE: NO'}</small></div></div>
    ${sizingPreviewTemplate(item)}
    <div class="card-meta"><div><small>Quote age</small><b>${formatAge(item.quoteAgeMs)}</b></div><div><small>Liquidity</small><b>${liquidityLabel(item)}</b></div><div><small>Verification</small><b class="verification ${verified ? 'verified' : 'required'}">${verified ? 'VERIFIED' : 'REQUIRED'}</b></div><div><small>Last seen</small><b>${formatClock(item.lastSeen)}</b></div></div>
    ${item.manualVerificationStatus === 'MANUAL_VERIFICATION_READY' ? '<div class="card-reason"><b>MANUAL VERIFICATION READY</b><br>Fresh calculator inputs are present; event-specific orientation is the remaining blocker.</div>' : ''}
    ${item.reason && !confirmed ? `<div class="card-reason">${escapeHtml(item.reason)}</div>` : ''}
    <div class="card-actions"><button class="action-button" data-action="copy" data-id="${escapeHtml(item.id)}">COPY</button><button class="action-button" data-action="bookmaker" data-id="${escapeHtml(item.id)}" ${link.url ? '' : 'disabled'}>${bookmakerLinkLabel(link)}</button><button class="action-button" data-action="bet-details" data-id="${escapeHtml(item.id)}">COPY BET DETAILS</button><button class="action-button" data-action="polymarket" data-id="${escapeHtml(item.id)}" ${polymarketUrl ? '' : 'disabled'}>POLYMARKET</button><button class="primary-button" data-action="inspect" data-id="${escapeHtml(item.id)}" ${confirmed ? '' : 'disabled'}>INSPECT</button></div>
  </article>`;
}

function sizingPreviewTemplate(item) {
  const available = item.sizingPreviewAvailable === true
    || [item.workingCapitalRub, item.bookmakerStakeRub, item.polymarketShares, item.polymarketCostUsd ?? item.polymarketCostUsdc, item.polymarketCostRub, item.totalCapitalRub ?? item.totalCapitalRequired, item.guaranteedProfitRub ?? item.executableGuaranteedProfit, item.previewRoiPct ?? item.executableGuaranteedRoiPct].every((value) => Number.isFinite(Number(value)));
  if (!available) {
    const reason = item.sizingPreviewUnavailableReason ?? item.reason ?? 'Required FX, liquidity, or quote data is unavailable.';
    return `<div class="card-reason sizing-preview"><b>SIZING PREVIEW UNAVAILABLE</b><br>${escapeHtml(reason)}</div>`;
  }
  const bank = Number(item.workingCapitalRub);
  const bookmakerStake = Number(item.bookmakerStakeRub);
  const pmPrice = Number(item.polymarketPrice ?? item.bestAsk);
  const shares = Number(item.polymarketShares);
  const costUsd = Number(item.polymarketCostUsd ?? item.polymarketCostUsdc);
  const costRub = Number(item.polymarketCostRub);
  const total = Number(item.totalCapitalRub ?? item.totalCapitalRequired);
  const bookmakerProfit = Number(item.profitIfBookmakerWinsRub ?? item.profitByOutcome?.bookmaker);
  const polymarketProfit = Number(item.profitIfPolymarketWinsRub ?? item.profitByOutcome?.polymarket);
  const guaranteed = Number(item.guaranteedProfitRub ?? item.executableGuaranteedProfit);
  const previewRoi = Number(item.previewRoiPct ?? item.executableGuaranteedRoiPct);
  return `<div class="sizing-preview card-reason"><b>PAPER SIZING PREVIEW · NOT EXECUTABLE PROOF</b><div class="sizing-grid"><span>Bank <strong>${moneyOrDash(bank)}</strong></span><span>Bookmaker <strong>${moneyOrDash(bookmakerStake)} @ ${numberOrDash(item.bookmaker?.odds)}</strong></span><span>Polymarket <strong>${Number.isFinite(costUsd) ? `${decimal.format(costUsd)} USD / ${numberOrDash(shares)} shares` : '—'}</strong></span><span>PM price <strong>${numberOrDash(pmPrice)}</strong></span><span>Total capital <strong>${moneyOrDash(total)}${Number.isFinite(costRub) ? ` (${moneyOrDash(costRub)} PM)` : ''}</strong></span><span>Profit by outcome <strong>${Number.isFinite(bookmakerProfit) ? signedRub(bookmakerProfit) : '—'} / ${Number.isFinite(polymarketProfit) ? signedRub(polymarketProfit) : '—'}</strong></span><span>Guaranteed preview profit <strong>${Number.isFinite(guaranteed) ? signedRub(guaranteed) : '—'}</strong></span><span>Preview ROI <strong>${Number.isFinite(previewRoi) ? pct(previewRoi) : '—'}</strong></span></div></div>`;
}

function emptyStateTemplate() {
  const bookmaker = state.health?.services?.bookmaker ?? {};
  const polymarket = state.health?.services?.polymarket ?? {};
  const rejected = Object.values(state.funnel?.current?.rejectionReasons ?? {}).reduce((sum, value) => sum + Number(value || 0), 0);
  return `<div class="empty-cards"><h3>No confirmed opportunities right now</h3><p>No opportunities above the ${rawEdgeLabel()} raw-edge feed threshold. Scanner still records lower-edge observations in evidence/history.</p><div class="empty-status"><span>API-Sport ${serviceConnected(bookmaker, 'api-sport') ? 'online' : 'waiting'}</span><span>Polymarket ${polymarket.connected ? 'online' : 'waiting'}</span><span>Last update ${state.lastDataAt ? formatClock(state.lastDataAt) : '—'}</span><span>${rejected} rejected checks</span></div></div>`;
}

function renderProviders() {
  const providers = providerModels();
  $('#provider-chips').innerHTML = providers.length ? providers.map((provider) => `<div class="provider-chip ${provider.tone}"><i></i><span><b>${escapeHtml(provider.name)}</b><small>${escapeHtml(provider.detail)}</small></span><em>${escapeHtml(provider.label)}</em></div>`).join('') : '<div class="provider-chip waiting"><i></i><span><b>Providers</b><small>No provider status reported</small></span><em>WAITING</em></div>';
  const aggregate = providers.find((provider) => provider.name === 'API-Sport');
  const apiSport = state.health?.services?.bookmaker ?? {};
  const apiConnected = aggregate ? aggregate.tone === 'online' : serviceConnected(apiSport, 'api-sport');
  const pm = providers.find((provider) => provider.name === 'Polymarket');
  updateSourceIndicator($('#top-api-status'), 'API-SPORT', apiConnected ? 'ONLINE' : (aggregate?.label ?? 'OFFLINE'), apiConnected ? 'online' : (aggregate?.tone ?? 'offline'));
  updateSourceIndicator($('#top-pm-status'), 'POLYMARKET', pm?.label ?? 'OFFLINE', pm?.tone ?? 'offline');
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

function updateSourceIndicator(node, name, status, tone) {
  if (!node) return;
  node.className = `source-indicator ${tone}`;
  node.innerHTML = `<i></i> ${escapeHtml(name)} <b>${escapeHtml(status)}</b>`;
}

function setRuntimeIndicator(status) {
  const node = $('#runtime-indicator');
  if (!node) return;
  const text = String(status ?? 'CONNECTING');
  const tone = /connected|live/i.test(text) && !/degraded|reconnect/i.test(text) ? 'live'
    : /degraded|reconnect/i.test(text) ? 'degraded' : 'connecting';
  node.className = `runtime-indicator ${tone}`;
  $('#connection-label').textContent = `RUNTIME ${tone === 'live' ? 'LIVE' : tone === 'degraded' ? 'RECONNECTING' : 'CONNECTING'}`;
  node.title = text;
}

function readyPlanMarkup(plan) {
  const expiresAt = Number(plan?.expiresAt);
  if (plan?.state !== 'READY_TO_ACT') return `<section class="plan-state-card ${String(plan?.state ?? 'blocked').toLowerCase()}"><b>${escapeHtml(plan?.state ?? 'PLAN')}</b><span>${escapeHtml(plan?.detail ?? 'Current plan is not ready.')}</span></section>`;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return '<section class="plan-state-card invalidated"><b>PLAN EXPIRED</b><span>Reprice and prepare again; this snapshot cannot be used.</span></section>';
  const ttlMs = Math.max(0, Number(plan.ttlMs) || (expiresAt - Number(plan.preparedAt ?? plan.createdAt ?? Date.now())));
  const latency = Number(plan.systemPreparationLatencyMs ?? plan.shadowToReadyMs);
  return `<section class="ready-plan-card" data-ready-expiry="${expiresAt}" data-ready-ttl="${ttlMs}"><div class="ready-title"><i></i><b>READY TO ACT</b><span>PAPER · NO ORDER SUBMITTED</span></div><div class="ready-ttl"><strong data-ready-remaining>—</strong><small>PLAN REMAINING TTL</small></div>${ttlMs > 0 ? '<div class="ready-progress" role="progressbar" aria-label="Ready plan time remaining"><span data-ready-progress></span></div>' : ''}${Number.isFinite(latency) ? `<p>Prepared in <b>${escapeHtml(formatDuration(latency))}</b></p>` : ''}</section>`;
}

function tickReadyPlanCountdown() {
  document.querySelectorAll('[data-ready-expiry]').forEach((node) => {
    const remaining = Math.max(0, Number(node.dataset.readyExpiry) - Date.now());
    const ttl = Number(node.dataset.readyTtl);
    const label = node.querySelector('[data-ready-remaining]');
    const bar = node.querySelector('[data-ready-progress]');
    if (label) label.textContent = remaining > 0 ? formatDuration(remaining) : 'EXPIRED';
    if (bar && ttl > 0) bar.style.width = `${Math.min(100, remaining / ttl * 100)}%`;
    if (remaining <= 0) {
      node.classList.add('invalidated');
      const title = node.querySelector('.ready-title b');
      if (title) title.textContent = 'EXPIRED · REPRICE REQUIRED';
    }
  });
  document.querySelectorAll('[data-canary-expiry]').forEach((node) => {
    const expiry = Number(node.dataset.canaryExpiry);
    const label = node.querySelector('[data-canary-countdown]');
    if (label && Number.isFinite(expiry)) label.textContent = expiry > Date.now() ? formatDuration(expiry - Date.now()) : 'EXPIRED';
  });
}
setInterval(tickReadyPlanCountdown, 100);

function providerModels() {
  const bookmaker = state.health?.services?.bookmaker ?? {};
  const sources = Array.isArray(bookmaker.sources) ? bookmaker.sources : (bookmaker.source ? [bookmaker] : []);
  const models = sources.map((source) => bookmakerProviderModel(source));

  // Expand API-Sport bookmakers into individual provider cards if they have availability info
  if (bookmaker.availability && bookmaker.bookmakers) {
    // Remove fields that are per-bookmaker
    const { availability, bookmakers: bookmakerNames, ...baseSource } = bookmaker;
    const names = Array.isArray(bookmakerNames) ? bookmakerNames : [];
    for (const bmName of names) {
      const coverage = bookmaker.bookmakerCoverage?.[bmName] ?? {};
      const bmSource = {
        ...baseSource,
        bookmaker: bmName,
        source: bookmaker.source,
        availability: availability[bmName] ?? 0,
        fixtureCount: coverage.configuredEvents ?? availability[bmName] ?? 0,
        quotesFetched: coverage.quotes ?? 0,
        actionableQuoteCount: coverage.quotes ?? 0,
        freshQuoteCount: coverage.freshQuotes ?? 0,
        referenceQuoteCount: 0,
        mappingOnlyQuoteCount: 0,
      };
      // Add bookmaker-specific fields if available
      if (bookmaker.bookmakerCoverage && bookmaker.bookmakerCoverage[bmName]) {
        bmSource.oddsAvailableCount = bookmaker.bookmakerCoverage[bmName]?.oddsAvailableCount ?? 0;
        bmSource.bookmakerCoverage = bookmaker.bookmakerCoverage[bmName];
      }
      models.push(bookmakerProviderModel(bmSource));
    }
  }

  const polymarket = state.health?.services?.polymarket ?? {};
  models.push(polymarketProviderModel(polymarket));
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
  const metrics = [['Status', provider.label], ['Transport', raw.realtime ? 'WebSocket' : raw.transport ?? 'REST'], ['Data', raw.dataStatus], ['Events', raw.fixtureCount ?? raw.eventsFetched], ['Quotes', raw.quotesFetched ?? raw.quoteCount], ['Fresh books', raw.freshBookCount], ['Stale books', raw.staleBookCount], ['Last received book', raw.lastOrderBookUpdateAt ? formatClock(raw.lastOrderBookUpdateAt) : '—'], ['Last source book', raw.lastOrderBookSourceAt ? formatClock(raw.lastOrderBookSourceAt) : '—'], ['Gamma loaded', raw.marketsLoadedAt ? formatClock(raw.marketsLoadedAt) : '—'], ['Actionable', raw.actionableQuoteCount], ['Reference', raw.referenceQuoteCount], ['Mapping only', raw.mappingOnlyQuoteCount], ['Last update', raw.lastStreamMessageAt ? formatClock(raw.lastStreamMessageAt) : '—'], ['Resync', raw.streamNeedsResync == null ? '—' : raw.streamNeedsResync ? 'REQUIRED' : 'OK']];
  const usage = [
    ['REST requests', formatRequestCount(raw.restRequestsSession, raw.restRequestsToday)],
    ['WS frames', raw.wsFrames],
    ['WS ACKs', raw.wsAcks],
    ['WS odds deltas', raw.wsOddsDeltas],
    ['Last REST snapshot', raw.lastRestSnapshotAt ? formatClock(raw.lastRestSnapshotAt) : '—'],
    ['Last WS update', raw.lastWsUpdateAt ? formatClock(raw.lastWsUpdateAt) : '—']
  ].filter(([, value]) => value !== undefined && value !== null);
  return `<details class="provider-detail" open><summary><i></i><b>${escapeHtml(provider.name)}</b><span>${escapeHtml(provider.detail)}</span></summary><dl>${[...metrics, ...usage, ...bookmakerCoverageRows(raw)].map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${value ?? '—'}</dd></div>`).join('')}</dl></details>`;
}

function formatRequestCount(session, today) {
  if (session == null && today == null) return null;
  return [session != null ? `${session} session` : null, today != null ? `${today} today` : null].filter(Boolean).join(' · ');
}

function bookmakerCoverageRows(raw) {
  const coverage = raw.bookmakerCoverage;
  if (!coverage || typeof coverage !== 'object') return [];
  return Object.entries(coverage).map(([name, entry]) => [name, `${entry?.rawOddsEvents ?? entry?.oddsEvents ?? 0} odds events · ${entry?.winnerMarkets ?? 0} winner markets · ${entry?.quotes ?? 0} parsed · ${entry?.freshQuotes ?? 0} fresh`]);
}

function renderQuality() {
  const stats = state.quality?.stats ?? {};
  $('#quality-summary').textContent = `${stats.liveObserved ?? 0} live · ${stats.actionableWindows ?? 0} actionable windows · ${stats.mockObserved ?? 0} demo`;
  const rows = [...(state.quality?.records ?? [])];
  const sort = $('#history-sort')?.value ?? 'newest';
  const sorters = { newest: (a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0), roi: (a, b) => guaranteedSortValue(b, 'executableGuaranteedRoiPct') - guaranteedSortValue(a, 'executableGuaranteedRoiPct'), profit: (a, b) => guaranteedSortValue(b, 'executableGuaranteedProfit') - guaranteedSortValue(a, 'executableGuaranteedProfit'), lifetime: (a, b) => (b.lifetimeMs ?? 0) - (a.lifetimeMs ?? 0) };
  rows.sort(sorters[sort] ?? sorters.newest);
  $('#quality-body').innerHTML = rows.length ? rows.map((item) => {
    // Fail-safe presentation: an unverified P1/P2 mapping must never read as a confirmed payout.
    const unverified = item.orientationVerified === false || item.status === 'UNVERIFIED_MAPPING';
    const guaranteedRoi = unverified ? '<b class="unverified-value" title="P1/P2 mapping is not independently verified">UNVERIFIED</b>' : pct(item.executableGuaranteedRoiPct);
    const guaranteedProfit = unverified ? '<b class="unverified-value">N/A</b>'
      : Number.isFinite(Number(item.executableGuaranteedProfit)) ? signedRub(Number(item.executableGuaranteedProfit)) : '—';
    const stateReason = unverified && item.status === 'UNVERIFIED_MAPPING'
      ? 'UNVERIFIED_MAPPING'
      : item.reasonDisappeared ?? (item.lifecycleStatus === 'DISAPPEARED' ? 'No longer observed' : 'Monitoring');
    return `<tr><td>${formatClock(item.lastSeen)}<small>${formatDate(item.lastSeen)}</small></td><td><span class="quality-status ${escapeHtml(item.dataOrigin)}">${escapeHtml(item.dataOrigin ?? 'UNVERIFIED_LEGACY')}</span></td><td>${escapeHtml((item.phase ?? '—').toUpperCase())}</td><td>${escapeHtml(disciplineLabel(normalizeDiscipline(item.discipline)))}</td><td><b>${escapeHtml(item.homeTeam)} — ${escapeHtml(item.awayTeam)}</b><small>${escapeHtml(item.marketType ?? 'winner')} · ${escapeHtml(item.id)}</small></td><td>${escapeHtml(item.bookmaker)}</td><td>${pct(item.rawArbRoiPct)}</td><td>${guaranteedRoi}</td><td class="${!unverified && Number(item.executableGuaranteedProfit) >= 0 ? 'pnl' : ''}">${guaranteedProfit}</td><td>${formatDuration(item.lifetimeMs)}</td><td><span class="quality-status ${escapeHtml(item.qualityOutcome)}">${escapeHtml(item.qualityOutcome)}</span><small>${escapeHtml(stateReason)}</small></td></tr>`;
  }).join('') : '<tr><td colspan="11" class="empty-inline">Opportunity history is empty.</td></tr>';
}

function guaranteedSortValue(item, key) {
  if (item.orientationVerified === false || item.status === 'UNVERIFIED_MAPPING') return -Infinity;
  const value = Number(item[key]);
  return Number.isFinite(value) ? value : -Infinity;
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
    const transition = meaningfulProviderTransition(previous, provider.label);
    if (transition) pushActivity(provider.tone === 'online' ? 'confirmed' : 'warning', `${provider.name} · ${transition}`);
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
  button.textContent = browserAlertsEnabled ? '\uD83D\uDD14' : '\uD83D\uDD15';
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

async function verifyOpportunity(opportunityId) {
  const button = document.querySelector(`[data-workspace-action="verify"][data-id="${CSS.escape(opportunityId)}"]`);
  if (button) { button.disabled = true; button.textContent = 'VERIFYING…'; }
  try {
    const result = await api(`/api/opportunities/${encodeURIComponent(opportunityId)}/verify`, { method: 'POST', body: '{}' });
    const refreshed = result.opportunity ?? result;
    state.opportunities = state.opportunities.map((item) => item.id === opportunityId ? { ...item, ...refreshed } : item);
    renderStats(); renderCards(); showToast('Opportunity revalidated.');
  } catch (error) { showToast(error.message, true); }
  finally { if (button) { button.disabled = false; button.textContent = 'VERIFY'; } }
}

async function confirmExecution() {
  if (!state.plan) return;
  const button = $('#confirm-execution'); button.disabled = true; button.textContent = 'CHECKING…';
  try { const result = await api(`/api/execution/${encodeURIComponent(state.plan.id)}/confirm`, { method: 'POST', body: '{}' }); $('#execution-dialog').close(); showToast(`Paper execution: ${result.status}`); await refreshHistory(); }
  catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; button.textContent = 'CONFIRM PAPER SIMULATION'; }
}

function bookmakerLink(item) { const existing = item?.bookmaker?.link ?? item?.bookmakerLink; if (existing) return existing; if (!item?.bookmaker?.url) return { url: null, specificity: 'UNAVAILABLE', canPrefillSelection: false, canPrefillStake: false, reason: 'No bookmaker link available.' }; let specificity = 'EVENT'; try { specificity = ['/', ''].includes(new URL(item.bookmaker.url).pathname.replace(/\/+$/, '')) ? 'HOMEPAGE' : 'EVENT'; } catch { specificity = 'UNAVAILABLE'; } return { url: specificity === 'UNAVAILABLE' ? null : item.bookmaker.url, specificity, canPrefillSelection: false, canPrefillStake: false }; }
function bookmakerLinkLabel(link) { return link?.specificity === 'OUTCOME' ? 'OPEN EXACT SELECTION' : link?.specificity === 'MARKET' ? 'OPEN MARKET' : link?.specificity === 'EVENT' ? 'OPEN EVENT' : link?.specificity === 'HOMEPAGE' ? 'OPEN BOOKMAKER' : 'BOOKMAKER UNAVAILABLE'; }
function openBookmaker(opportunityId) { const opportunity = state.opportunities.find((item) => item.id === opportunityId); const link = bookmakerLink(opportunity); if (!link.url) return showToast(link.reason ?? 'No bookmaker link available.', true); window.open(link.url, '_blank', 'noopener,noreferrer'); }
function openPolymarket(opportunityId) { const opportunity = state.opportunities.find((item) => item.id === opportunityId); if (!opportunity?.polymarket?.url) return showToast('No Polymarket market link for this quote.', true); window.open(opportunity.polymarket.url, '_blank', 'noopener,noreferrer'); }

function bookmakerOutcomeLabel(item) {
  return item?.bookmaker?.orientationVerified === true
    ? item.bookmaker.outcome ?? '—'
    : `${item?.bookmakerOutcomeKey ?? item?.bookmaker?.outcomeId ?? 'provider outcome'} · UNVERIFIED team mapping`;
}

async function copyOpportunity(opportunityId) {
  const item = state.opportunities.find((opportunity) => opportunity.id === opportunityId); if (!item) return;
  const confirmed = cardState(item) === 'CONFIRMED';
  const text = `${item.homeTeam} — ${item.awayTeam}\n${item.bookmaker?.name}: ${bookmakerOutcomeLabel(item)} @ ${item.bookmaker?.odds}\nPolymarket: ${item.polymarket?.outcome} @ ${item.bestAsk}\nRaw ROI: ${pct(item.rawArbRoiPct)}\n${confirmed ? `Guaranteed ROI: ${pct(guaranteedRoi(item))}` : `Status: ${item.status}\nACTIONABLE: NO`}`;
  try { await navigator.clipboard.writeText(text); showToast('Opportunity copied.'); } catch { showToast('Clipboard is unavailable.', true); }
}

async function copyBetDetails(opportunityId) {
  const item = state.opportunities.find((opportunity) => opportunity.id === opportunityId); if (!item) return;
  const stake = Number(item.bookmakerStakeRub);
  const text = `${item.bookmaker?.name ?? 'Bookmaker'}\n${item.homeTeam ?? '—'} — ${item.awayTeam ?? '—'}\n${item.marketType ?? 'Match Winner'} · ${item.bookmaker?.outcome ?? '—'} @ ${item.bookmaker?.odds ?? '—'}\nStake: ${Number.isFinite(stake) ? rub.format(stake) : 'N/A'}\nPAPER MODE · no bet placed`;
  try { await navigator.clipboard.writeText(text); showToast('Bet details copied.'); } catch { showToast('Clipboard is unavailable.', true); }
}

async function refreshHistory() { try { state.executions = await api('/api/history'); renderHistory(); } catch { /* WebSocket will retry. */ } }

function populateSettings() {
  if (!state.settings) return;
  const form = $('#settings-form');
  for (const [key, value] of Object.entries(state.settings)) { const field = form.elements.namedItem(key); if (!field || document.activeElement === field) continue; if (field.type === 'checkbox') field.checked = Boolean(value); else field.value = ['minOpportunityEdge', 'minExecutableEdge', 'alertMinEdge'].includes(key) ? value * 100 : value; }
  renderFilterChips('bookmaker-chips', 'alertBookmakers', KNOWN_BOOKMAKERS, getBookmakerLabel); renderFilterChips('discipline-chips', 'alertDisciplines', KNOWN_DISCIPLINES, getDisciplineLabel); renderFilterChips('phase-chips', 'alertPhases', KNOWN_PHASES, (value) => value.toUpperCase()); $('#trading-warning').textContent = 'PAPER MODE is enforced. Real orders remain disabled.';
}

function renderFilterChips(containerId, settingName, knownValues, labelFn) {
  const selected = new Set(state.settings?.[settingName] ?? []);
  $('#' + containerId).innerHTML = knownValues.map((value) => `<label class="filter-chip"><input type="checkbox" name="${settingName}" value="${escapeHtml(value)}" ${selected.has(value) ? 'checked' : ''} /> ${escapeHtml(labelFn(value))}</label>`).join('');
}

async function saveSettings(event) {
  event.preventDefault(); const form = event.currentTarget; const payload = Object.fromEntries(new FormData(form).entries());
  payload.alertBookmakers = Array.from(form.querySelectorAll('input[name="alertBookmakers"]:checked')).map((input) => input.value); payload.alertDisciplines = Array.from(form.querySelectorAll('input[name="alertDisciplines"]:checked')).map((input) => input.value); payload.alertPhases = Array.from(form.querySelectorAll('input[name="alertPhases"]:checked')).map((input) => input.value); payload.minOpportunityEdge = Number(payload.minOpportunityEdge) / 100; payload.minExecutableEdge = Number(payload.minExecutableEdge) / 100; payload.alertMinEdge = Number(payload.alertMinEdge) / 100;
  payload.alertsEnabled = form.elements.namedItem('alertsEnabled').checked;
  payload.alertVerifiedEnabled = form.elements.namedItem('alertVerifiedEnabled').checked;
  payload.alertTestCandidatesEnabled = form.elements.namedItem('alertTestCandidatesEnabled').checked;
  try { state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) }); syncRawEdgeSetting(state.settings.minOpportunityEdge); render(); $('#settings-panel').classList.remove('open'); showToast('Settings saved.'); }
  catch (error) { showToast(error.message, true); }
}

async function resetPaperStats() {
  const button = $('#reset-paper-stats');
  if (button.disabled) return;
  if (!window.confirm('Сбросить PAPER P&L и статистику?\nИстория наблюдений будет сохранена.')) return;
  button.disabled = true;
  try {
    const result = await api('/api/paper/stats/reset', { method: 'POST' });
    if (state.settings) state.settings.paperStatsResetAt = result.resetAt;
    if (result.stats) state.stats = result.stats;
    renderStats(); renderHistory();
    pushActivity('info', 'PAPER statistics reset · observation history preserved');
    showToast('PAPER-статистика сброшена. История наблюдений сохранена.');
  } catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; }
}

async function sendTelegramTest() {
  const button = $('#telegram-test');
  if (button.disabled) return;
  button.disabled = true;
  try { await api('/api/telegram/test', { method: 'POST' }); pushActivity('info', 'Telegram connection test sent'); showToast('Тестовое уведомление отправлено в Telegram.'); }
  catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; }
}

function connectWebSocket() {
  if ([WebSocket.OPEN, WebSocket.CONNECTING].includes(state.socket?.readyState)) return;
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws'; const socket = new WebSocket(`${protocol}://${location.host}/ws/opportunities`); state.socket = socket;
  socket.addEventListener('open', () => { if (state.socket === socket) { state.lastHeartbeatAt = Date.now(); setRuntimeIndicator('Connected'); } });
  socket.addEventListener('close', () => { if (state.socket === socket) { state.socket = null; setRuntimeIndicator('Reconnecting…'); clearTimeout(state.reconnectTimer); state.reconnectTimer = setTimeout(connectWebSocket, 1500); } });
  socket.addEventListener('error', () => socket.close());
  socket.addEventListener('message', (event) => {
    if (state.socket !== socket) return; let message; try { message = JSON.parse(event.data); } catch { return; } state.lastHeartbeatAt = Date.now();
    if (message.type === 'shadow-alert') {
      const p = message.data.snapshot;
      showToast(`PAPER SHADOW · ${p.bookmaker.name} · ${p.homeTeam} — ${p.awayTeam} · ${p.bookmaker.outcome} · ${moneyOrDash(p.bookmakerStakeRub)} · PM ${p.polymarket.outcome} · ${signedRub(p.guaranteedProfitRub)} · ${pct(p.previewRoiPct)}`);
      void refreshPreparation();
    }
    if (message.type === 'shadow-plan') void refreshPreparation();
    if (message.type === 'heartbeat') {
      setRuntimeIndicator(message.data.lastRefreshError ? 'Connected · scan degraded' : message.data.refreshInFlight ? 'Connected · scanning' : 'Connected');
      if (message.data.services) { state.health = { ...state.health, services: message.data.services }; const notifications = message.data.services.notifications; if (state.settings && notifications) { state.settings.alertsEnabled = notifications.alertsEnabled; state.settings.alertMinEdge = notifications.minAlertEdge; state.settings.alertVerifiedEnabled = notifications.verifiedAlertsEnabled; state.settings.alertTestCandidatesEnabled = notifications.testCandidateAlertsEnabled; if (Array.isArray(notifications.alertBookmakers)) state.settings.alertBookmakers = notifications.alertBookmakers; if (Array.isArray(notifications.alertDisciplines)) state.settings.alertDisciplines = notifications.alertDisciplines; if (Array.isArray(notifications.alertPhases)) state.settings.alertPhases = notifications.alertPhases; } if (state.settings && message.data.services.fx) state.settings.fx = message.data.services.fx; renderProviders(); renderFx(); renderSettingsActions(); populateSettings(); renderActivity(); }
      renderRealtimeClock();
    }
    if (message.type === 'opportunities') { const browserReceivedAt = Date.now(); const previous = [...state.opportunities]; if (!acceptSnapshot(state, message.data)) return; trackExecutableTransitions(state.opportunities); recordOpportunityActivity(state.opportunities, previous.length === 0 && state.opportunityStates.size === 0); renderStats(); renderCards(); renderDiagnostics(); renderQuality(); renderActivity(); renderRealtimeClock(); scheduleFunnelRefresh(); recordBrowserTiming(message.data, browserReceivedAt, Date.now()); }
    if (message.type === 'executions') { state.executions = message.data; renderHistory(); }
    if (message.type === 'paper-stats') { state.stats = message.data; renderStats(); }
  });
}

function recordBrowserTiming(snapshot, browserReceivedAt, browserRenderedAt) {
  const item = Array.isArray(snapshot?.opportunities) ? snapshot.opportunities[0] : null;
  if (!item) return;
  const toFinite = (value) => value === null || value === undefined || value === '' ? null : Number(value);
  const sourceTimestamp = toFinite(item.sourceTimestamps?.bookmaker ?? item.observedTimestamps?.bookmaker);
  const bookmakerReceivedAt = toFinite(item.receivedTimestamps?.bookmaker);
  const publicationAt = toFinite(snapshot.generatedAt);
  if (![sourceTimestamp, bookmakerReceivedAt, publicationAt].every(Number.isFinite)) return;
  void fetch('/api/diagnostics/browser-timing', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ opportunityId: item.id, sourceTimestamp, bookmakerReceivedAt, publicationAt, browserReceivedAt, browserRenderedAt, recordedAt: browserRenderedAt }) }).catch(() => {});
}

function scheduleFunnelRefresh() {
  if (funnelRefreshTimer) return;
  funnelRefreshTimer = setTimeout(async () => { funnelRefreshTimer = null; try { state.funnel = await api('/api/diagnostics/funnel'); renderDiagnostics(); } catch { /* Non-critical diagnostic endpoint. */ } }, 1000);
}

function renderRealtimeClock() {
  const clock = $('#clock-at');
  if (clock) {
    clock.textContent = new Date().toLocaleTimeString('ru-RU');
  }

  const updated = $('#updated-at');
  if (updated) {
    updated.textContent = state.lastDataAt
      ? formatClock(state.lastDataAt)
      : '—';
  }
}

function renderRoute() {
  const raw = location.hash.replace('#', '').toLowerCase(); const route = ['history', 'diagnostics'].includes(raw) ? raw : 'live';
  document.querySelectorAll('[data-view]').forEach((view) => view.classList.toggle('active', view.dataset.view === route)); document.querySelectorAll('[data-view-link]').forEach((link) => link.classList.toggle('active', link.dataset.viewLink === route));
}

function bindFilterControls() {
  const bindings = { '#filter-discipline': 'discipline', '#filter-phase': 'phase', '#filter-bookmaker': 'bookmaker', '#filter-max-age': 'maxAge', '#filter-state': 'state', '#filter-extreme': 'extreme', '#sort-by': 'sort' };
  for (const [selector, key] of Object.entries(bindings)) $(selector).addEventListener('change', (event) => { state.filters[key] = event.target.type === 'checkbox' ? event.target.checked : event.target.type === 'number' ? Number(event.target.value) : event.target.value; storeFilters(); renderCards(); });
  $('#filter-min-roi').addEventListener('change', () => updateRawEdgeFromControl());
  $('#reset-filters').addEventListener('click', () => { state.filters = { ...defaultFilters }; storeFilters(); applyFiltersToControls(); renderCards(); });
}

function applyFiltersToControls() {
  const values = { '#filter-discipline': state.filters.discipline, '#filter-phase': state.filters.phase, '#filter-bookmaker': state.filters.bookmaker, '#filter-min-roi': state.filters.minRoi, '#filter-max-age': state.filters.maxAge, '#filter-state': state.filters.state, '#filter-extreme': state.filters.extreme, '#sort-by': state.filters.sort };
  for (const [selector, value] of Object.entries(values)) { const node = $(selector); if (!node) continue; if (node.type === 'checkbox') node.checked = Boolean(value); else node.value = value; }
}

async function updateRawEdgeFromControl() {
  const value = Number($('#filter-min-roi').value) / 100;
  if (!Number.isFinite(value) || value < 0) return;
  try { state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ minOpportunityEdge: value }) }); syncRawEdgeSetting(state.settings.minOpportunityEdge); render(); showToast('Raw edge setting synchronized.'); }
  catch (error) { showToast(error.message, true); syncRawEdgeSetting(state.settings?.minOpportunityEdge ?? DEFAULT_MIN_OPPORTUNITY_EDGE); }
}

function loadStoredFilters() { try { return { ...defaultFilters, ...JSON.parse(localStorage.getItem(FILTER_KEY) ?? '{}') }; } catch { return { ...defaultFilters }; } }
function storeFilters() { localStorage.setItem(FILTER_KEY, JSON.stringify(state.filters)); }
function cardState(item) { if (item.status === 'EXECUTABLE') return 'CONFIRMED'; if (item.status === 'UNVERIFIED_MAPPING') return 'VERIFYING'; if (item.status === 'STALE') return 'STALE'; if (['INVALID', 'BLOCKED', 'SUSPICIOUS'].includes(item.status)) return 'REJECTED'; return 'DETECTED'; }
function normalizeDiscipline(value) { const normalized = String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, ''); if (normalized.includes('dota')) return 'dota2'; if (normalized.includes('counter') || normalized.includes('cs2') || normalized === 'csgo') return 'cs2'; return normalized || 'unknown'; }
function disciplineLabel(value) { return ({ cs2: 'CS2', dota2: 'DOTA 2', unknown: 'ESPORTS' })[value] ?? String(value).toUpperCase(); }
function normalizePhase(value, startsAt) { const normalized = String(value ?? '').toLowerCase(); if (normalized === 'live' || normalized === 'prematch') return normalized; return Date.parse(startsAt) <= Date.now() ? 'live' : 'prematch'; }
function guaranteedRoi(item) { const direct = Number(item.executableGuaranteedRoiPct); return Number.isFinite(direct) ? direct : Number(item.executableEdge) * 100; }
function displayRoi(item) { return cardState(item) === 'CONFIRMED' ? guaranteedRoi(item) : Number(item.rawArbRoiPct); }
function guaranteedProfit(item) { const direct = Number(item.executableGuaranteedProfit ?? item.potentialProfitRub); return Number.isFinite(direct) ? direct : -Infinity; }
function liquidityLabel(item) { const value = Number(item.availableLiquidityUsdc); return Number.isFinite(value) ? `${decimal.format(value)} USDC` : 'unknown'; }
function serviceConnected(service, sourcePattern) { return (service.sources ?? [service]).some((source) => source.connected && String(source.source ?? '').includes(sourcePattern)); }
function funnelLabel(key) { return ({ bookmakerEventsFetched: 'Bookmaker events fetched', bookmakerQuotesFetched: 'Bookmaker quotes fetched', bookmakerQuoteCandidates: 'Quote candidates', bookmakerQuotesFresh: 'Fresh bookmaker quotes', bookmakerQuotesStale: 'Stale bookmaker quotes', polymarketBooksFresh: 'Fresh Polymarket books', polymarketBooksStale: 'Stale Polymarket books', matchedPairsFreshBookmaker: 'Matched pairs · fresh bookmaker leg', matchedPairsFreshPolymarket: 'Matched pairs · fresh Polymarket leg', matchedPairsFreshBoth: 'Matched pairs · BOTH legs fresh', polymarketEventsFetched: 'Polymarket events fetched', eventCandidatePairs: 'Comparison attempts', eventsMatched: 'Events matched', marketCandidates: 'Market candidates', marketsMatched: 'Markets matched', theoreticalOnlyOpportunities: 'Blocked / theoretical candidates', positiveOpportunities: 'Positive candidates', executableOpportunities: 'Verified opportunities', telegramEligible: 'Telegram eligible' })[key] ?? key.replace(/([A-Z])/g, ' $1').toLowerCase(); }
function numberOrDash(value) { const number = finiteWatchNumber(value); return number === null ? '—' : decimal.format(number); }
function moneyOrDash(value) { return Number.isFinite(value) ? rub.format(value) : '—'; }
function signedRub(value) { return `${value >= 0 ? '+' : ''}${rub.format(value)}`; }
function formatAge(value) { const number = finiteWatchNumber(value); return number === null ? '—' : number < 1000 ? `${Math.round(number)} ms` : `${(number / 1000).toFixed(1)} s`; }
function formatDuration(value) { const ms = finiteWatchNumber(value); if (ms === null) return '—'; if (ms < 1000) return `${Math.round(ms)} ms`; if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`; return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`; }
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
$('#reset-paper-stats').addEventListener('click', resetPaperStats);
$('#telegram-test').addEventListener('click', sendTelegramTest);
$('#confirm-execution').addEventListener('click', confirmExecution);
$('#workspace-save-controls').addEventListener('click', saveWorkspaceControls);

applyFiltersToControls(); renderRoute(); renderNotificationButton(); renderRealtimeClock(); connectWebSocket(); await load();
