import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const BOOKMAKERS = Object.freeze({ betboom: 'BetBoom', marathon: 'Marathon', melbet: 'MelBet', pari: 'PARI' });
const CONTROL_BOOKMAKERS = Object.freeze(['melbet', 'pari']);
const SCALAR_KEYS = Object.freeze([
  'id', 'marketId', 'key', 'slug', 'code', 'name', 'title', 'type', 'argument', 'scope',
  'hasArgument', 'oddsStage', 'stage', 'period', 'updatedAt', 'changedAt', 'dateUpdateMs',
  'isBettingActive', 'isActive', 'active', 'suspended', 'isSuspended', 'teamId', 'participantId',
  'homeAway', 'factor', 'odds', 'value'
]);

const scalar = (value, maxLength = 300) => {
  if (value === null || value === undefined || typeof value === 'object') return undefined;
  if (typeof value === 'string') return value.slice(0, maxLength);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  return undefined;
};

const localized = (value) => typeof value === 'string' ? value : scalar(value?.en ?? value?.ru);
const array = (value) => Array.isArray(value) ? value : Object.values(value ?? {});

function pickScalars(value, keys = SCALAR_KEYS) {
  const result = {};
  for (const key of keys) {
    const picked = scalar(value?.[key]);
    if (picked !== undefined) result[key] = picked;
  }
  return result;
}

function sanitizeStake(stake, index, { maxFields = 32 } = {}) {
  const result = pickScalars(stake);
  if (localized(stake?.name) !== undefined) result.name = localized(stake.name);
  if (localized(stake?.title) !== undefined) result.title = localized(stake.title);
  if (localized(stake?.type) !== undefined) result.type = localized(stake.type);
  result.index = index;
  if (stake?.lines !== undefined) {
    result.lineCount = array(stake.lines).length;
    result.lines = array(stake.lines).slice(0, maxFields).map((line) => pickScalars(line));
    if (array(stake.lines).length > maxFields) result.linesTruncated = true;
  }
  return result;
}

function sanitizeMarket(market, index, { maxOutcomes = 32 } = {}) {
  const result = pickScalars(market);
  if (localized(market?.name) !== undefined) result.name = localized(market.name);
  if (localized(market?.title) !== undefined) result.title = localized(market.title);
  if (localized(market?.type) !== undefined) result.type = localized(market.type);
  const stakes = array(market?.stakes ?? market?.outcomes);
  result.index = index;
  result.stakeCount = stakes.length;
  result.outcomeCount = stakes.length;
  result.stakes = stakes.slice(0, maxOutcomes).map((stake, stakeIndex) => sanitizeStake(stake, stakeIndex));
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
  const markets = array(board.markets);
  sample.marketCount = markets.length;
  sample.markets = markets.slice(0, maxMarkets).map((market, index) => sanitizeMarket(market, index, { maxOutcomes }));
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
    maxOutcomes = 32
  } = {}) {
    this.directory = directory;
    this.enabled = enabled === true && paperMode === true && liveTradingEnabled !== true && autoExecution !== true;
    this.maxMarkets = maxMarkets;
    this.maxOutcomes = maxOutcomes;
    this.pending = new Set();
    this.captured = new Set();
    this.failed = 0;
    this.lastError = null;
    this.tasks = new Set();
  }

  fileFor(slug) {
    return join(this.directory, `${slug === 'melbet' || slug === 'pari' ? `control-${slug}` : slug}.json`);
  }

  async captureMatch(match, { event = null, capturedAt = Date.now() } = {}) {
    if (!this.enabled) return;
    const available = Object.keys(BOOKMAKERS).filter((slug) => match?.oddsBk?.[slug]);
    for (const slug of ['betboom', 'marathon']) {
      if (available.includes(slug)) this.schedule(slug, match, { event, capturedAt });
    }
    if (!this.captured.has('control-melbet') && !this.pending.has('control-melbet')) {
      const control = CONTROL_BOOKMAKERS.find((slug) => available.includes(slug));
      if (control) this.schedule(`control-${control}`, match, { event, capturedAt, bookmakerSlug: control });
    }
  }

  schedule(fileKey, match, { event, capturedAt, bookmakerSlug = fileKey } = {}) {
    if (this.pending.has(fileKey) || this.captured.has(fileKey)) return;
    const path = this.fileFor(bookmakerSlug);
    if (existsSync(path)) {
      this.captured.add(fileKey);
      return;
    }
    const sample = sanitizeApiSportRawMarketSample(match, bookmakerSlug, {
      event, capturedAt, maxMarkets: this.maxMarkets, maxOutcomes: this.maxOutcomes
    });
    if (!sample) return;
    this.pending.add(fileKey);
    const task = (async () => {
      try {
        await mkdir(this.directory, { recursive: true });
        await writeFile(path, `${JSON.stringify(sample, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
        this.captured.add(fileKey);
      } catch (error) {
        if (error?.code === 'EEXIST') this.captured.add(fileKey);
        else { this.failed += 1; this.lastError = String(error?.message ?? error).slice(0, 300); }
      } finally { this.pending.delete(fileKey); }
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
      failed: this.failed,
      lastError: this.lastError,
      directory: this.directory
    };
  }
}
