import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const BOOKMAKERS = Object.freeze({ betboom: 'BetBoom', marathon: 'Marathon', melbet: 'MelBet', pari: 'PARI' });
const CONTROL_BOOKMAKERS = Object.freeze(['melbet', 'pari']);
const SCALAR_KEYS = Object.freeze([
  'id', 'marketId', 'key', 'slug', 'code', 'name', 'title', 'type', 'argument', 'scope',
  'hasArgument', 'oddsStage', 'stage', 'period', 'updatedAt', 'changedAt', 'dateUpdateMs',
  'isBettingActive', 'isActive', 'active', 'suspended', 'isSuspended', 'teamId', 'participantId',
  'teamName', 'participantName', 'homeAway', 'side', 'sideIndex', 'outcomeId', 'outcomeKey',
  'stakeKey', 'factor', 'odds', 'value'
]);

const scalar = (value, maxLength = 300) => {
  if (value === null || value === undefined || typeof value === 'object') return undefined;
  if (typeof value === 'string') return value.slice(0, maxLength);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  return undefined;
};

const localized = (value) => typeof value === 'string' ? value : scalar(value?.en ?? value?.ru);
const array = (value) => Array.isArray(value) ? value : Object.values(value ?? {});
const entries = (value) => Array.isArray(value)
  ? value.map((item, index) => ({ item, sourceKey: String(index) }))
  : Object.entries(value ?? {}).map(([sourceKey, item]) => ({ item, sourceKey }));

function pickScalars(value, keys = SCALAR_KEYS) {
  const result = {};
  for (const key of keys) {
    const picked = scalar(value?.[key]);
    if (picked !== undefined) result[key] = picked;
  }
  return result;
}

function sanitizeStake(stake, index, sourceKey, { maxFields = 32 } = {}) {
  const result = pickScalars(stake);
  result.sourceKey = sourceKey;
  if (localized(stake?.name) !== undefined) result.name = localized(stake.name);
  if (localized(stake?.title) !== undefined) result.title = localized(stake.title);
  if (localized(stake?.type) !== undefined) result.type = localized(stake.type);
  const participant = stake?.participant ?? stake?.team ?? stake?.player;
  if (result.participantId === undefined) result.participantId = scalar(participant?.id);
  if (result.participantName === undefined) result.participantName = localized(participant?.name);
  if (result.teamId === undefined) result.teamId = scalar(participant?.teamId);
  if (result.teamName === undefined) result.teamName = localized(participant?.teamName);
  for (const key of Object.keys(result)) if (result[key] === undefined) delete result[key];
  result.index = index;
  if (stake?.lines !== undefined) {
    result.lineCount = array(stake.lines).length;
    result.lines = entries(stake.lines).slice(0, maxFields).map(({ item, sourceKey: lineKey }) => ({ sourceKey: lineKey, ...pickScalars(item) }));
    if (array(stake.lines).length > maxFields) result.linesTruncated = true;
  }
  return result;
}

function sanitizeMarket(market, index, sourceKey, { maxOutcomes = 32 } = {}) {
  const result = pickScalars(market);
  result.sourceKey = sourceKey;
  if (localized(market?.name) !== undefined) result.name = localized(market.name);
  if (localized(market?.title) !== undefined) result.title = localized(market.title);
  if (localized(market?.type) !== undefined) result.type = localized(market.type);
  const sourceStakes = market?.stakes ?? market?.outcomes;
  const stakeEntries = entries(sourceStakes);
  const stakes = stakeEntries.map(({ item }) => item);
  result.index = index;
  if (Array.isArray(market?.stakeKeys)) result.stakeKeys = market.stakeKeys.map((key) => scalar(key)).filter((key) => key !== undefined);
  result.stakeCount = stakes.length;
  result.outcomeCount = stakes.length;
  result.stakes = stakeEntries.slice(0, maxOutcomes).map(({ item, sourceKey: stakeKey }, stakeIndex) => sanitizeStake(item, stakeIndex, stakeKey));
  if (market?.outcomes !== undefined) result.outcomes = result.stakes;
  if (stakes.length > maxOutcomes) result.stakesTruncated = true;
  return result;
}

/**
 * Keep only the small, non-secret shape needed to inspect winner-market parsing.
 * This deliberately does not retain provider metadata or arbitrary nested data.
 */
export function sanitizeApiSportRawMarketSample(match, bookmakerSlug, {
  capturedAt = Date.now(),
  event = null,
  maxMarkets = 64,
  maxOutcomes = 32
} = {}) {
  const slug = String(bookmakerSlug ?? '').toLowerCase();
  const board = match?.oddsBk?.[slug];
  if (!board || !BOOKMAKERS[slug]) return null;
  const mapped = event ?? {};
  const sample = {
    capturedAt,
    providerEventId: scalar(match?.id),
    sport: scalar(mapped.sport ?? match?.sport?.name ?? match?.sport),
    discipline: scalar(mapped.discipline),
    phase: scalar(mapped.phase),
    homeTeam: scalar(mapped.homeTeam ?? match?.homeTeam?.name),
    awayTeam: scalar(mapped.awayTeam ?? match?.awayTeam?.name),
    bookmakerSlug: slug,
    bookmakerName: BOOKMAKERS[slug]
  };
  const boardFields = pickScalars(board, ['isBettingActive', 'isActive', 'active', 'suspended', 'isSuspended', 'updatedAt', 'changedAt', 'receivedTimestamp', 'sourceTimestamp', 'lastUpdateAt']);
  Object.assign(sample, boardFields);
  const marketEntries = entries(board.markets);
  const markets = marketEntries.map(({ item }) => item);
  sample.marketCount = markets.length;
  sample.markets = marketEntries.slice(0, maxMarkets).map(({ item, sourceKey }, index) => sanitizeMarket(item, index, sourceKey, { maxOutcomes }));
  if (markets.length > maxMarkets) sample.marketsTruncated = true;
  return sample;
}

export class ApiSportRawMarketCapture {
  constructor({
    directory = resolve('data/diagnostics/api-sport-raw-markets'),
    enabled = true,
    paperMode = true,
    liveTradingEnabled = false,
    autoExecution = false,
    maxMarkets = 64,
    maxOutcomes = 32,
    limits = { betboom: 5, marathon: 3, control: 2 }
  } = {}) {
    this.directory = directory;
    this.enabled = enabled === true && paperMode === true && liveTradingEnabled !== true && autoExecution !== true;
    this.maxMarkets = maxMarkets;
    this.maxOutcomes = maxOutcomes;
    this.limits = { betboom: 5, marathon: 3, control: 2, ...limits };
    this.pending = new Set();
    this.captured = new Set();
    this.sampleKeys = new Set();
    this.sampleCounts = new Map();
    this.failed = 0;
    this.lastError = null;
    this.tasks = new Set();
  }

  fileFor(slug, providerEventId) {
    const prefix = slug === 'melbet' || slug === 'pari' ? `control-${slug}` : slug;
    return join(this.directory, `${prefix}-${String(providerEventId ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  }

  async captureMatch(match, { event = null, capturedAt = Date.now() } = {}) {
    if (!this.enabled) return;
    const available = Object.keys(BOOKMAKERS).filter((slug) => match?.oddsBk?.[slug]);
    for (const slug of ['betboom', 'marathon']) {
      if (available.includes(slug)) this.schedule(slug, match, { event, capturedAt });
    }
    for (const control of CONTROL_BOOKMAKERS) if (available.includes(control)) this.schedule(`control-${control}`, match, { event, capturedAt, bookmakerSlug: control });
  }

  schedule(fileKey, match, { event, capturedAt, bookmakerSlug = fileKey } = {}) {
    const board = match?.oddsBk?.[bookmakerSlug];
    const sampleKey = `${bookmakerSlug}|${String(match?.id ?? '')}|${entries(board?.markets).map(({ item }) => [item?.id ?? item?.marketId ?? item?.key ?? '', localized(item?.name ?? item?.title ?? item?.type ?? '')].join(':')).join(',')}`;
    if (this.pending.has(sampleKey) || this.sampleKeys.has(sampleKey)) return;
    const group = bookmakerSlug === 'betboom' || bookmakerSlug === 'marathon' ? bookmakerSlug : 'control';
    const count = this.sampleCounts.get(group) ?? 0;
    const limit = this.limits[group];
    if (count >= limit) return;
    const path = this.fileFor(bookmakerSlug, match?.id);
    if (existsSync(path)) { this.sampleKeys.add(sampleKey); this.sampleCounts.set(group, count + 1); return; }
    // Active boards are preferred; inactive samples remain eligible only while capacity exists.
    if (board?.isBettingActive === false && count >= Math.max(1, Math.floor(limit / 2))) return;
    const sample = sanitizeApiSportRawMarketSample(match, bookmakerSlug, {
      event, capturedAt, maxMarkets: this.maxMarkets, maxOutcomes: this.maxOutcomes
    });
    if (!sample) return;
    this.pending.add(sampleKey);
    this.sampleCounts.set(group, count + 1);
    const task = (async () => {
      try {
        await mkdir(this.directory, { recursive: true });
        await writeFile(path, `${JSON.stringify(sample, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
        this.captured.add(sampleKey);
        this.sampleKeys.add(sampleKey);
      } catch (error) {
        if (error?.code === 'EEXIST') { this.captured.add(sampleKey); this.sampleKeys.add(sampleKey); }
        else {
          this.failed += 1;
          this.sampleCounts.set(group, Math.max(0, (this.sampleCounts.get(group) ?? 1) - 1));
          this.lastError = String(error?.message ?? error).slice(0, 300);
        }
      } finally { this.pending.delete(sampleKey); }
    })();
    this.tasks.add(task);
    task.finally(() => this.tasks.delete(task)).catch(() => {});
  }

  async flush() { await Promise.all([...this.tasks]); }

  status() {
    return {
      enabled: this.enabled,
      captured: [...this.captured].sort(),
      pending: [...this.pending].sort(),
      sampleCounts: Object.fromEntries(this.sampleCounts),
      limits: { ...this.limits },
      failed: this.failed,
      lastError: this.lastError,
      directory: this.directory
    };
  }
}
