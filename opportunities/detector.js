import { calculateArbitrage } from '../arbitrage/calculator.js';
import { matchEvents } from '../matching/event_matcher.js';
import { matchMarkets } from '../matching/market_matcher.js';
import { normalizeMarketType } from '../normalization/markets.js';

export class OpportunityDetector {
  constructor({ bookmakerConnector, polymarketConnector, repository, getSettings }) {
    this.bookmakerConnector = bookmakerConnector;
    this.polymarketConnector = polymarketConnector;
    this.repository = repository;
    this.getSettings = getSettings;
    this.current = new Map();
  }

  async refresh() {
    const [bookmakerQuotes, orderbooks] = await Promise.all([
      this.bookmakerConnector.getQuotes(),
      this.polymarketConnector.getOrderBooks()
    ]);
    for (const quote of bookmakerQuotes) this.repository.recordQuote(this.bookmakerConnector.name, quote);
    for (const book of orderbooks) this.repository.recordOrderBook(book);

    const now = Date.now();
    const settings = this.getSettings();
    const drafts = [];
    for (const quote of bookmakerQuotes) {
      for (const orderbook of orderbooks) {
        if (!matchEvents(quote, orderbook) || !matchMarkets(quote.market, orderbook.market)) continue;
        const calculation = calculateArbitrage({
          bankRub: settings.bankRub,
          odds: quote.odds,
          asks: orderbook.asks,
          bookmakerMaxStakeRub: quote.maxStakeRub,
          bookmakerStakeStepRub: quote.stakeStepRub,
          maxBankPerOpportunityRub: settings.maxBankPerOpportunityRub,
          maxSingleOrderRub: settings.maxSingleOrderRub,
          usdcRubRate: settings.usdcRubRate,
          polymarketFeeRate: settings.polymarketFeeRate,
          minExecutableEdge: settings.minExecutableEdge,
          minPotentialProfitRub: settings.minPotentialProfitRub,
          minExecutableStakeRub: settings.minExecutableStakeRub,
          now,
          bookmakerTimestamp: quote.timestamp,
          polymarketTimestamp: orderbook.timestamp,
          receivedTimestamp: Math.max(quote.receivedTimestamp, orderbook.receivedTimestamp),
          processedTimestamp: now,
          maxQuoteAgeMs: settings.maxQuoteAgeMs
        });
        drafts.push({
          matchKey: `${quote.id}|${orderbook.id}|${normalizeMarketType(quote.market)}`,
          eventId: quote.id,
          marketId: orderbook.id,
          sport: quote.sport,
          league: quote.league,
          homeTeam: quote.homeTeam,
          awayTeam: quote.awayTeam,
          startsAt: quote.startsAt,
          marketType: normalizeMarketType(quote.market),
          bookmaker: { name: this.bookmakerConnector.name, outcome: quote.outcome, odds: quote.odds, url: quote.url },
          polymarket: { outcome: orderbook.outcome, tokenId: orderbook.tokenId, asks: orderbook.asks },
          sourceTimestamps: { bookmaker: quote.timestamp, polymarket: orderbook.sourceTimestamp ?? orderbook.timestamp },
          status: calculation.state,
          ...calculation
        });
      }
    }
    const disappearanceGraceMs = Math.max(settings.maxQuoteAgeMs * 3, 3_000);
    const opportunities = this.repository.syncOpportunities(drafts, now, { disappearanceGraceMs });
    this.current = new Map(opportunities.map((opportunity) => [opportunity.id, opportunity]));
    return opportunities;
  }

  get(id) {
    return this.current.get(id) ?? this.repository.getOpportunity(id);
  }

  list(options) {
    return this.repository.listOpportunities(options);
  }
}
