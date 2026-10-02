import { renderOpportunityCard } from './opportunity-card.js';
import { acquireReceiverLock } from './receiver_lock.js';
import { matchesAlertFilters, KNOWN_BOOKMAKERS, KNOWN_DISCIPLINES, KNOWN_PHASES, getDisciplineLabel, getBookmakerLabel } from '../utils/alert-filters.js';

const TELEGRAM_API = 'https://api.telegram.org';
export const TelegramAlertType = Object.freeze({ VERIFIED: 'VERIFIED_ARBITRAGE', TEST: 'TEST_CANDIDATE' });
export function parseTelegramOdds(value) { const odds = Number(String(value ?? '').trim().replace(',', '.')); return odds > 1 && odds < 100 ? odds : null; }

export function candidateIdentity(item) {
  const event = item.eventId ?? `${item.homeTeam ?? ''}|${item.awayTeam ?? ''}`;
  const market = item.marketId ?? item.marketType ?? 'winner';
  return [event, market, item.bookmaker?.name, item.bookmaker?.outcome, item.polymarket?.outcome].map((value) => String(value ?? '').trim().toLowerCase()).join('|');
}

export function formatTelegramOpportunity(item, type, now = Date.now()) {
  const rawRoi = Number(item.rawArbRoiPct);
  const guaranteedRoi = Number(item.executableGuaranteedRoiPct);
  const bookmakerAge = quoteAge(now, item.observedTimestamps?.bookmaker);
  const polymarketAge = quoteAge(now, item.observedTimestamps?.polymarket);
  const liquidity = Number(item.availableLiquidityUsdc);
  const bookmakerStake = Number(item.bookmakerStakeRub);
  const polymarketStake = Number(item.polymarketCostUsdc);
  const polymarketPrice = Number(item.bestAsk ?? item.vwap);
  const verified = type === TelegramAlertType.VERIFIED;
  return [
    `${item.sourceMode === 'mock' ? '[DEMO] ' : ''}${verified ? '✅ ArbPulse — VERIFIED ARBITRAGE' : '🧪 ArbPulse — TEST CANDIDATE'}`,
    '',
    `${String(item.discipline ?? item.sport ?? 'ESPORTS').toUpperCase()} · ${String(item.phase ?? '').toUpperCase() || 'UNKNOWN'}`,
    '',
    `${item.homeTeam ?? '—'} — ${item.awayTeam ?? '—'}`,
    '',
    `Bookmaker: ${item.bookmaker?.name ?? '—'}`,
    `Selection: ${item.bookmaker?.outcome ?? 'N/A'} @ ${finite(item.bookmaker?.odds)}`,
    `Bookmaker stake: ${Number.isFinite(bookmakerStake) ? `${Math.round(bookmakerStake).toLocaleString('ru-RU')} ₽` : 'N/A'}`,
    `Polymarket: ${item.polymarket?.outcome ?? 'N/A'} @ ${finite(polymarketPrice)}`,
    `Polymarket stake: ${Number.isFinite(polymarketStake) ? `$${polymarketStake.toFixed(2)}` : 'N/A'}`,
    `Market: ${item.marketType ?? 'Match Winner'}`,
    '',
    `Raw ROI: ${Number.isFinite(rawRoi) ? `${rawRoi >= 0 ? '+' : ''}${rawRoi.toFixed(2)}%` : 'unavailable'}`,
    `Guaranteed ROI: ${verified && Number.isFinite(guaranteedRoi) ? `${guaranteedRoi >= 0 ? '+' : ''}${guaranteedRoi.toFixed(2)}%` : 'UNVERIFIED'}`,
    '',
    `Bookmaker quote age: ${bookmakerAge}`,
    `Polymarket book age: ${polymarketAge}`,
    `Liquidity: ${Number.isFinite(liquidity) ? `$${liquidity.toFixed(2)}` : 'unavailable'}`,
    `Candidate lifetime: ${duration(verified ? item.lifetimeMs : item.currentLifetimeMs)}`,
    '',
    `Status: ${verified ? '✅ EXECUTABLE' : 'BLOCKED / MONITORING'}`,
    '',
    `ACTIONABLE: ${verified ? 'YES' : 'NO'}`,
    ...(!verified
      ? [`BLOCKED: ${item.status ?? 'BLOCKED'}`, '', 'Reason:', item.reason ?? item.blockReason ?? 'Candidate did not pass all execution safety checks.']
      : []),
    '',
    'PAPER MODE'
  ].join('\n');
}

function previewOpportunity(now = Date.now()) {
  return {
    id: 'DEMO-TELEGRAM-CARD', sourceMode: 'mock', sport: 'CS2',
    homeTeam: 'ENCE', awayTeam: 'Kamui', executableEdge: 0.0326,
    potentialProfitRub: 589, deployedRub: 18_071,
    bookmakerStakeRub: 6_400, polymarketCostUsdc: 137.3, vwap: 0.487,
    bookmaker: { name: 'BetBoom', outcome: 'ENCE', odds: 2.82, url: '' },
    polymarket: { outcome: 'Kamui' },
    observedTimestamps: { bookmaker: now, polymarket: now }
  };
}

export class TelegramNotifier {
  constructor({ token = '', chatId = '', baseUrl = 'http://localhost:8787', cooldownMs = 60_000, reappearanceTtlMs = 5 * 60_000, roiChangeThreshold = 0.01, fetchImpl = fetch, statusProvider = null, cardRenderer = renderOpportunityCard, alertsEnabled = true, hardDisabled = false, verifiedAlertsEnabled = true, testCandidateAlertsEnabled = true, minAlertEdge = 0.02, alertBookmakers = [], alertDisciplines = [], alertPhases = [], onAlertPreferencesChange = null, onAlertEvent = null, onCalibrationVerify = null, receiverLockFile = 'data/telegram-inbound.lock', runtimePort = null } = {}) {
    this.token = token;
    this.chatId = chatId;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.cooldownMs = Math.max(60_000, Number(cooldownMs) || 60_000);
    this.reappearanceTtlMs = Math.max(60_000, Number(reappearanceTtlMs) || 5 * 60_000);
    this.roiChangeThreshold = Math.max(0, Number(roiChangeThreshold) || 0.01);
    this.fetchImpl = fetchImpl;
    this.statusProvider = statusProvider;
    process.once('exit', () => this.receiverLock?.release?.());
    this.cardRenderer = cardRenderer;
    this.hardDisabled = hardDisabled === true;
    this.alertsEnabled = !this.hardDisabled && alertsEnabled !== false;
    this.verifiedAlertsEnabled = verifiedAlertsEnabled !== false;
    this.testCandidateAlertsEnabled = testCandidateAlertsEnabled !== false;
    this.minAlertEdge = Math.max(0, Math.min(0.5, Number(minAlertEdge) || 0));
    this.alertBookmakers = Array.isArray(alertBookmakers) ? alertBookmakers : [];
    this.alertDisciplines = Array.isArray(alertDisciplines) ? alertDisciplines : [];
    this.alertPhases = Array.isArray(alertPhases) ? alertPhases : [];
    this.onAlertPreferencesChange = onAlertPreferencesChange;
    this.onAlertEvent = onAlertEvent;
    this.onCalibrationVerify = onCalibrationVerify;
    this.pendingCalibration = new Map();
    this.receiverLockFile = receiverLockFile; this.runtimePort = runtimePort; this.receiverLock = null; this.receiverLockStatus = 'DISABLED';
    this.candidateState = new Map();
    this.inFlight = false;
    this.lastAttemptAt = null;
    this.lastSuccessAt = null;
    this.lastError = null;
    this.nextRetryAt = 0;
    this.commandPolling = false;
    this.commandOffset = null;
    this.lastCommandAt = null;
    this.commandError = null;
    this.lastDeliveryMode = null;
    this.lastMediaError = null;
    this.commandsConfigured = false;
    this.commandsError = null;
  }

  isConfigured() {
    return Boolean(this.token && this.chatId);
  }

  async notifyOpportunities(opportunities, now = Date.now(), { maxQuoteAgeMs = 15_000 } = {}) {
    if (this.hardDisabled || !this.isConfigured() || !this.alertsEnabled || this.inFlight || now < this.nextRetryAt) return [];
    const candidates = [];
    const currentlyVisible = new Set();
    for (const item of opportunities) {
      const key = candidateIdentity(item);
      if (item.lifecycleStatus === 'DISAPPEARED' || item.status === 'STALE') continue;
      currentlyVisible.add(key);
      const alertType = item.status === 'EXECUTABLE' ? TelegramAlertType.VERIFIED
        : ['UNVERIFIED_MAPPING', 'BLOCKED', 'SUSPICIOUS', 'THEORETICAL', 'VERIFIED'].includes(item.status) ? TelegramAlertType.TEST : null;
      if (!alertType || (alertType === TelegramAlertType.VERIFIED ? !this.verifiedAlertsEnabled : !this.testCandidateAlertsEnabled)) continue;
      const observed = [item.observedTimestamps?.bookmaker, item.observedTimestamps?.polymarket];
      const metric = alertType === TelegramAlertType.VERIFIED
        ? normalizedGuaranteedRoi(item)
        : normalizedRawRoi(item);
      if (!(metric >= this.minAlertEdge)
        || !observed.every((value) => Number.isFinite(value) && value > 0 && value <= now && now - value <= maxQuoteAgeMs)
        || !matchesAlertFilters(item, { bookmakers: this.alertBookmakers, disciplines: this.alertDisciplines, phases: this.alertPhases })) continue;
      const previous = this.candidateState.get(key);
      const statusChanged = Boolean(previous?.type && previous.type !== alertType);
      const reappeared = Boolean(previous?.missingSince && now - previous.missingSince >= this.reappearanceTtlMs);
      const cooledDown = !previous?.sentAt || now - previous.sentAt >= this.cooldownMs;
      const roiChanged = !Number.isFinite(previous?.metric) || Math.abs(metric - previous.metric) >= this.roiChangeThreshold;
      if (!previous?.sentAt || statusChanged || (cooledDown && (roiChanged || reappeared))) candidates.push({ item, key, alertType, metric });
      else this.candidateState.set(key, { ...previous, missingSince: null, lastSeenAt: now });
    }
    for (const [key, value] of this.candidateState) {
      if (!currentlyVisible.has(key) && !value.missingSince) this.candidateState.set(key, { ...value, missingSince: now });
    }
    if (!candidates.length) return [];
    this.inFlight = true;
    const sent = [];
    try {
      for (const { item, key, alertType, metric } of candidates) {
        let sendItem = item;
        let signalId = null;
        if (this.onAlertEvent) {
          try { signalId = await this.onAlertEvent({ event: 'attempt', item, alertType, at: now }); } catch {}
          if (signalId) sendItem = { ...item, calibrationSignalId: signalId };
        }
        await this.send(sendItem, alertType, now);
        if (signalId && this.onAlertEvent) { try { await this.onAlertEvent({ event: 'sent', item: sendItem, alertType, signalId, at: now }); } catch {} }
        this.candidateState.set(key, { sentAt: now, lastSeenAt: now, missingSince: null, metric, type: alertType });
        sent.push(item.id);
      }
      this.lastSuccessAt = Date.now();
      this.lastError = null;
      return sent;
    } catch (error) {
      this.lastError = String(error?.message ?? error).split(this.token).join('[redacted]').slice(0, 500);
      this.nextRetryAt = now + Math.max(30_000, error.retryAfterMs ?? 0);
      return sent;
    } finally {
      this.inFlight = false;
    }
  }

  async notifyExecutables(opportunities, now = Date.now(), options = {}) {
    return this.notifyOpportunities(opportunities, now, options);
  }

  async send(item, alertType = TelegramAlertType.VERIFIED, now = Date.now()) {
    this.lastAttemptAt = Date.now();
    const cardRenderStartedAt = Date.now();
    const text = formatTelegramOpportunity(item, alertType, now);
    const buttons = [];
    if (/^https:\/\//i.test(item.bookmaker.url ?? '')) buttons.push([{ text: `Открыть ${item.bookmaker.name}`, url: item.bookmaker.url }]);
    if (item.calibrationSignalId) buttons.push([{ text: 'ПРОВЕРИТЬ КЭФ', callback_data: `calibration:verify:${item.calibrationSignalId}` }, { text: 'ОТМЕНА', callback_data: 'calibration:cancel' }]);
    if (item.calibrationSignalId && /^https:\/\//i.test(this.baseUrl) && !/localhost|127\.0\.0\.1/i.test(this.baseUrl)) buttons.push([{ text: 'Проверить в браузере', url: `${this.baseUrl}/verify/${encodeURIComponent(item.calibrationSignalId)}` }]);
    if (/^https:\/\//i.test(this.baseUrl)) buttons.push([{ text: 'Открыть в ArbPulse', url: `${this.baseUrl}/#live` }]);
    const replyMarkup = buttons.length ? { inline_keyboard: buttons } : null;
    try {
      const rendered = await this.cardRenderer(item, { alertType, now });
      const cardRenderedAt = Date.now();
      const form = new FormData();
      form.set('chat_id', this.chatId);
      form.set('caption', text);
      form.set('photo', new Blob([rendered], { type: 'image/png' }), `arbpulse-${item.id ?? 'opportunity'}.png`);
      if (replyMarkup) form.set('reply_markup', JSON.stringify(replyMarkup));
      const telegramSendStartedAt = Date.now();
      const response = await this.fetchImpl(`${TELEGRAM_API}/bot${this.token}/sendPhoto`, {
        method: 'POST', body: form, signal: AbortSignal.timeout(15_000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok === false) {
        const error = new Error(`Telegram photo failed: ${payload.description ?? `HTTP ${response.status}`}`);
        error.retryAfterMs = Math.max(0, Number(payload.parameters?.retry_after) || 0) * 1_000;
        throw error;
      }
      this.lastDeliveryMode = 'photo';
      this.lastMediaError = null;
      if (this.onAlertEvent) { try { await this.onAlertEvent({ event: 'delivery', item, alertType, signalId: item.calibrationSignalId ?? null, at: Date.now(), timing: { cardRenderStartedAt, cardRenderedAt, telegramSendStartedAt, telegramSendFinishedAt: Date.now(), deliveryMode: 'photo' } }); } catch {} }
      return payload.result;
    } catch (error) {
      this.lastDeliveryMode = 'text-fallback';
      this.lastMediaError = String(error?.message ?? error).split(this.token).join('[redacted]').slice(0, 500);
    }
    const body = { chat_id: this.chatId, text, disable_web_page_preview: true };
    if (replyMarkup) body.reply_markup = replyMarkup;
    const telegramSendStartedAt = Date.now();
    try {
      const response = await this.fetchImpl(`${TELEGRAM_API}/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok === false) {
        const error = new Error(`Telegram notification failed: ${payload.description ?? `HTTP ${response.status}`}`);
        error.retryAfterMs = Math.max(0, Number(payload.parameters?.retry_after) || 0) * 1_000;
        throw error;
      }
      if (this.onAlertEvent) { try { await this.onAlertEvent({ event: 'delivery', item, alertType, signalId: item.calibrationSignalId ?? null, at: Date.now(), timing: { cardRenderStartedAt, cardRenderedAt: null, telegramSendStartedAt, telegramSendFinishedAt: Date.now(), deliveryMode: 'text-fallback' } }); } catch {} }
      return payload.result;
    } catch (error) {
      if (this.onAlertEvent) { try { await this.onAlertEvent({ event: 'failed', item, alertType, signalId: item.calibrationSignalId ?? null, at: Date.now(), error: String(error?.message ?? error), timing: { cardRenderStartedAt, telegramSendStartedAt, telegramSendFinishedAt: Date.now(), deliveryMode: 'text-fallback' } }); } catch {} }
      throw error;
    }
  }

  async sendConnectionTest() {
    if (this.hardDisabled) throw new Error('Telegram is hard-disabled by environment.');
    if (!this.isConfigured()) throw new Error('Telegram is not configured.');
    return this.sendText('🧪 ArbPulse\nTelegram connection test\nPAPER MODE');
  }

  startCommandPolling(statusProvider = this.statusProvider) {
    if (this.hardDisabled || !this.isConfigured() || this.commandPolling) return false;
    this.receiverLock = acquireReceiverLock({ file: this.receiverLockFile, runtimePort: this.runtimePort });
    this.receiverLockStatus = this.receiverLock.status;
    if (!this.receiverLock.acquired) { this.commandError = `Receiver already owned by PID ${this.receiverLock.owner?.pid ?? 'unknown'}`; console.warn(`TELEGRAM INBOUND DISABLED: ${this.commandError}`); return false; }
    this.statusProvider = statusProvider;
    this.commandPolling = true;
    void this.configureCommands();
    void this.pollCommands();
    return true;
  }

  async configureCommands() {
    try {
      const response = await this.fetchImpl(`${TELEGRAM_API}/bot${this.token}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commands: [
          { command: 'status', description: 'Состояние ArbPulse и источников' },
          { command: 'alerts', description: 'Настроить уведомления о вилках' },
          { command: 'preview', description: 'Показать пример карточки вилки' },
          { command: 'test', description: 'Проверить связь с ботом' },
          { command: 'help', description: 'Список команд' }
        ] }),
        signal: AbortSignal.timeout(10_000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok === false) throw new Error(payload.description ?? `HTTP ${response.status}`);
      this.commandsConfigured = true;
      this.commandsError = null;
      return true;
    } catch (error) {
      this.commandsConfigured = false;
      this.commandsError = String(error?.message ?? error).split(this.token).join('[redacted]').slice(0, 500);
      return false;
    }
  }

  stopCommandPolling() {
    this.commandPolling = false;
    this.receiverLock?.release?.(); this.receiverLock = null; this.receiverLockStatus = 'DISABLED';
  }

  async pollCommands() {
    while (this.commandPolling) {
      try {
        const url = new URL(`${TELEGRAM_API}/bot${this.token}/getUpdates`);
        url.searchParams.set('timeout', '20');
        url.searchParams.set('allowed_updates', JSON.stringify(['message', 'callback_query']));
        if (this.commandOffset !== null) url.searchParams.set('offset', String(this.commandOffset));
        const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(25_000) });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload.ok === false) throw new Error(payload.description ?? `HTTP ${response.status}`);
        for (const update of Array.isArray(payload.result) ? payload.result : []) {
          this.commandOffset = Math.max(this.commandOffset ?? 0, Number(update.update_id) + 1);
          await this.handleUpdate(update);
        }
        this.commandError = null;
      } catch (error) {
        this.commandError = String(error?.message ?? error).split(this.token).join('[redacted]').slice(0, 500);
        if (this.commandPolling) await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    }
  }

  async handleUpdate(update) {
    if (update?.callback_query) return this.handleCallbackQuery(update.callback_query);
    const message = update?.message;
    if (!message?.text || String(message.chat?.id) !== String(this.chatId) || message.chat?.type !== 'private') return false;
    const chatKey = String(message.chat.id);
    if (this.pendingCalibration.has(chatKey)) {
      const input = String(message.text).trim();
      if (input.toLowerCase() === '/cancel') { this.pendingCalibration.delete(chatKey); await this.sendText('Проверка отменена.'); return true; }
      const odds = parseTelegramOdds(input);
      if (odds == null) { await this.sendText('Введите только коэффициент больше 1, например 1.18, или /cancel.'); return true; }
      const pending = this.pendingCalibration.get(chatKey); this.pendingCalibration.delete(chatKey);
      const result = await this.onCalibrationVerify?.({ ...pending, chatId: chatKey, manualObservedAt: Number(message.date) * 1000 || Date.now(), actualBookmakerOdds: odds });
      await this.sendText(formatCalibrationResult(result)); return true;
    }
    const command = String(message.text).trim().split(/\s+/)[0].toLowerCase().split('@')[0];
    if (command === '/preview') {
      await this.send(previewOpportunity());
      this.lastSuccessAt = Date.now();
      this.lastError = null;
      this.lastCommandAt = Date.now();
      return true;
    }
    if (command === '/alerts') {
      await this.sendAlertSettings();
      this.lastCommandAt = Date.now();
      return true;
    }
    let text;
    if (command === '/start') {
      text = 'ArbPulse подключён. Я пришлю уведомление, когда появится свежая положительная вилка.\n\nКоманды: /status · /alerts · /preview · /test · /help';
    } else if (command === '/status') {
      text = typeof this.statusProvider === 'function'
        ? await this.statusProvider()
        : 'ArbPulse работает, но подробный статус пока недоступен.';
    } else if (command === '/test') {
      text = '🧪 ArbPulse\nTelegram connection test\nPAPER MODE';
    } else if (command === '/help') {
      text = '/status — состояние источников и число вилок\n/alerts — включение и минимальный edge\n/preview — пример новой PNG-карточки\n/test — проверить ответы бота\n/help — список команд';
    } else {
      text = 'Неизвестная команда. Используйте /status, /alerts, /preview, /test или /help.';
    }
    await this.sendText(text);
    this.lastCommandAt = Date.now();
    return true;
  }

  setAlertPreferences({ enabled = this.alertsEnabled, verifiedEnabled = this.verifiedAlertsEnabled, testCandidatesEnabled = this.testCandidateAlertsEnabled, minEdge = this.minAlertEdge, bookmakers = this.alertBookmakers, disciplines = this.alertDisciplines, phases = this.alertPhases } = {}) {
    this.alertsEnabled = !this.hardDisabled && enabled !== false;
    this.verifiedAlertsEnabled = verifiedEnabled !== false;
    this.testCandidateAlertsEnabled = testCandidatesEnabled !== false;
    this.minAlertEdge = Math.max(0, Math.min(0.5, Number(minEdge) || 0));
    this.alertBookmakers = Array.isArray(bookmakers) ? bookmakers : [];
    this.alertDisciplines = Array.isArray(disciplines) ? disciplines : [];
    this.alertPhases = Array.isArray(phases) ? phases : [];
    const preferences = { enabled: this.alertsEnabled, verifiedEnabled: this.verifiedAlertsEnabled, testCandidatesEnabled: this.testCandidateAlertsEnabled, minEdge: this.minAlertEdge, bookmakers: this.alertBookmakers, disciplines: this.alertDisciplines, phases: this.alertPhases };
    if (typeof this.onAlertPreferencesChange === 'function') this.onAlertPreferencesChange(preferences);
    return preferences;
  }

  async handleCallbackQuery(query) {
    const message = query?.message;
    if (!query?.id || String(message?.chat?.id) !== String(this.chatId) || message?.chat?.type !== 'private') return false;
    const data = String(query.data ?? '');
    if (data.startsWith('calibration:verify:')) {
      const signalId = data.slice('calibration:verify:'.length); this.pendingCalibration.set(String(message.chat.id), { signalId, userId: query.from?.id ?? null });
      if (this.onAlertEvent) { try { await this.onAlertEvent({ event: 'manual-requested', signalId, at: Date.now(), item: null }); } catch {} }
      await this.telegramJson('answerCallbackQuery', { callback_query_id: query.id, text: 'Ожидаю коэффициент' });
      await this.sendText('Какой коэффициент сейчас показывает букмекер?\nОтветьте только числом, например 1.18.\n/cancel — отмена.'); return true;
    }
    if (data === 'calibration:cancel') { this.pendingCalibration.delete(String(message.chat.id)); await this.telegramJson('answerCallbackQuery', { callback_query_id: query.id, text: 'Отменено' }); await this.sendText('Проверка отменена.'); return true; }
    if (data === 'alerts:toggle') {
      this.setAlertPreferences({ enabled: !this.alertsEnabled });
    } else if (data === 'alerts:verified') {
      this.setAlertPreferences({ verifiedEnabled: !this.verifiedAlertsEnabled });
    } else if (data === 'alerts:test') {
      this.setAlertPreferences({ testCandidatesEnabled: !this.testCandidateAlertsEnabled });
    } else if (data.startsWith('alerts:edge:')) {
      const minEdge = Number(data.slice('alerts:edge:'.length));
      if (!Number.isFinite(minEdge) || minEdge < 0 || minEdge > 0.5) return false;
      this.setAlertPreferences({ minEdge });
    } else if (data === 'alerts:bookmakers:all') {
      this.setAlertPreferences({ bookmakers: [] });
    } else if (data === 'alerts:disciplines:all') {
      this.setAlertPreferences({ disciplines: [] });
    } else if (data === 'alerts:phases:all') {
      this.setAlertPreferences({ phases: [] });
    } else if (data.startsWith('alerts:bookmaker:')) {
      const bm = data.slice('alerts:bookmaker:'.length);
      const bookmakers = new Set(this.alertBookmakers);
      if (bookmakers.has(bm)) bookmakers.delete(bm); else bookmakers.add(bm);
      this.setAlertPreferences({ bookmakers: [...bookmakers] });
    } else if (data.startsWith('alerts:discipline:')) {
      const disc = data.slice('alerts:discipline:'.length);
      const disciplines = new Set(this.alertDisciplines);
      if (disciplines.has(disc)) disciplines.delete(disc); else disciplines.add(disc);
      this.setAlertPreferences({ disciplines: [...disciplines] });
    } else if (data.startsWith('alerts:phase:')) {
      const phase = data.slice('alerts:phase:'.length);
      const phases = new Set(this.alertPhases);
      if (phases.has(phase)) phases.delete(phase); else phases.add(phase);
      this.setAlertPreferences({ phases: [...phases] });
    } else {
      return false;
    }
    await this.telegramJson('answerCallbackQuery', { callback_query_id: query.id, text: 'Настройки сохранены' });
    await this.sendAlertSettings(message.message_id);
    this.lastCommandAt = Date.now();
    return true;
  }

  async sendAlertSettings(messageId = null) {
    const bmLines = this.alertBookmakers.length
      ? this.alertBookmakers.map(bm => `  • ${getBookmakerLabel(bm)}`).join('\n')
      : '  (все)';
    const discLines = this.alertDisciplines.length
      ? this.alertDisciplines.map(d => `  • ${getDisciplineLabel(d)}`).join('\n')
      : '  (все)';
    const text = [
      '🔔 Уведомления ArbPulse',
      `Статус: ${this.alertsEnabled ? 'включены' : 'на паузе'}`,
      `Verified: ${this.verifiedAlertsEnabled ? 'включены' : 'выключены'}`,
      `Test / blocked: ${this.testCandidateAlertsEnabled ? 'включены' : 'выключены'}`,
      `Минимальный edge: ${(this.minAlertEdge * 100).toFixed(1)}%`,
      '',
      `Букмекеры (${this.alertBookmakers.length || 'все'}):`,
      bmLines,
      '',
      `Дисциплины (${this.alertDisciplines.length || 'все'}):`,
      discLines,
      `Фазы: ${this.alertPhases.length ? this.alertPhases.join(', ').toUpperCase() : 'все'}`,
      '',
      'Изменения сохраняются после перезапуска.'
    ].join('\n');
    const edgeLevels = [0.01, 0.02, 0.03, 0.05];
    const bookmakerRows = KNOWN_BOOKMAKERS.map(bm => ({
      text: `${this.alertBookmakers.includes(bm) ? '✓ ' : ''}${getBookmakerLabel(bm)}`,
      callback_data: `alerts:bookmaker:${bm}`
    }));
    const disciplineRows = KNOWN_DISCIPLINES.map(disc => ({
      text: `${this.alertDisciplines.includes(disc) ? '✓ ' : ''}${getDisciplineLabel(disc)}`,
      callback_data: `alerts:discipline:${disc}`
    }));
    const phaseRows = KNOWN_PHASES.map((phase) => ({ text: `${this.alertPhases.includes(phase) ? '✓ ' : ''}${phase.toUpperCase()}`, callback_data: `alerts:phase:${phase}` }));
    const reply_markup = { inline_keyboard: [
      [{ text: this.alertsEnabled ? '⏸ Поставить на паузу' : '▶️ Включить уведомления', callback_data: 'alerts:toggle' }],
      [{ text: `${this.verifiedAlertsEnabled ? '✓ ' : ''}Verified`, callback_data: 'alerts:verified' }, { text: `${this.testCandidateAlertsEnabled ? '✓ ' : ''}Test / blocked`, callback_data: 'alerts:test' }],
      edgeLevels.map(edge => ({
        text: `${Math.abs(this.minAlertEdge - edge) < 0.00001 ? '✓ ' : ''}${Math.round(edge * 100)}%`,
        callback_data: `alerts:edge:${edge}`
      })),
      [{ text: '📋 Все букмекеры', callback_data: 'alerts:bookmakers:all' }, ...bookmakerRows.slice(0, 2)],
      bookmakerRows.slice(2).length ? bookmakerRows.slice(2) : [],
      [{ text: '🎮 Все дисциплины', callback_data: 'alerts:disciplines:all' }, ...disciplineRows.slice(0, 2)],
      disciplineRows.slice(2).length ? disciplineRows.slice(2) : [],
      [{ text: '🎯 Все фазы', callback_data: 'alerts:phases:all' }, ...phaseRows]
    ].filter(row => row.length > 0) };
    return this.telegramJson(messageId ? 'editMessageText' : 'sendMessage', {
      chat_id: this.chatId,
      ...(messageId ? { message_id: messageId } : {}),
      text,
      reply_markup
    });
  }

  async telegramJson(method, body) {
    if (this.hardDisabled) throw new Error('Telegram is hard-disabled by environment.');
    const response = await this.fetchImpl(`${TELEGRAM_API}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.ok === false) throw new Error(`Telegram ${method} failed: ${payload.description ?? `HTTP ${response.status}`}`);
    return payload.result;
  }

  async sendText(text) {
    if (this.hardDisabled) throw new Error('Telegram is hard-disabled by environment.');
    this.lastAttemptAt = Date.now();
    try {
      const response = await this.fetchImpl(`${TELEGRAM_API}/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok === false) throw new Error(`Telegram command reply failed: ${payload.description ?? `HTTP ${response.status}`}`);
      this.lastSuccessAt = Date.now();
      this.lastError = null;
      return payload.result;
    } catch (error) {
      this.lastError = String(error?.message ?? error).split(this.token).join('[redacted]').slice(0, 500);
      throw error;
    }
  }

  getStatus() {
    return {
      source: 'telegram',
      configured: this.isConfigured(),
      lastAttemptAt: this.lastAttemptAt,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      nextRetryAt: this.nextRetryAt || null,
      commandPolling: this.commandPolling,
      telegramInbound: { enabled: this.commandPolling, polling: this.commandPolling, ownerPid: this.receiverLock?.metadata?.pid ?? (this.receiverLock?.owner?.pid ?? null), ownerPort: this.receiverLock?.metadata?.runtimePort ?? (this.receiverLock?.owner?.runtimePort ?? null), lockStatus: this.receiverLockStatus },
      deliveryEnabled: !this.hardDisabled && this.alertsEnabled,
      lastCommandAt: this.lastCommandAt,
      commandError: this.commandError,
      commandsConfigured: this.commandsConfigured,
      commandsError: this.commandsError,
      alertsEnabled: this.alertsEnabled,
      hardDisabled: this.hardDisabled,
      verifiedAlertsEnabled: this.verifiedAlertsEnabled,
      testCandidateAlertsEnabled: this.testCandidateAlertsEnabled,
      minAlertEdge: this.minAlertEdge,
      alertBookmakers: this.alertBookmakers,
      alertDisciplines: this.alertDisciplines,
      alertPhases: this.alertPhases,
      lastDeliveryMode: this.lastDeliveryMode,
      lastMediaError: this.lastMediaError
    };
  }
}

function quoteAge(now, timestamp) {
  const age = now - Number(timestamp);
  if (!Number.isFinite(age) || age < 0) return 'unavailable';
  return age < 1_000 ? `${Math.round(age)} ms` : `${(age / 1_000).toFixed(1)} s`;
}

function normalizedRawRoi(item) {
  const value = Number(item.rawArbRoiPct);
  return Number.isFinite(value) ? value / 100 : NaN;
}

function normalizedGuaranteedRoi(item) {
  const percent = Number(item.executableGuaranteedRoiPct);
  if (Number.isFinite(percent)) return percent / 100;
  const edge = Number(item.executableEdge);
  return Number.isFinite(edge) ? edge : NaN;
}

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : 'N/A';
}

function duration(value) {
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return 'N/A';
  if (milliseconds < 60_000) return `${(milliseconds / 1_000).toFixed(1)} s`;
  return `${Math.floor(milliseconds / 60_000)}m ${Math.floor((milliseconds % 60_000) / 1_000)}s`;
}

function formatCalibrationResult(result) {
  if (!result || result.error) return 'Не удалось сохранить проверку.';
  const pct = (v) => Number.isFinite(Number(v)) ? `${Number(v) >= 0 ? '+' : ''}${Number(v).toFixed(2)}%` : 'N/A';
  if (result.status === 'POLYMARKET_VERIFICATION_UNAVAILABLE') return `✅ Проверка сохранена\n\nPolymarket: POLYMARKET_VERIFICATION_UNAVAILABLE\nКоэффициент букмекера: ${result.actualBookmakerOdds ?? 'N/A'}\nЗначения ROI не рассчитаны.`;
  return ['✅ Проверка сохранена', '', `Signal odds: ${result.signalBookmakerOdds ?? 'N/A'}`, `Actual odds: ${result.actualBookmakerOdds ?? 'N/A'}`, `Bookmaker movement: ${pct(result.bookmakerOddsChangePct)}`, `Signal ROI: ${pct(result.signalRawRoiPct)}`, `Verification ROI: ${pct(result.verificationRawRoiPct)}`, `ROI decay: ${pct(result.roiDecayPctPoints)} pp`, `ARB SURVIVED: ${result.survived ? 'YES' : 'NO'}`, `Delay: ${result.manualDelayMs != null ? (result.manualDelayMs / 1000).toFixed(1) : 'N/A'} sec`, 'PAPER MODE'].join('\n');
}
