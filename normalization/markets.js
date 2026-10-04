const MARKET_TYPES = new Map([
  ['winner', 'MATCH_WINNER'],
  ['match winner', 'MATCH_WINNER'],
  ['moneyline', 'MATCH_WINNER'],
  ['map 1 winner', 'MAP_1_WINNER'],
  ['map1 winner', 'MAP_1_WINNER'],
  ['total maps', 'TOTAL_MAPS'],
  ['handicap', 'HANDICAP']
]);

// Canonical identity for the one supported whole-match winner market.
// Provider-specific labels and missing provider IDs must converge here only
// after the source adapter has positively identified the market type.
export const MATCH_WINNER_MARKET_ID = 'match-winner';

export function canonicalMatchWinnerMarketId(value) {
  const providerMarketId = String(value ?? '').trim();
  return providerMarketId || MATCH_WINNER_MARKET_ID;
}

export function normalizeMarketType(value) {
  const name = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return MARKET_TYPES.get(name) ?? 'UNKNOWN';
}
