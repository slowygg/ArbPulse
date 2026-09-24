import { renderOpportunityCard } from './opportunity-card.js';
import { matchesAlertFilters, KNOWN_BOOKMAKERS, KNOWN_DISCIPLINES, getDisciplineLabel, getBookmakerLabel } from '../utils/alert-filters.js';

const TELEGRAM_API = 'https://api.telegram.org';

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
  constructor({ token = '', chatId = '', baseUrl = 'http://localhost:8787', cooldownMs = 30 * 60_000, fetchImpl = fetch, statusProvider = null, cardRenderer = renderOpportunityCard, alertsEnabled = true, minAlertEdge = 0.02, alertBookmakers = [], alertDisciplines = [], onAlertPreferencesChange = null } = {}) {
    this.token = token;
    this.chatId = chatId;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.cooldownMs = Math.max(60_000, Number(cooldownMs) || 30 * 60_000);
    this.fetchImpl = fetchImpl;
    this.statusProvider = statusProvider;
    this.cardRenderer = cardRenderer;
    this.alertsEnabled = alertsEnabled !== false;
    this.minAlertEdge = Math.max(0, Math.min(0.5, Number(minAlertEdge) || 0));
    this.alertBookmakers = Array.isArray(alertBookmakers) ? alertBookmakers : [];
    this.alertDisciplines = Array.isArray(alertDisciplines) ? alertDisciplines : [];
    this.onAlertPreferencesChange = onAlertPreferencesChange;
    this.sentAt = new Map();
    this.inFlight = false;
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

  async notifyExecutables(opportunities, now = Date.now(), { maxQuoteAgeMs = 15_000 } = {}) {
    if (!this.isConfigured() || !this.alertsEnabled || this.inFlight || now < this.nextRetryAt) return [];
    const fresh = opportunities.filter((item) => {
      const observed = [item.observedTimestamps?.bookmaker, item.observedTimestamps?.polymarket];
      return item.status === 'EXECUTABLE' && item.lifecycleStatus !== 'DISAPPEARED'
        && Number(item.executableEdge) >= this.minAlertEdge
        && observed.every((value) => Number.isFinite(value) && value > 0 && value <= now && now - value <= maxQuoteAgeMs)
        && now - (this.sentAt.get(item.id) ?? 0) >= this.cooldownMs
        && matchesAlertFilters(item, { bookmakers: this.alertBookmakers, disciplines: this.alertDisciplines });
    });
    if (!fresh.length) return [];
    this.inFlight = true;
    const sent = [];
    try {
      for (const opportunity of fresh) {
        await this.send(opportunity);
        this.sentAt.set(opportunity.id, now);
        sent.push(opportunity.id);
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

  async send(item) {
    const edge = item.executableEdge == null ? '—' : `${(item.executableEdge * 100).toFixed(2)}%`;
    const profit = item.potentialProfitRub == null ? '—' : `${Math.round(item.potentialProfitRub)} ₽`;
    const text = [
      `${item.sourceMode === 'mock' ? '[DEMO] ' : ''}⚡ ArbPulse: найдена расчётная вилка`,
      `${item.homeTeam} — ${item.awayTeam}`,
      `${item.bookmaker.name}: ${item.bookmaker.outcome} @ ${item.bookmaker.odds}`,
      `Polymarket: ${item.polymarket.outcome}`,
      `Edge ${edge} · ожидаемая прибыль ${profit}`,
      'Перед действием нужна повторная проверка цен и доступности обеих ставок.'
    ].join('\n');
    const buttons = [];
    if (/^https:\/\//i.test(this.baseUrl)) buttons.push([{ text: 'Открыть ArbPulse', url: `${this.baseUrl}/#opportunities` }]);
    if (/^https:\/\//i.test(item.bookmaker.url ?? '')) buttons.push([{ text: `Открыть ${item.bookmaker.name}`, url: item.bookmaker.url }]);
    const replyMarkup = buttons.length ? { inline_keyboard: buttons } : null;
    try {
      const image = await this.cardRenderer(item);
      const form = new FormData();
      form.set('chat_id', this.chatId);
      form.set('caption', text);
      form.set('photo', new Blob([image], { type: 'image/png' }), `arbpulse-${item.id ?? 'opportunity'}.png`);
      if (replyMarkup) form.set('reply_markup', JSON.stringify(replyMarkup));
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
      return payload.result;
    } catch (error) {
      this.lastDeliveryMode = 'text-fallback';
      this.lastMediaError = String(error?.message ?? error).split(this.token).join('[redacted]').slice(0, 500);
    }
    const body = { chat_id: this.chatId, text, disable_web_page_preview: true };
    if (replyMarkup) body.reply_markup = replyMarkup;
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
  }

  startCommandPolling(statusProvider = this.statusProvider) {
    if (!this.isConfigured() || this.commandPolling) return false;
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
      text = '✅ ArbPulse: тест Telegram прошёл. Уведомления подключены; реальные ставки остаются выключены.';
    } else if (command === '/help') {
      text = '/status — состояние источников и число вилок\n/alerts — включение и минимальный edge\n/preview — пример новой PNG-карточки\n/test — проверить ответы бота\n/help — список команд';
    } else {
      text = 'Неизвестная команда. Используйте /status, /alerts, /preview, /test или /help.';
    }
    await this.sendText(text);
    this.lastCommandAt = Date.now();
    return true;
  }

  setAlertPreferences({ enabled = this.alertsEnabled, minEdge = this.minAlertEdge, bookmakers = this.alertBookmakers, disciplines = this.alertDisciplines } = {}) {
    this.alertsEnabled = enabled !== false;
    this.minAlertEdge = Math.max(0, Math.min(0.5, Number(minEdge) || 0));
    this.alertBookmakers = Array.isArray(bookmakers) ? bookmakers : [];
    this.alertDisciplines = Array.isArray(disciplines) ? disciplines : [];
    const preferences = { enabled: this.alertsEnabled, minEdge: this.minAlertEdge, bookmakers: this.alertBookmakers, disciplines: this.alertDisciplines };
    if (typeof this.onAlertPreferencesChange === 'function') this.onAlertPreferencesChange(preferences);
    return preferences;
  }

  async handleCallbackQuery(query) {
    const message = query?.message;
    if (!query?.id || String(message?.chat?.id) !== String(this.chatId) || message?.chat?.type !== 'private') return false;
    const data = String(query.data ?? '');
    if (data === 'alerts:toggle') {
      this.setAlertPreferences({ enabled: !this.alertsEnabled });
    } else if (data.startsWith('alerts:edge:')) {
      const minEdge = Number(data.slice('alerts:edge:'.length));
      if (!Number.isFinite(minEdge) || minEdge < 0 || minEdge > 0.5) return false;
      this.setAlertPreferences({ minEdge });
    } else if (data === 'alerts:bookmakers:all') {
      this.setAlertPreferences({ bookmakers: [] });
    } else if (data === 'alerts:disciplines:all') {
      this.setAlertPreferences({ disciplines: [] });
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
      `Минимальный edge: ${(this.minAlertEdge * 100).toFixed(1)}%`,
      '',
      `Букмекеры (${this.alertBookmakers.length || 'все'}):`,
      bmLines,
      '',
      `Дисциплины (${this.alertDisciplines.length || 'все'}):`,
      discLines,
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
    const reply_markup = { inline_keyboard: [
      [{ text: this.alertsEnabled ? '⏸ Поставить на паузу' : '▶️ Включить уведомления', callback_data: 'alerts:toggle' }],
      edgeLevels.map(edge => ({
        text: `${Math.abs(this.minAlertEdge - edge) < 0.00001 ? '✓ ' : ''}${Math.round(edge * 100)}%`,
        callback_data: `alerts:edge:${edge}`
      })),
      [{ text: '📋 Все букмекеры', callback_data: 'alerts:bookmakers:all' }, ...bookmakerRows.slice(0, 2)],
      bookmakerRows.slice(2).length ? bookmakerRows.slice(2) : [],
      [{ text: '🎮 Все дисциплины', callback_data: 'alerts:disciplines:all' }, ...disciplineRows.slice(0, 2)],
      disciplineRows.slice(2).length ? disciplineRows.slice(2) : []
    ].filter(row => row.length > 0) };
    return this.telegramJson(messageId ? 'editMessageText' : 'sendMessage', {
      chat_id: this.chatId,
      ...(messageId ? { message_id: messageId } : {}),
      text,
      reply_markup
    });
  }

  async telegramJson(method, body) {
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
  }

  getStatus() {
    return {
      source: 'telegram',
      configured: this.isConfigured(),
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      nextRetryAt: this.nextRetryAt || null,
      commandPolling: this.commandPolling,
      lastCommandAt: this.lastCommandAt,
      commandError: this.commandError,
      commandsConfigured: this.commandsConfigured,
      commandsError: this.commandsError,
      alertsEnabled: this.alertsEnabled,
      minAlertEdge: this.minAlertEdge,
      alertBookmakers: this.alertBookmakers,
      alertDisciplines: this.alertDisciplines,
      lastDeliveryMode: this.lastDeliveryMode,
      lastMediaError: this.lastMediaError
    };
  }
}
