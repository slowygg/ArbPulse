const MARKET_TYPES = new Map([
  ['winner', 'MATCH_WINNER'],
  ['match winner', 'MATCH_WINNER'],
  ['moneyline', 'MATCH_WINNER'],
  ['map 1 winner', 'MAP_1_WINNER'],
  ['map1 winner', 'MAP_1_WINNER'],
  ['total maps', 'TOTAL_MAPS'],
  ['handicap', 'HANDICAP']
]);

export function normalizeMarketType(value) {
  const name = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return MARKET_TYPES.get(name) ?? 'UNKNOWN';
}
