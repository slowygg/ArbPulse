/**
 * Shared alert filter logic for Telegram and Web UI.
 * Pure ES module - no Node.js dependencies, works in both environments.
 */

// Canonical bookmaker names as they appear in opportunity.bookmaker.name
export const KNOWN_BOOKMAKERS = [
  'BetBoom',
  'MelBet',
  'PARI',
  'Marathon'
];

// Canonical source names as they appear in opportunity.bookmaker.sourceName
export const KNOWN_SOURCE_NAMES = [
  'API-Sport'
];

// Canonical disciplines inferred by the project's normalization
export const KNOWN_DISCIPLINES = [
  'cs2',
  'dota2'
];
export const KNOWN_PHASES = ['live', 'prematch'];

/**
 * Normalize a bookmaker identifier for comparison.
 * Handles API-Sport bookmaker display names and the canonical source name.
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

  // Fallback for legacy persisted opportunities that predate explicit discipline metadata.
  const description = `${opportunity.sport ?? ''} ${opportunity.league ?? ''} ${opportunity.slug ?? ''}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ');

  if (/\b(cs2|csgo|counter strike)\b/.test(description)) return 'cs2';
  if (/\b(dota2|dota 2)\b/.test(description)) return 'dota2';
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
export function matchesPhaseFilter(opportunity, allowedPhases = []) {
  if (!allowedPhases.length) return true;
  const phase = String(opportunity?.phase ?? '').trim().toLowerCase();
  return new Set(allowedPhases.map((value) => String(value).toLowerCase())).has(phase);
}

export function matchesAlertFilters(opportunity, { bookmakers = [], disciplines = [], phases = [] } = {}) {
  return matchesBookmakerFilter(opportunity, bookmakers)
    && matchesDisciplineFilter(opportunity, disciplines)
    && matchesPhaseFilter(opportunity, phases);
}

/**
 * Get display label for a discipline code.
 */
export function getDisciplineLabel(code) {
  const labels = {
    cs2: 'CS2',
    dota2: 'Dota 2'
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
