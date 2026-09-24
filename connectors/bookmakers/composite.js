import { BookmakerConnector } from './base.js';

export class CompositeBookmakerConnector extends BookmakerConnector {
  constructor(connectors = []) {
    super(connectors.map((connector) => connector.name).join(' + '));
    this.connectors = connectors;
  }

  async collect(method, options) {
    const sourceIds = {
      OddsPapi: ['oddspapi-rest'],
      'API-Sport': ['api-sport-rest', 'api-sport-websocket'],
      'Odds-API.io': ['odds-api-io-rest'],
      PulseScore: ['pulsescore-rest'],
      EsportsOdds: ['esports-odds-rest']
    };
    const connectors = this.connectors.filter((connector) => !options?.sourceName
      || (sourceIds[options.sourceName] ?? []).includes(connector.getStatus?.().source));
    const results = await Promise.allSettled(connectors.map((connector) => connector[method](options)));
    if (options?.force) {
      if (!connectors.length) throw new Error('The requested bookmaker data source is unavailable.');
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    return results.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
  }

  async getEvents(options) {
    return this.collect('getEvents', options);
  }

  async getQuotes(options) {
    return this.collect('getQuotes', options);
  }

  async getLimit(quote) {
    const sourceIds = { OddsPapi: 'oddspapi-rest', 'API-Sport': 'api-sport', 'Odds-API.io': 'odds-api-io-rest', PulseScore: 'pulsescore-rest', EsportsOdds: 'esports-odds-rest' };
    const connector = this.connectors.find((candidate) => candidate.getStatus?.().source?.startsWith(sourceIds[quote.sourceName]))
      ?? this.connectors.find((candidate) => candidate.name === quote.bookmakerName)
      ?? this.connectors.find((candidate) => candidate.getStatus?.().bookmakers?.includes(quote.bookmakerName));
    return connector?.getLimit(quote) ?? { maxStakeRub: quote.maxStakeRub, stakeStepRub: quote.stakeStepRub };
  }

  getStatus() {
    const sources = this.connectors.map((connector) => connector.getStatus?.() ?? { source: 'unknown', connected: true, bookmaker: connector.name });
    const bookmakers = [...new Set(sources.flatMap((source) => source.bookmakers ?? [source.bookmaker]).filter(Boolean))];
    return {
      source: 'multi-bookmaker',
      connected: sources.some((source) => source.connected),
      realtime: sources.some((source) => source.realtime),
      bookmaker: bookmakers.join(' + '),
      bookmakers,
      fixtureCount: sources.reduce((total, source) => total + (source.fixtureCount ?? 0), 0),
      lastSuccessAt: Math.max(0, ...sources.map((source) => source.lastSuccessAt ?? 0)) || null,
      degraded: sources.some((source) => !source.connected || source.quotaBlocked || source.lastError),
      quotaBlockedUntil: Math.max(0, ...sources.map((source) => source.quotaBlockedUntil ?? 0)) || null,
      nextRetryAt: sources.filter((source) => source.nextRetryAt > Date.now()).map((source) => source.nextRetryAt).sort((a, b) => a - b)[0] ?? null,
      lastError: sources.filter((source) => source.lastError).map((source) => source.lastError).join('; ') || null,
      sources
    };
  }
}
