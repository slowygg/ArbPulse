import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export function normalizeObservedName(value) { return String(value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ''); }
export function matchWinnerSelection({ text, homeTeam, awayTeam, selection }) {
  const haystack = normalizeObservedName(text);
  const home = normalizeObservedName(homeTeam); const away = normalizeObservedName(awayTeam); const pick = normalizeObservedName(selection);
  if (!home || !away || !pick || !haystack.includes(home) || !haystack.includes(away)) return { matched: false, reason: 'UNVERIFIED_SELECTION' };
  if (pick !== home && pick !== away) return { matched: false, reason: 'UNVERIFIED_SELECTION' };
  return { matched: haystack.includes(pick), reason: haystack.includes(pick) ? null : 'UNVERIFIED_SELECTION' };
}
export function calculateObservationTiming({ candidateDetectedAt, observerStartedAt, pageLoadedAt, oddsObservedAt }) {
  return { observerStartDelayMs: Math.max(0, observerStartedAt - candidateDetectedAt), pageLoadMs: Math.max(0, pageLoadedAt - observerStartedAt), totalVerificationDelayMs: Math.max(0, oddsObservedAt - candidateDetectedAt) };
}
export function oddsChange(apiSportOdds, actualBookmakerOdds) {
  const api = Number(apiSportOdds); const actual = Number(actualBookmakerOdds);
  if (!(api > 0) || !(actual > 0)) return { absoluteOddsChange: null, relativeOddsChangePct: null };
  return { absoluteOddsChange: actual - api, relativeOddsChangePct: (actual / api - 1) * 100 };
}
export function extractDisplayedOdds({ text, selection }) {
  const escaped = String(selection ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = String(text ?? '').match(new RegExp(`${escaped}.{0,100}?([1-9]\\d?(?:[.,]\\d{1,3}))`, 'iu'));
  const value = match ? Number(String(match[1]).replace(',', '.')) : null;
  return Number.isFinite(value) && value > 1 ? value : null;
}

export class BookmakerObserver {
  constructor({ store, getLocalPolymarketBook, browserFactory = null, screenshotDir = 'data/bookmaker-verification', maxConcurrent = 1, timeoutMs = 8_000 } = {}) {
    this.store = store; this.getLocalPolymarketBook = getLocalPolymarketBook; this.browserFactory = browserFactory; this.screenshotDir = screenshotDir; this.timeoutMs = timeoutMs; this.active = 0; this.queue = []; this.seen = new Set(); this.maxConcurrent = Math.min(2, Math.max(1, maxConcurrent));
  }
  enqueue(signal) {
    const key = `${signal.signalId}|${signal.bookmakerOdds}`; if (this.seen.has(key)) return false; this.seen.add(key);
    if (!['pari', 'melbet'].includes(String(signal.bookmaker ?? '').toLowerCase()) || !/^https?:\/\//i.test(signal.bookmakerUrl ?? '') || new URL(signal.bookmakerUrl).pathname === '/') { this.store.recordAutomaticVerification(signal.signalId, { status: 'UNAVAILABLE', reason: 'NO_EVENT_URL' }); return false; }
    this.queue.push(signal); this.pump(); return true;
  }
  pump() { while (this.active < this.maxConcurrent && this.queue.length) { const signal = this.queue.shift(); this.active++; void this.observe(signal).finally(() => { this.active--; this.pump(); }); } }
  async observe(signal) {
    const started = Date.now(); let browser;
    try {
      if (!this.browserFactory) this.browserFactory = async () => (await import('playwright')).chromium;
      const browserType = await this.browserFactory(); browser = await browserType.launch({ headless: true });
      const page = await browser.newPage({ javaScriptEnabled: true });
      await page.goto(signal.bookmakerUrl, { waitUntil: 'domcontentloaded', timeout: this.timeoutMs }); const loaded = Date.now();
      const text = await page.locator('body').innerText({ timeout: this.timeoutMs });
      const matched = matchWinnerSelection({ text, homeTeam: signal.homeTeam, awayTeam: signal.awayTeam, selection: signal.bookmakerSelection });
      if (!matched.matched) return this.store.recordAutomaticVerification(signal.signalId, { status: 'UNVERIFIED_SELECTION', reason: matched.reason, observerStartedAt: started, pageLoadedAt: loaded, oddsObservedAt: Date.now(), timing: calculateObservationTiming({ candidateDetectedAt: signal.signalCreatedAt, observerStartedAt: started, pageLoadedAt: loaded, oddsObservedAt: Date.now() }) });
      const observedAt = Date.now(); const actual = extractDisplayedOdds({ text, selection: signal.bookmakerSelection });
      mkdirSync(resolve(this.screenshotDir), { recursive: true }); await page.screenshot({ path: resolve(this.screenshotDir, `${signal.signalId}-${String(signal.bookmaker).toLowerCase()}.png`), fullPage: false });
      if (!actual) return this.store.recordAutomaticVerification(signal.signalId, { status: 'UNAVAILABLE', reason: 'ODDS_EXTRACTION_UNAVAILABLE', observerStartedAt: started, pageLoadedAt: loaded, oddsObservedAt: observedAt, timing: calculateObservationTiming({ candidateDetectedAt: signal.signalCreatedAt, observerStartedAt: started, pageLoadedAt: loaded, oddsObservedAt: observedAt }) });
      const pm = this.getLocalPolymarketBook?.(signal.polymarketTokenId) ?? null;
      return this.store.recordAutomaticVerification(signal.signalId, { status: 'VERIFIED_OBSERVATION', actualBookmakerOdds: actual, polymarketBook: pm, observerStartedAt: started, pageLoadedAt: loaded, oddsObservedAt: observedAt, timing: calculateObservationTiming({ candidateDetectedAt: signal.signalCreatedAt, observerStartedAt: started, pageLoadedAt: loaded, oddsObservedAt: observedAt }) });
    } catch (error) { return this.store.recordAutomaticVerification(signal.signalId, { status: 'UNAVAILABLE', reason: String(error?.message ?? error).slice(0, 200), observerStartedAt: started, oddsObservedAt: Date.now(), timing: calculateObservationTiming({ candidateDetectedAt: signal.signalCreatedAt, observerStartedAt: started, pageLoadedAt: Date.now(), oddsObservedAt: Date.now() }) }); }
    finally { await browser?.close().catch(() => {}); }
  }
}
