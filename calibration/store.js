import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';

const MAX_AGE_MS = 15_000;
const finite = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
const rawRoi = (bookOdds, polyPrice) => {
  const a = finite(bookOdds); const p = finite(polyPrice);
  if (!(a > 1) || !(p > 0 && p < 1)) return null;
  return (1 / (1 / a + p) - 1) * 100;
};
const safe = (v) => v == null || v === '' ? null : String(v).slice(0, 300);

export class CalibrationStore {
  constructor({ file = 'data/calibration/signals.json', now = () => Date.now() } = {}) {
    this.file = file; this.now = now;
    this.state = { signals: {}, verifications: [] };
    if (existsSync(file)) { try { this.state = { ...this.state, ...JSON.parse(readFileSync(file, 'utf8')) }; } catch {} }
  }
  persist() { mkdirSync(dirname(this.file), { recursive: true }); writeFileSync(this.file, JSON.stringify(this.state, null, 2), 'utf8'); }
  recordSignal(item, { signalCreatedAt = this.now(), telegramAttemptAt = this.now() } = {}) {
    const candidateId = safe(item.id) ?? 'unknown';
    const base = `${candidateId}|${item.eventId ?? ''}|${item.marketType ?? ''}|${item.bookmaker?.name ?? ''}|${telegramAttemptAt}`;
    const verifyId = createHash('sha256').update(base).digest('base64url').replace(/[^A-Z0-9]/gi, '').slice(0, 6).toUpperCase();
    const signalId = `SIG-${createHash('sha256').update(base).digest('hex').slice(0, 16)}`;
    const snapshot = {
      signalId, verifyId, candidateId, signalCreatedAt, telegramAttemptAt, telegramSentAt: null,
      eventId: safe(item.providerEventId ?? item.eventId), outcomeKey: safe(item.bookmakerOutcomeKey ?? item.bookmaker?.outcomeKey ?? item.bookmaker?.outcomeId),
      bookmakerQuoteEventId: safe(item.bookmakerQuoteEventId), telegramAlertAttemptEventId: null, telegramAlertSentEventId: null,
      bookmaker: safe(item.bookmaker?.name), discipline: safe(item.discipline ?? item.sport), phase: safe(item.phase),
      homeTeam: safe(item.homeTeam), awayTeam: safe(item.awayTeam), marketType: safe(item.marketType),
      bookmakerSelection: safe(item.bookmaker?.outcome), bookmakerOdds: finite(item.bookmaker?.odds),
      bookmakerUrl: safe(item.bookmaker?.url),
      bookmakerQuoteLinkage: safe(item.bookmakerQuoteLinkage) ?? (item.bookmakerQuoteEventId ? 'EXACT' : 'MISSING'),
      polymarketBookEventId: safe(item.polymarketBookEventId), polymarketBookLinkage: safe(item.polymarketBookLinkage) ?? (item.polymarketBookEventId ? 'EXACT' : 'MISSING'),
      bookmakerProviderTimestamp: finite(item.bookmakerProviderTimestamp ?? item.sourceTimestamps?.bookmaker),
      bookmakerReceivedAt: finite(item.bookmakerReceivedAt ?? item.receivedTimestamps?.bookmaker),
      polymarketSelection: safe(item.polymarket?.outcome), polymarketTokenId: safe(item.polymarket?.tokenId ?? item.polymarketTokenId),
      polymarketPrice: finite(item.bestAsk ?? item.vwap), polymarketBookTimestamp: finite(item.polymarketBookTimestamp ?? item.sourceTimestamps?.polymarket),
      polymarketReceivedAt: finite(item.polymarketReceivedAt ?? item.receivedTimestamps?.polymarket),
      orientationEvidence: safe(item.orientationEvidence ?? item.bookmaker?.orientationEvidence) ?? 'NONE',
      polymarketLiquidityUsdc: finite(item.availableLiquidityUsdc), rawRoiPct: finite(item.rawArbRoiPct),
      blockReason: safe(item.blockReason ?? item.reason), status: safe(item.status), orientationVerified: item.orientationVerified === true || item.bookmaker?.orientationVerified === true,
      currentLifetimeMs: finite(item.currentLifetimeMs), verifications: []
    };
    this.state.signals[signalId] = snapshot; this.persist(); return snapshot;
  }
  markTelegramSent(signalId, at = this.now()) { const s = this.state.signals[signalId]; if (!s) return; s.telegramSentAt = at; this.persist(); }
  markTelegramEvidence(signalId, { attemptEventId = undefined, sentEventId = undefined } = {}) {
    const s = this.state.signals[signalId]; if (!s) return;
    if (attemptEventId !== undefined) s.telegramAlertAttemptEventId = safe(attemptEventId);
    if (sentEventId !== undefined) s.telegramAlertSentEventId = safe(sentEventId);
    this.persist();
  }
  recordAutomaticVerification(signalId, data = {}) { const s = this.get(signalId); if (!s) return { error: 'NOT_FOUND' }; const actual = finite(data.actualBookmakerOdds); const pm = data.polymarketBook; const pmPrice = finite(pm?.bestAsk ?? pm?.vwap); const pmAge = pm?.timestamp ? Math.max(0, (data.oddsObservedAt ?? this.now()) - Number(pm.timestamp)) : null; const result = { signalId, verificationType: 'AUTOMATIC_BOOKMAKER', observedAt: data.oddsObservedAt ?? null, status: data.status ?? 'UNAVAILABLE', reason: safe(data.reason), timing: data.timing ?? null, actualBookmakerOdds: actual, verificationPmBestAsk: pmPrice, verificationPmBookAge: pmAge, verificationPmLiquidity: finite(pm?.availableLiquidityUsdc) }; Object.assign(result, actual ? rawChange(s.bookmakerOdds, actual) : {}); if (actual && pmPrice && pmAge != null && pmAge <= MAX_AGE_MS) { result.verificationRawRoiPct = rawRoi(actual, pmPrice); result.roiDecayPctPoints = s.rawRoiPct != null ? result.verificationRawRoiPct - s.rawRoiPct : null; result.arbSurvived = result.verificationRawRoiPct > 0; } else if (result.status === 'VERIFIED_OBSERVATION') result.status = 'POLYMARKET_VERIFICATION_UNAVAILABLE'; s.verifications.push(result); this.state.verifications.push(result); this.persist(); return result; }
  get(signalId) { return this.state.signals[signalId] ?? null; }
  listUnresolved({ limit = 30, now = this.now(), maxAgeMs = 24 * 60 * 60 * 1000 } = {}) { return Object.values(this.state.signals).filter((s) => !s.verifications?.length && now - Number(s.signalCreatedAt) <= maxAgeMs).sort((a, b) => b.signalCreatedAt - a.signalCreatedAt).slice(0, limit); }
  verify(signalId, { observedAt = this.now(), actualBookmakerOdds, note = '', polymarketBook = null } = {}) {
    const s = this.get(signalId); if (!s) return { error: 'NOT_FOUND' };
    const odds = finite(actualBookmakerOdds); const result = { signalId, observedAt, actualBookmakerOdds: odds, note: safe(note), status: 'VERIFIED_OBSERVATION' };
    const bookTime = finite(polymarketBook?.timestamp ?? polymarketBook?.sourceTimestamp);
    const received = finite(polymarketBook?.receivedTimestamp);
    const age = bookTime ? Math.max(0, observedAt - bookTime) : null;
    if (!polymarketBook || !(odds > 1) || !(finite(polymarketBook.bestAsk ?? polymarketBook.vwap) > 0) || age == null || age > MAX_AGE_MS) {
      result.status = 'POLYMARKET_VERIFICATION_UNAVAILABLE'; result.verificationRawRoiPct = null; result.survived = false;
    } else {
      const price = finite(polymarketBook.bestAsk ?? polymarketBook.vwap);
      result.signalBookmakerOdds = s.bookmakerOdds; result.signalRawRoiPct = s.rawRoiPct; result.signalPolymarketPrice = s.polymarketPrice; result.polymarketPrice = price; result.polymarketBookAgeMs = age; result.verificationRawRoiPct = rawRoi(odds, price);
      result.survived = result.verificationRawRoiPct > 0;
      result.oddsDecayPct = s.bookmakerOdds ? ((odds - s.bookmakerOdds) / s.bookmakerOdds) * 100 : null;
      result.bookmakerOddsChangePct = result.oddsDecayPct;
      result.roiDecayPct = s.rawRoiPct != null && result.verificationRawRoiPct != null ? result.verificationRawRoiPct - s.rawRoiPct : null;
    }
    result.manualDelayMs = s.telegramSentAt ? Math.max(0, observedAt - s.telegramSentAt) : Math.max(0, observedAt - s.signalCreatedAt);
    s.verifications.push(result); this.state.verifications.push(result); this.persist(); return result;
  }
  report() {
    const rows = Object.values(this.state.signals).flatMap((s) => s.verifications.map((v) => ({ ...v, bookmaker: s.bookmaker, phase: s.phase ?? 'UNKNOWN' })));
    const buckets = (roi) => roi == null ? 'unavailable' : roi < 3 ? '0-3' : roi < 5 ? '3-5' : roi < 10 ? '5-10' : roi < 15 ? '10-15' : '15+';
    const grouped = {};
    const median = (values) => { const a = values.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[Math.floor((a.length - 1) / 2)] : null; };
    const p90 = (values) => { const a = values.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[Math.ceil(a.length * 0.9) - 1] : null; };
    for (const r of rows) { const key = `${r.bookmaker ?? 'unknown'} ${r.phase ?? 'UNKNOWN'}`; const g = grouped[key] ??= { samples: 0, verified: 0, arbSurvived: 0, survivalRate: null, medianVerificationDelayMs: null, medianOddsChangePct: null, p90OddsChangePct: null, medianRoiDecayPctPoints: null, p90RoiDecayPctPoints: null, delayBuckets: { '0-3s': 0, '3-10s': 0, '10-30s': 0, '30+s': 0 }, roiBuckets: { '0-3': 0, '3-5': 0, '5-10': 0, '10-15': 0, '15+': 0, unavailable: 0 }, _delay: [], _odds: [], _roi: [] }; g.samples++; if (r.status === 'VERIFIED_OBSERVATION') g.verified++; if (r.arbSurvived) g.arbSurvived++; g.roiBuckets[buckets(r.verificationRawRoiPct)]++; const delay = r.manualDelayMs ?? r.timing?.totalVerificationDelayMs; if (delay != null) { g._delay.push(delay); g.delayBuckets[delay < 3000 ? '0-3s' : delay < 10000 ? '3-10s' : delay < 30000 ? '10-30s' : '30+s']++; } if (r.relativeOddsChangePct != null) g._odds.push(r.relativeOddsChangePct); if (r.roiDecayPctPoints != null) g._roi.push(r.roiDecayPctPoints); }
    for (const g of Object.values(grouped)) { g.survivalRate = g.verified ? g.arbSurvived / g.verified : null; g.medianVerificationDelayMs = median(g._delay); g.medianOddsChangePct = median(g._odds); g.p90OddsChangePct = p90(g._odds); g.medianRoiDecayPctPoints = median(g._roi); g.p90RoiDecayPctPoints = p90(g._roi); delete g._delay; delete g._odds; delete g._roi; }
    const signals = Object.values(this.state.signals); return { totalCalibrationSignals: signals.length, verificationAttempted: rows.length, verified: rows.filter((r) => r.status === 'VERIFIED_OBSERVATION').length, notVerified: Math.max(0, signals.length - rows.length), expired: signals.filter((s) => !s.verifications?.length && this.now() - s.signalCreatedAt > 24 * 60 * 60 * 1000).length, cancelled: rows.filter((r) => r.status === 'CANCELLED').length, unavailable: rows.filter((r) => r.status === 'UNAVAILABLE' || r.status === 'POLYMARKET_VERIFICATION_UNAVAILABLE').length, selectionUnmatched: rows.filter((r) => r.status === 'UNVERIFIED_SELECTION').length, byBookmakerAndPhase: grouped };
  }
}

export { rawRoi };

function rawChange(api, actual) { return { absoluteOddsChange: actual - api, relativeOddsChangePct: api > 0 ? (actual / api - 1) * 100 : null }; }
