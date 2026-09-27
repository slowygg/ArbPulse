/**
 * Shared alert filter logic for Telegram and Web UI.
 * Pure ES module - no Node.js dependencies, works in both environments.
 */

// Canonical bookmaker names as they appear in opportunity.bookmaker.name
export const KNOWN_BOOKMAKERS = [
  'BetBoom',
  'MelBet',
  'Pinnacle',
  'PARI',
  'Marathon',
  'EO Market Consensus'
];

// Canonical source names as they appear in opportunity.bookmaker.sourceName
export const KNOWN_SOURCE_NAMES = [
  'API-Sport',
  'OddsPapi',
  'Odds-API.io',
  'PulseScore',
  'EsportsOdds'
];

// Canonical disciplines inferred by the project's normalization
export const KNOWN_DISCIPLINES = [
  'cs2',
  'dota2',
  'lol',
  'valorant'
];

/**
 * Normalize a bookmaker identifier for comparison.
 * Handles both display names (BetBoom, MelBet, Pinnacle) and source names (API-Sport, OddsPapi).
 */
export function normalizeBookmakerId(value) {
  if (!value) return '';
  return String(value).trim().toLowerCase();
}

/**
 * Check if an opportunity matches the selected bookmaker filters.
 * Matches against both bookmaker.name and bookmaker.sourceName.
 * Empty filters = allow all.
 */
export function matchesBookmakerFilter(opportunity, allowedBookmakers = []) {
  if (!allowedBookmakers.length) return true;
  const bm = opportunity?.bookmaker;
  if (!bm) return false;

  const name = normalizeBookmakerId(bm.name);
  const sourceName = normalizeBookmakerId(bm.sourceName);

  const allowed = new Set(allowedBookmakers.map(normalizeBookmakerId));
  return allowed.has(name) || allowed.has(sourceName);
}

/**
 * Infer discipline from an opportunity using the project's canonical logic.
 * Mirrors esportsDiscipline() from matching/event_matcher.js
 */
export function inferDiscipline(opportunity) {
  if (!opportunity) return null;

  if (['cs2', 'dota2'].includes(opportunity.discipline)) return opportunity.discipline;

  // 1. Explicit sourceName mapping (most reliable)
  const sourceName = opportunity.bookmaker?.sourceName ?? opportunity.sourceName;
  if (sourceName === 'EsportsOdds') return 'cs2';
  if (sourceName === 'OddsPapi') {
    const sportId = opportunity.sportId ?? opportunity.bookmaker?.sportId;
    return ({ 16: 'dota2', 17: 'cs2', 18: 'lol' })[Number(sportId)] ?? null;
  }

  // 2. Fallback: infer from sport/league text (same regex as event_matcher.js)
  const description = `${opportunity.sport ?? ''} ${opportunity.league ?? ''} ${opportunity.slug ?? ''}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ');

  if (/\b(cs2|csgo|counter strike)\b/.test(description)) return 'cs2';
  if (/\b(dota2|dota 2)\b/.test(description)) return 'dota2';
  if (/\b(lol|league of legends)\b/.test(description)) return 'lol';
  if (/\b(valorant|val)\b/.test(description)) return 'valorant';

  return null;
}

/**
 * Check if an opportunity matches the selected discipline filters.
 * Empty filters = allow all.
 */
export function matchesDisciplineFilter(opportunity, allowedDisciplines = []) {
  if (!allowedDisciplines.length) return true;
  const discipline = inferDiscipline(opportunity);
  if (!discipline) return false;
  const allowed = new Set(allowedDisciplines.map(d => String(d).toLowerCase()));
  return allowed.has(discipline);
}

/**
 * Combined filter check - matches both bookmaker and discipline filters.
 * Empty filters = allow all for that category.
 */
export function matchesAlertFilters(opportunity, { bookmakers = [], disciplines = [] } = {}) {
  return matchesBookmakerFilter(opportunity, bookmakers)
    && matchesDisciplineFilter(opportunity, disciplines);
}

/**
 * Get display label for a discipline code.
 */
export function getDisciplineLabel(code) {
  const labels = {
    cs2: 'CS2',
    dota2: 'Dota 2',
    lol: 'League of Legends',
    valorant: 'Valorant'
  };
  return labels[code] ?? code;
}

/**
 * Get display label for a bookmaker (normalizes known variants).
 */
export function getBookmakerLabel(name) {
  // Already in display form, just return
  return name;
}
