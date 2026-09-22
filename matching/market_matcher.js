import { normalizeMarketType } from '../normalization/markets.js';

export function matchMarkets(bookmakerMarket, polymarketMarket) {
  return normalizeMarketType(bookmakerMarket) === normalizeMarketType(polymarketMarket);
}
