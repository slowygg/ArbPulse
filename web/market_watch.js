const MARKET_TYPES = new Map([
  ['winner', 'MATCH_WINNER'],
  ['match winner', 'MATCH_WINNER'],
  ['moneyline', 'MATCH_WINNER']
]);

const TEAM_ALIASES = new Map([
  ['spirit', 'team spirit'],
  ['team spirit', 'team spirit'],
  ['navi', 'natus vincere'],
  ['natus vincere', 'natus vincere'],
  ['g2', 'g2 esports'],
  ['g2 esports', 'g2 esports'],
  ['vitality', 'team vitality'],
  ['team vitality', 'team vitality'],
  ['falcons', 'team falcons'],
  ['team falcons', 'team falcons']
]);

function normalizeMarketType(value) {
  const name = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (name === 'match winner') return 'MATCH_WINNER';
  return MARKET_TYPES.get(name) ?? (String(value ?? '').trim().toUpperCase() === 'MATCH_WINNER' ? 'MATCH_WINNER' : 'UNKNOWN');
}

function normalizeTeamName(value) {
  const normalized = String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter((part) => !['team', 'esport', 'esports', 'gaming'].includes(part))
    .join(' ');
  return TEAM_ALIASES.get(normalized) ?? normalized;
}

export function finiteWatchNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

const text = (value) => String(value ?? '').trim().toLowerCase();
const id = (value) => String(value ?? '').trim();
const bookmaker = (row) => text(row?.bookmakerSlug ?? row?.bookmaker?.slug ?? row?.bookmaker?.name ?? row?.bookmaker);
const pmEvent = (row) => id(row?.polymarketEventId ?? row?.polymarket?.eventId);
const pmMarket = (row) => id(row?.polymarketMarketId ?? row?.polymarket?.marketId);
const bookmakerMarket = (row, preparation) => id(preparation ? row?.marketId : row?.bookmakerMarketId ?? row?.bookmaker?.marketId);

function exactRequired(left, right) {
  return left !== '' && right !== '' && left === right;
}

function sameWhenPresent(left, right) {
  return !left || !right || left === right;
}

function sameStart(left, right) {
  if (!left || !right) return true;
  const a = new Date(left).getTime();
  const b = new Date(right).getTime();
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

export function preparationMatchesOpportunity(preparation, opportunity) {
  if (!preparation || !opportunity) return false;
  if (!exactRequired(id(preparation.providerEventId), id(opportunity.providerEventId))) return false;
  if (!exactRequired(bookmaker(preparation), bookmaker(opportunity))) return false;
  if (!exactRequired(bookmakerMarket(preparation, true), bookmakerMarket(opportunity, false))) return false;
  if (normalizeMarketType(preparation.market) !== 'MATCH_WINNER' || normalizeMarketType(opportunity.marketType) !== 'MATCH_WINNER') return false;
  if (!exactRequired(pmEvent(preparation), pmEvent(opportunity))) return false;
  if (!exactRequired(pmMarket(preparation), pmMarket(opportunity))) return false;
  if (!exactRequired(normalizeTeamName(preparation.homeTeam), normalizeTeamName(opportunity.homeTeam))) return false;
  if (!exactRequired(normalizeTeamName(preparation.awayTeam), normalizeTeamName(opportunity.awayTeam))) return false;
  if (!sameWhenPresent(text(preparation.phase), text(opportunity.phase))) return false;
  if (!sameWhenPresent(text(preparation.discipline), text(opportunity.discipline ?? opportunity.sport))) return false;
  return sameStart(preparation.startsAt, opportunity.startsAt);
}

export function marketWatchRawEdge(preparation) {
  return finiteWatchNumber(preparation?.currentRawEdgeProximityPct);
}

function ranking(row) {
  const executable = row?.status === 'EXECUTABLE' ? 1 : 0;
  const oriented = row?.bookmaker?.orientationVerified === true ? 1 : 0;
  const age = finiteWatchNumber(row?.quoteAgeMs) ?? Number.POSITIVE_INFINITY;
  const edge = finiteWatchNumber(row?.rawArbRoiPct) ?? Number.NEGATIVE_INFINITY;
  return { executable, oriented, age, edge };
}

export function findPreparationOpportunity(preparation, opportunities = []) {
  const matches = opportunities.filter((row) => preparationMatchesOpportunity(preparation, row));
  matches.sort((left, right) => {
    const a = ranking(left), b = ranking(right);
    return b.executable - a.executable || b.oriented - a.oriented || a.age - b.age || b.edge - a.edge;
  });
  return matches[0] ?? null;
}

function serverEconomics(opportunity) {
  const values = {
    workingCapitalRub: finiteWatchNumber(opportunity?.workingCapitalRub),
    bookmakerStakeRub: finiteWatchNumber(opportunity?.bookmakerStakeRub),
    polymarketCostRub: finiteWatchNumber(opportunity?.polymarketCostRub),
    polymarketCostUsd: finiteWatchNumber(opportunity?.polymarketCostUsd ?? opportunity?.polymarketCostUsdc),
    polymarketShares: finiteWatchNumber(opportunity?.polymarketShares),
    guaranteedProfitRub: finiteWatchNumber(opportunity?.guaranteedProfitRub ?? opportunity?.executableGuaranteedProfit),
    previewRoiPct: finiteWatchNumber(opportunity?.previewRoiPct ?? opportunity?.executableGuaranteedRoiPct),
    bookmakerOdds: finiteWatchNumber(opportunity?.bookmaker?.odds),
    bestAsk: finiteWatchNumber(opportunity?.bestAsk ?? opportunity?.polymarketPrice),
    vwap: finiteWatchNumber(opportunity?.vwap),
    quoteAgeMs: finiteWatchNumber(opportunity?.quoteAgeMs),
    expiresAt: finiteWatchNumber(opportunity?.expiresAt)
  };
  const required = ['workingCapitalRub', 'bookmakerStakeRub', 'polymarketCostRub', 'guaranteedProfitRub', 'previewRoiPct'];
  return { values, complete: required.every((key) => values[key] !== null) };
}

export function buildMarketWatchPreview(preparation, opportunities = [], { maxQuoteAgeMs = 15_000 } = {}) {
  const opportunity = findPreparationOpportunity(preparation, opportunities);
  if (!opportunity) return { state: 'WAITING', actionable: false, opportunity: null, economics: null, blockers: ['NO CURRENT SERVER OPPORTUNITY'] };

  const blockers = [];
  const age = finiteWatchNumber(opportunity.quoteAgeMs);
  if (opportunity.status === 'STALE' || age === null || age < 0 || age > maxQuoteAgeMs) blockers.push('OPPORTUNITY STALE');
  if (opportunity.bookmaker?.orientationVerified !== true) blockers.push('ORIENTATION NOT VERIFIED');
  if (opportunity.status !== 'EXECUTABLE' && opportunity.status !== 'STALE') blockers.push(opportunity.reason ?? `SERVER STATUS ${opportunity.status ?? 'BLOCKED'}`);
  const economics = serverEconomics(opportunity);
  if (!economics.complete) blockers.push('SERVER ECONOMICS UNAVAILABLE');
  const actionable = blockers.length === 0 && opportunity.status === 'EXECUTABLE';
  return {
    state: actionable ? 'READY' : 'BLOCKED',
    actionable,
    opportunity,
    economics: actionable ? economics.values : null,
    blockers
  };
}
