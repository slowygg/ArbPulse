const HOMEPAGE_PATHS = new Set(['', '/']);

const asUrl = (value) => {
  if (!value) return null;
  try { return new URL(String(value)); } catch { return null; }
};

/**
 * Resolves only bookmaker links that are already present in source data.
 * This module intentionally contains no bookmaker URL templates.
 */
export function resolveBookmakerLink({
  bookmakerSlug,
  providerEventId,
  marketId,
  outcomeId,
  homeTeam,
  awayTeam,
  league,
  phase,
  sourceUrl
} = {}) {
  const source = sourceUrl && typeof sourceUrl === 'object' ? sourceUrl : { url: sourceUrl };
  const url = asUrl(source.outcomeUrl ?? source.selectionUrl ?? source.marketUrl ?? source.eventUrl ?? source.url);
  const explicitSpecificity = String(source.specificity ?? '').toUpperCase();
  if (!url) return {
    url: null,
    specificity: 'UNAVAILABLE',
    canPrefillSelection: false,
    canPrefillStake: false,
    reason: 'No bookmaker URL was provided by the source.'
  };
  const specificity = ['OUTCOME', 'MARKET', 'EVENT', 'HOMEPAGE'].includes(explicitSpecificity)
    ? explicitSpecificity
    : HOMEPAGE_PATHS.has(url.pathname.replace(/\/+$/, '')) ? 'HOMEPAGE' : 'EVENT';
  return {
    url: url.toString(),
    specificity,
    canPrefillSelection: source.canPrefillSelection === true && specificity === 'OUTCOME',
    canPrefillStake: source.canPrefillStake === true && specificity === 'OUTCOME',
    reason: specificity === 'HOMEPAGE' ? 'Only the bookmaker homepage is available; no event identity is encoded.' : `Source-provided ${specificity.toLowerCase()} link preserved.`,
    bookmakerSlug: bookmakerSlug ?? null,
    providerEventId: providerEventId ?? null,
    marketId: marketId ?? null,
    outcomeId: outcomeId ?? null,
    homeTeam: homeTeam ?? null,
    awayTeam: awayTeam ?? null,
    league: league ?? null,
    phase: phase ?? null
  };
}

