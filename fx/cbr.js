const CBR_DAILY_URL = 'https://www.cbr.ru/scripts/XML_daily.asp';
const CACHE_KEY = 'fx_cbr_usd_rub';

export function parseCbrUsdRate(xml) {
  // Extract one <Valute> element at a time: a lazy span starting at the first Valute would
  // swallow every currency before USD and read their Nominal/Value instead of the USD pair.
  const block = [...String(xml ?? '').matchAll(/<Valute\b[^>]*>[\s\S]*?<\/Valute>/gi)]
    .map((match) => match[0])
    .find((candidate) => /<CharCode>USD<\/CharCode>/i.test(candidate));
  if (!block) throw new Error('CBR USD rate is missing.');
  const nominal = Number(block.match(/<Nominal>([^<]+)<\/Nominal>/i)?.[1]?.replace(',', '.'));
  const value = Number(block.match(/<Value>([^<]+)<\/Value>/i)?.[1]?.replace(',', '.'));
  const rate = value / nominal;
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('CBR USD rate is invalid.');
  return rate;
}

export class CbrFxProvider {
  constructor({ repository = null, fetchImpl = fetch, refreshIntervalMs = 4 * 60 * 60_000, now = () => Date.now() } = {}) {
    this.repository = repository;
    this.fetchImpl = fetchImpl;
    this.refreshIntervalMs = Math.max(60 * 60_000, Number(refreshIntervalMs) || 4 * 60 * 60_000);
    this.now = now;
    this.cache = normalizeCache(repository?.getPreference(CACHE_KEY));
    this.refreshPromise = null;
    this.lastError = null;
  }

  getSnapshot() {
    if (!this.cache) return { status: 'UNAVAILABLE', rate: null, source: 'CBR', updatedAt: null, effectiveDate: null, assumption: '1 USDC ≈ 1 USD for display conversion' };
    const stale = this.now() - this.cache.fetchedAt >= this.refreshIntervalMs;
    return { ...this.cache, status: stale ? 'STALE' : 'FRESH', source: 'CBR', assumption: '1 USDC ≈ 1 USD for display conversion' };
  }

  async getRate({ force = false } = {}) {
    const snapshot = this.getSnapshot();
    if (!force && snapshot.status === 'FRESH') return snapshot;
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.#refresh().finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  async #refresh() {
    try {
      const response = await this.fetchImpl(CBR_DAILY_URL, {
        headers: { Accept: 'application/xml,text/xml' },
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) throw new Error(`CBR HTTP ${response.status}`);
      const xml = await response.text();
      const rate = parseCbrUsdRate(xml);
      const effectiveDate = String(xml).match(/<ValCurs\b[^>]*Date="([^"]+)"/i)?.[1] ?? null;
      this.cache = { rate, fetchedAt: this.now(), updatedAt: this.now(), effectiveDate };
      this.repository?.setPreference(CACHE_KEY, this.cache, this.cache.fetchedAt);
      this.lastError = null;
      return this.getSnapshot();
    } catch (error) {
      this.lastError = String(error?.message ?? error).slice(0, 200);
      const fallback = this.getSnapshot();
      return { ...fallback, status: fallback.rate == null ? 'UNAVAILABLE' : 'STALE' };
    }
  }
}

function normalizeCache(value) {
  if (!value || !Number.isFinite(Number(value.rate)) || Number(value.rate) <= 0 || !Number.isFinite(Number(value.fetchedAt))) return null;
  return { rate: Number(value.rate), fetchedAt: Number(value.fetchedAt), updatedAt: Number(value.updatedAt ?? value.fetchedAt), effectiveDate: value.effectiveDate ?? null };
}
