const state = { opportunities: [], executions: [], settings: null, stats: null, plan: null, socket: null };
const $ = (selector) => document.querySelector(selector);
const rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 });
const percent = (value) => `${value >= 0 ? '+' : ''}${(value * 100).toFixed(2)}%`;

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { 'Content-Type': 'application/json', ...options.headers }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message ?? body.error ?? 'Request failed');
  return body;
}

async function load() {
  try {
    const [opportunities, settings, history] = await Promise.all([api('/api/opportunities'), api('/api/settings'), api('/api/history')]);
    state.opportunities = opportunities.opportunities;
    state.stats = opportunities.stats;
    state.settings = settings;
    state.executions = history;
    render();
  } catch (error) {
    showToast(`Не удалось загрузить данные: ${error.message}`, true);
  }
}

function render() {
  renderStats();
  renderCards();
  renderHistory();
  populateSettings();
}

function renderStats() {
  const stats = state.stats ?? { opportunities: 0, executable: 0, paperPnlRub: 0 };
  $('#bank-value').textContent = rub.format(state.settings?.bankRub ?? 0);
  $('#opportunity-count').textContent = stats.opportunities;
  $('#executable-count').textContent = stats.executable;
  $('#paper-pnl').textContent = signedRub(stats.paperPnlRub);
  const sample = state.opportunities[0];
  $('#latency-value').textContent = sample ? `LATENCY ${Math.round(sample.latencyMs)}ms` : 'LATENCY —';
}

function renderCards() {
  const onlyExecutable = $('#only-executable').checked;
  const sort = $('#sort-by').value;
  let rows = [...state.opportunities];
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
  const emptyMessage = onlyExecutable
    ? 'Сейчас нет свежих EXECUTABLE-возможностей. Выключите «Только executable», чтобы увидеть VERIFIED и STALE карточки.'
    : 'Активных сопоставлений сейчас нет. Дождитесь обновления источников или измените настройки фильтров.';
  $('#opportunities').innerHTML = rows.length ? rows.map(cardTemplate).join('') : `<div class="empty-cards">${emptyMessage}</div>`;
  document.querySelectorAll('[data-action="execute"]').forEach((button) => button.addEventListener('click', () => prepare(button.dataset.id)));
  document.querySelectorAll('[data-action="bookmaker"]').forEach((button) => button.addEventListener('click', () => openBookmaker(button.dataset.id)));
}

function cardTemplate(item) {
  const executable = item.status === 'EXECUTABLE';
  return `<article class="opportunity-card ${executable ? 'executable' : ''}">
    <div class="card-head"><span class="sport">${escapeHtml(item.sport)} · ${escapeHtml(item.league)}</span><div class="card-badges"><span class="lifecycle ${escapeHtml(item.lifecycleStatus)}">${escapeHtml(item.lifecycleStatus)}</span><span class="status ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></div></div>
    <div class="match-line"><b>${escapeHtml(item.homeTeam)}</b><span>vs</span><b>${escapeHtml(item.awayTeam)}</b></div>
    <div class="leg-row"><div><small>${escapeHtml(item.bookmaker.name)}</small><b>${escapeHtml(item.bookmaker.outcome)}</b></div><b class="leg-price">@ ${decimal.format(item.bookmaker.odds)}</b></div>
    <div class="leg-row"><div><small>POLYMARKET · YES</small><b>Buy shares</b></div><b class="leg-price">${item.bestAsk ? decimal.format(item.bestAsk) : '—'}</b></div>
    <div class="edge-panel"><div class="edge-box"><small>THEORETICAL EDGE</small><strong>${item.theoreticalEdge == null ? '—' : percent(item.theoreticalEdge)}</strong></div><div class="edge-box primary"><small>EXECUTABLE EDGE</small><strong>${item.executableEdge == null ? '—' : percent(item.executableEdge)}</strong></div></div>
    <div class="stake-row"><div><small>BETBOOM STAKE</small><b>${item.bookmakerStakeRub ? rub.format(item.bookmakerStakeRub) : '—'}</b></div><div><small>POLYMARKET</small><b>${item.polymarketCostUsdc ? `${decimal.format(item.polymarketCostUsdc)} USDC` : '—'}</b></div></div>
    <div class="stake-row"><div><small>POTENTIAL PROFIT</small><b class="${item.potentialProfitRub >= 0 ? 'pnl' : ''}">${item.potentialProfitRub == null ? '—' : signedRub(item.potentialProfitRub)}</b></div><div><small>MAX EXECUTABLE</small><b>${item.maxExecutableRub ? rub.format(item.maxExecutableRub) : '—'}</b></div></div>
    <div class="detail-grid"><div><small>VWAP</small><b>${item.vwap ? decimal.format(item.vwap) : '—'}</b></div><div><small>SLIPPAGE</small><b>${item.slippage == null ? '—' : decimal.format(item.slippage)}</b></div><div><small>LIQUIDITY</small><b>${item.availableLiquidityUsdc ? `$${decimal.format(item.availableLiquidityUsdc)}` : '—'}</b></div><div><small>QUOTE AGE</small><b>${item.quoteAgeMs == null ? '—' : `${Math.round(item.quoteAgeMs)} ms`}</b></div><div><small>LATENCY</small><b>${item.latencyMs == null ? '—' : `${Math.round(item.latencyMs)} ms`}</b></div><div><small>FEES</small><b>${item.feesRub == null ? '—' : rub.format(item.feesRub)}</b></div><div><small>LIFETIME</small><b>${formatDuration(item.lifetimeMs)}</b></div><div><small>EXECUTABLE TIME</small><b>${formatDuration(item.executableLifetimeMs)}</b></div><div><small>PEAK EDGE</small><b>${item.peakEdge == null ? '—' : percent(item.peakEdge)}</b></div></div>
    ${item.reason ? `<div class="card-reason">${escapeHtml(item.reason)}</div>` : ''}
    <div class="card-actions"><button class="execute-button" data-action="execute" data-id="${escapeHtml(item.id)}" ${executable ? '' : 'disabled'}>ПОДГОТОВИТЬ</button><button class="link-button" data-action="bookmaker" data-id="${escapeHtml(item.id)}">ОТКРЫТЬ БУКМЕКЕРА</button></div>
  </article>`;
}

function renderHistory() {
  const rows = state.executions;
  $('#history-body').innerHTML = rows.length ? rows.map((item) => `<tr><td>${escapeHtml(item.id)}</td><td>${escapeHtml(item.opportunityId)}</td><td><span class="status ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></td><td>${rub.format(item.plannedAmountRub ?? 0)}</td><td>${item.filledAmountRub ? rub.format(item.filledAmountRub) : '—'}</td><td class="${item.realizedPnlRub != null ? 'pnl' : ''}">${item.realizedPnlRub != null ? signedRub(item.realizedPnlRub) : '—'}</td></tr>`).join('') : '<tr><td colspan="6" class="empty-state">Исполнений пока нет.</td></tr>';
}

async function prepare(opportunityId) {
  try {
    const plan = await api('/api/execution/prepare', { method: 'POST', body: JSON.stringify({ opportunityId }) });
    state.plan = plan;
    $('#plan-title').textContent = `Plan ${plan.id} · ${plan.paperMode ? 'PAPER' : 'LIVE'}`;
    $('#plan-content').innerHTML = `<div class="plan-grid"><div><small>BETBOOM</small><b>${escapeHtml(plan.bookmaker.outcome)} @ ${decimal.format(plan.bookmaker.odds)}</b><b>${rub.format(plan.bookmaker.stakeRub)}</b></div><div><small>POLYMARKET</small><b>YES · VWAP ${decimal.format(plan.polymarket.vwap)}</b><b>${decimal.format(plan.polymarket.stakeUsdc)} USDC</b></div><div><small>EXECUTABLE EDGE</small><b class="pnl">${percent(plan.executableEdge)}</b></div><div><small>EXPECTED PROFIT</small><b class="pnl">${signedRub(plan.expectedProfitRub)}</b></div></div><p class="plan-note">На CONFIRM сервер снова получает котировки и стакан, пересчитывает VWAP/лимиты и отменит план, если возможность исчезла. Ожидаемый partial fill в paper mode будет показан отдельно.</p>`;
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
    showToast(result.status === 'PARTIALLY_FILLED' ? 'Paper order частично заполнен; отслеживаю остаток.' : `Execution: ${result.status}`);
    await refreshHistory();
  } catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; button.textContent = 'CONFIRM PAPER EXECUTION'; }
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
    field.value = key === 'minExecutableEdge' ? value * 100 : value;
  }
}

async function saveSettings(event) {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const payload = Object.fromEntries(form.entries());
  payload.minExecutableEdge = Number(payload.minExecutableEdge) / 100;
  try {
    state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
    render();
    $('#settings-panel').classList.remove('open');
    showToast('Настройки применены к следующему расчёту.');
  } catch (error) { showToast(error.message, true); }
}

function connectWebSocket() {
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${protocol}://${location.host}/ws/opportunities`);
  state.socket = socket;
  socket.addEventListener('open', () => { $('#connection-label').textContent = 'Connected'; });
  socket.addEventListener('close', () => { $('#connection-label').textContent = 'Reconnecting…'; window.setTimeout(connectWebSocket, 1500); });
  socket.addEventListener('error', () => socket.close());
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.type === 'opportunities') {
      state.opportunities = message.data.opportunities;
      state.stats = message.data.stats;
      $('#updated-at').textContent = new Date(message.data.generatedAt).toLocaleTimeString('ru-RU');
      renderStats(); renderCards();
    }
    if (message.type === 'executions') { state.executions = message.data; renderHistory(); }
  });
}

function signedRub(value) { return `${value >= 0 ? '+' : ''}${rub.format(value)}`; }
function formatDuration(value) {
  if (!Number.isFinite(value)) return '—';
  if (value < 1_000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(1)} s`;
  return `${Math.floor(value / 60_000)}m ${Math.floor((value % 60_000) / 1_000)}s`;
}
function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;' }[char])); }
let toastTimer;
function showToast(message, error = false) { const toast = $('#toast'); toast.textContent = message; toast.className = `toast show${error ? ' error' : ''}`; clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast.className = 'toast'; }, 4_000); }

$('#only-executable').addEventListener('change', renderCards);
$('#sort-by').addEventListener('change', renderCards);
$('#refresh-button').addEventListener('click', load);
$('#open-settings').addEventListener('click', () => $('#settings-panel').classList.add('open'));
$('#filter-settings').addEventListener('click', () => $('#settings-panel').classList.add('open'));
$('#close-settings').addEventListener('click', () => $('#settings-panel').classList.remove('open'));
$('#settings-form').addEventListener('submit', saveSettings);
$('#confirm-execution').addEventListener('click', confirmExecution);

await load();
connectWebSocket();
