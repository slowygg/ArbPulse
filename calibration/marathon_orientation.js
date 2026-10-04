import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const finite = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const safe = (value, max = 300) => value === null || value === undefined || value === '' ? null : String(value).slice(0, max);
const normalize = (value) => String(value ?? '').trim().toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').replace(/\s+/g, ' ');
const marketIdentity = (value) => String(value ?? 'match-winner').trim().toLowerCase() || 'match-winner';

export const MARATHON_ORIENTATION_CLASSIFICATIONS = Object.freeze([
  'W1_HOME_W2_AWAY',
  'W1_AWAY_W2_HOME',
  'MISMATCH',
  'INCONCLUSIVE'
]);

export const BOOKMAKER_ORIENTATION_SLUGS = Object.freeze(['marathon', 'melbet', 'pari']);

const EVENT_VERIFIED_CLASSIFICATIONS = new Set(['W1_HOME_W2_AWAY', 'W1_AWAY_W2_HOME']);

/**
 * Validate the operator's confirmation against the exact preparation snapshot
 * that was displayed.  This is deliberately stricter than team membership:
 * a changed bookmaker, event, market, or normalized participant pair requires
 * a new confirmation instead of reusing the old click.
 */
export function validateEventOrientationConfirmation(event, payload = {}) {
  if (!event || payload.operatorConfirmed !== true) return { ok: false, error: 'EXPLICIT_TWO_TEAM_OBSERVATION_REQUIRED' };
  const expected = payload.expectedIdentity;
  if (!expected || typeof expected !== 'object') return { ok: false, error: 'EXACT_EVENT_IDENTITY_REQUIRED' };
  const expectedMarketId = String(expected.marketId ?? '').trim();
  const eventMarketId = String(event.marketId ?? '').trim();
  const identityMatches = expectedMarketId && eventMarketId
    && String(expected.bookmakerSlug ?? '').toLowerCase() === String(event.bookmakerSlug ?? '').toLowerCase()
    && String(expected.providerEventId ?? '') === String(event.providerEventId ?? '')
    && marketIdentity(expectedMarketId) === marketIdentity(eventMarketId)
    && normalize(expected.homeTeam) === normalize(event.homeTeam)
    && normalize(expected.awayTeam) === normalize(event.awayTeam)
    && normalize(expected.normalizedHomeTeam) === normalize(event.normalizedTeams?.home ?? event.homeTeam)
    && normalize(expected.normalizedAwayTeam) === normalize(event.normalizedTeams?.away ?? event.awayTeam);
  if (!identityMatches) return { ok: false, error: 'EVENT_IDENTITY_CHANGED' };
  const w1Team = safe(payload.w1Team);
  const w2Team = safe(payload.w2Team);
  const home = normalize(event.homeTeam);
  const away = normalize(event.awayTeam);
  if (!home || !away || home === away || !w1Team || !w2Team
    || new Set([normalize(w1Team), normalize(w2Team)]).size !== 2
    || ![home, away].includes(normalize(w1Team)) || ![home, away].includes(normalize(w2Team))) {
    return { ok: false, error: 'EXPLICIT_TWO_TEAM_OBSERVATION_REQUIRED' };
  }
  return { ok: true, w1Team, w2Team };
}

/**
 * Produces a resolver scoped to exact provider event identity and its two event
 * teams. It intentionally never generalizes an observation to another
 * Marathon event, even when the team names happen to be identical.
 */
export function createBookmakerEventOrientationResolver(observations = [], { bookmakers = BOOKMAKER_ORIENTATION_SLUGS } = {}) {
  const rows = Array.isArray(observations) ? observations.filter((row) => row && typeof row === 'object') : [];
  const byEvent = new Map();
  for (const row of rows) {
    const key = `${String(row.bookmakerSlug ?? row.bookmaker ?? 'marathon').toLowerCase()}|${String(row.providerEventId ?? '')}`;
    const group = byEvent.get(key) ?? []; group.push(row); byEvent.set(key, group);
  }
  return ({ bookmakerSlug, providerEventId, homeTeam, awayTeam, marketId, providerOutcomeKey } = {}) => {
    const bookmaker = String(bookmakerSlug ?? '').toLowerCase();
    if (!bookmakers.map((value) => String(value).toLowerCase()).includes(bookmaker)) return null;
    const outcomeKey = String(providerOutcomeKey ?? '').toLowerCase();
    if (outcomeKey !== 'w1' && outcomeKey !== 'w2') return null;
    const eventId = String(providerEventId ?? '');
    const home = normalize(homeTeam);
    const away = normalize(awayTeam);
    const market = marketIdentity(marketId);
    if (!eventId || !home || !away || home === away) return null;
    const valid = (byEvent.get(`${bookmaker}|${eventId}`) ?? []).filter((row) => {
      const recordedClassification = String(row.classification ?? classifyMarathonOrientation(row));
      const w1Team = normalize(row.w1Team ?? (recordedClassification === 'W1_HOME_W2_AWAY' ? row.homeTeam : recordedClassification === 'W1_AWAY_W2_HOME' ? row.awayTeam : null));
      const w2Team = normalize(row.w2Team ?? (recordedClassification === 'W1_HOME_W2_AWAY' ? row.awayTeam : recordedClassification === 'W1_AWAY_W2_HOME' ? row.homeTeam : null));
      return EVENT_VERIFIED_CLASSIFICATIONS.has(recordedClassification)
        && classifyMarathonOrientation(row) === recordedClassification
        && row.revoked !== true
        && String(row.bookmakerSlug ?? row.bookmaker ?? 'marathon').toLowerCase() === bookmaker
        && String(row.providerEventId ?? '') === eventId
        && marketIdentity(row.marketId) === market
        && normalize(row.homeTeam) === home
        && normalize(row.awayTeam) === away
        && w1Team && w2Team && w1Team !== w2Team
        && new Set([home, away]).has(w1Team) && new Set([home, away]).has(w2Team);
    });
    const classifications = new Set(valid.map((row) => row.classification));
    // Contradictory manual observations are evidence of uncertainty, not a
    // reason to select whichever row happens to be newest.
    if (classifications.size !== 1) return null;
    const observation = [...valid].sort((a, b) => (finite(b.verificationTimestamp) ?? finite(b.recordedAt) ?? 0) - (finite(a.verificationTimestamp) ?? finite(a.recordedAt) ?? 0))[0];
    const w1Home = observation.classification === 'W1_HOME_W2_AWAY';
    const teamIndex = outcomeKey === 'w1' ? (w1Home ? 0 : 1) : (w1Home ? 1 : 0);
    return {
      verified: true,
      teamIndex,
      evidence: 'MANUAL_EVENT_VERIFICATION',
      observationId: observation.observationId,
      verificationTimestamp: finite(observation.verificationTimestamp) ?? finite(observation.recordedAt),
      calibrationQuoteAgeMs: finite(observation.quoteAgeMs)
    };
  };
}

export function createMarathonEventOrientationResolver(observations = [], options = {}) {
  return createBookmakerEventOrientationResolver(observations, { ...options, bookmakers: ['marathon'] });
}

/**
 * Builds evidence-only Marathon pairs from normalized provider quotes.  This
 * intentionally runs before Polymarket matching: w1/w2 are provider outcome
 * identities, not team orientation.
 */
export function buildBookmakerOrientationCandidates(quotes = [], { now = Date.now(), maxQuoteAgeMs = 15_000, eventOrientationResolver = null, bookmakers = BOOKMAKER_ORIENTATION_SLUGS } = {}) {
  const grouped = new Map();
  for (const quote of Array.isArray(quotes) ? quotes : []) {
    const bookmakerSlug = String(quote?.bookmakerSlug ?? '').toLowerCase();
    if (!bookmakers.map((value) => String(value).toLowerCase()).includes(bookmakerSlug)) continue;
    const outcomeKey = String(quote.providerOutcomeKey ?? quote.outcomeId ?? '').toLowerCase();
    if (outcomeKey !== 'w1' && outcomeKey !== 'w2') continue;
    const providerEventId = quote.providerEventId ?? quote.eventId;
    if (!providerEventId) continue;
    const marketId = quote.marketId ?? quote.bookmakerMarketId ?? 'match-winner';
    const key = `${bookmakerSlug}|${providerEventId}|${marketId}`;
    const row = grouped.get(key) ?? {
      candidateId: `${bookmakerSlug.toUpperCase()}-${providerEventId}-${marketId}`,
      providerEventId: String(providerEventId),
      marketId,
      bookmaker: quote.bookmakerName ?? bookmakerSlug,
      bookmakerSlug,
      discipline: quote.discipline ?? quote.sport ?? null,
      phase: quote.phase ?? null,
      homeTeam: quote.homeTeam ?? null,
      awayTeam: quote.awayTeam ?? null,
      w1: null,
      w2: null,
      orientationVerified: false,
      actionable: false
    };
    const resolvedOrientation = quote.orientationVerified === true
      ? {
        verified: true,
        teamIndex: quote.outcome === quote.homeTeam ? 0 : quote.outcome === quote.awayTeam ? 1 : -1,
        evidence: quote.orientationEvidence,
        observationId: quote.orientationObservationId,
        verificationTimestamp: quote.orientationVerifiedAt
      }
      : typeof eventOrientationResolver === 'function'
        ? eventOrientationResolver({
          bookmakerSlug,
          providerEventId,
          homeTeam: quote.homeTeam,
          awayTeam: quote.awayTeam,
          marketId,
          providerOutcomeKey: outcomeKey
        })
        : null;
    const orientationVerified = resolvedOrientation?.verified === true && [0, 1].includes(resolvedOrientation.teamIndex)
      && resolvedOrientation.evidence === 'MANUAL_EVENT_VERIFICATION';
    const teams = [quote.homeTeam ?? null, quote.awayTeam ?? null];
    const version = {
      odds: Number.isFinite(Number(quote.odds)) ? Number(quote.odds) : null,
      sourceTimestamp: Number.isFinite(Number(quote.sourceTimestamp)) ? Number(quote.sourceTimestamp) : null,
      receivedTimestamp: Number.isFinite(Number(quote.receivedTimestamp ?? quote.receivedAt)) ? Number(quote.receivedTimestamp ?? quote.receivedAt) : null,
      outcome: orientationVerified ? teams[resolvedOrientation.teamIndex] : null,
      orientationVerified,
      orientationEvidence: orientationVerified ? resolvedOrientation.evidence : null,
      orientationObservationId: orientationVerified ? resolvedOrientation.observationId ?? null : null,
      orientationVerifiedAt: orientationVerified ? resolvedOrientation.verificationTimestamp ?? null : null
    };
    const previous = row[outcomeKey];
    const previousReceived = Number(previous?.receivedTimestamp ?? -Infinity);
    const received = Number(version.receivedTimestamp ?? -Infinity);
    if (!previous || received >= previousReceived) row[outcomeKey] = version;
    grouped.set(key, row);
  }
  return [...grouped.values()].filter((row) => row.w1 && row.w2).map((row) => {
    const ages = [row.w1, row.w2].map((version) => {
      if (!Number.isFinite(version.sourceTimestamp) || !Number.isFinite(version.receivedTimestamp)) return null;
      return Math.max(0, version.receivedTimestamp - version.sourceTimestamp);
    });
    const quoteAgeMs = ages.some((age) => age === null) ? null : Math.max(...ages);
    const fresh = quoteAgeMs !== null && quoteAgeMs <= maxQuoteAgeMs && row.w1.sourceTimestamp <= now && row.w2.sourceTimestamp <= now;
    const orientationVerified = row.w1.orientationVerified === true && row.w2.orientationVerified === true
      && row.w1.orientationEvidence === 'MANUAL_EVENT_VERIFICATION' && row.w2.orientationEvidence === 'MANUAL_EVENT_VERIFICATION';
    return {
      ...row,
      w1Odds: row.w1.odds,
      w2Odds: row.w2.odds,
      sourceTimestamp: [row.w1.sourceTimestamp, row.w2.sourceTimestamp].filter(Number.isFinite).sort((a, b) => a - b)[0] ?? null,
      receivedTimestamp: [row.w1.receivedTimestamp, row.w2.receivedTimestamp].filter(Number.isFinite).sort((a, b) => b - a)[0] ?? null,
      quoteAgeMs,
      freshness: fresh ? 'FRESH' : 'STALE',
      fresh,
      status: fresh ? 'FRESH' : 'STALE',
      orientationVerified,
      orientationEvidence: orientationVerified ? 'MANUAL_EVENT_VERIFICATION' : 'NONE',
      orientationObservationId: orientationVerified ? row.w1.orientationObservationId : null,
      orientationVerifiedAt: orientationVerified ? row.w1.orientationVerifiedAt : null,
      ...(orientationVerified ? { w1Team: row.w1.outcome, w2Team: row.w2.outcome } : {}),
      actionable: false
    };
  }).sort((a, b) => (a.fresh === b.fresh ? (a.quoteAgeMs ?? Infinity) - (b.quoteAgeMs ?? Infinity) : a.fresh ? -1 : 1));
}

export function buildMarathonOrientationCandidates(quotes = [], options = {}) {
  return buildBookmakerOrientationCandidates(quotes, { ...options, bookmakers: ['marathon'] });
}

export function classifyMarathonOrientation({ homeTeam, awayTeam, actualFirstOutcomeTeam, actualHomeOdds, actualAwayOdds, manualMappingConfirmed, w1Team, w2Team } = {}) {
  const home = normalize(homeTeam);
  const away = normalize(awayTeam);
  const first = normalize(actualFirstOutcomeTeam);
  const homeOdds = finite(actualHomeOdds);
  const awayOdds = finite(actualAwayOdds);
  // Independent participant observation can precede any arbitrage. No odds
  // are invented or used to infer identity in this explicitly confirmed mode.
  if (manualMappingConfirmed === true) {
    if (!home || !away || home === away || !normalize(w1Team) || !normalize(w2Team)) return 'INCONCLUSIVE';
    if (normalize(w1Team) === home && normalize(w2Team) === away) return 'W1_HOME_W2_AWAY';
    if (normalize(w1Team) === away && normalize(w2Team) === home) return 'W1_AWAY_W2_HOME';
    return 'MISMATCH';
  }
  if (!home || !away || home === away || !first || !(homeOdds > 1) || !(awayOdds > 1)) return 'INCONCLUSIVE';
  if (first === home) return 'W1_HOME_W2_AWAY';
  if (first === away) return 'W1_AWAY_W2_HOME';
  return 'MISMATCH';
}

function sanitizeObservation(input = {}, now = Date.now()) {
  const classification = MARATHON_ORIENTATION_CLASSIFICATIONS.includes(input.classification)
    ? input.classification
    : classifyMarathonOrientation(input);
  const recordedAt = finite(input.recordedAt) ?? now;
  const homeTeam = safe(input.homeTeam);
  const awayTeam = safe(input.awayTeam);
  const w1Team = classification === 'W1_HOME_W2_AWAY' ? homeTeam : classification === 'W1_AWAY_W2_HOME' ? awayTeam : null;
  const w2Team = classification === 'W1_HOME_W2_AWAY' ? awayTeam : classification === 'W1_AWAY_W2_HOME' ? homeTeam : null;
  return {
    schemaVersion: 1,
    observationId: safe(input.observationId) ?? `MAR-ORIENT-${recordedAt}-${safe(input.providerEventId) ?? 'unknown'}`,
    recordedAt,
    verificationTimestamp: finite(input.verificationTimestamp) ?? recordedAt,
    bookmakerSlug: safe(input.bookmakerSlug ?? input.bookmaker)?.toLowerCase() ?? 'marathon',
    providerEventId: safe(input.providerEventId),
    marketId: safe(input.marketId ?? input.bookmakerMarketId ?? 'match-winner'),
    phase: ['LIVE', 'PREMATCH'].includes(String(input.phase ?? '').toUpperCase()) ? String(input.phase).toUpperCase() : 'UNKNOWN',
    discipline: safe(input.discipline),
    homeTeam,
    awayTeam,
    w1Team,
    w2Team,
    manualMappingConfirmed: input.manualMappingConfirmed === true,
    w1Odds: finite(input.w1Odds),
    w2Odds: finite(input.w2Odds),
    sourceTimestamp: finite(input.sourceTimestamp),
    quoteAgeMs: finite(input.quoteAgeMs),
    actualFirstOutcomeTeam: safe(input.actualFirstOutcomeTeam),
    actualHomeOdds: finite(input.actualHomeOdds),
    actualAwayOdds: finite(input.actualAwayOdds),
    note: safe(input.note, 500),
    classification,
    orientationVerified: false,
    actionable: false
  };
}

export class MarathonOrientationStore {
  constructor({ file = 'data/calibration/marathon-orientation.jsonl', now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
  }

  append(input) {
    const row = sanitizeObservation(input, this.now());
    mkdirSync(dirname(this.file), { recursive: true });
    // This is intentionally append-only. No calibration observation changes
    // orientation safety or makes an opportunity actionable.
    appendFileSync(this.file, `${JSON.stringify(row)}\n`, 'utf8');
    return row;
  }

  list() {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }

  createEventOrientationResolver(options = {}) {
    return createMarathonEventOrientationResolver(this.list(), options);
  }

  report() {
    const rows = this.list();
    const count = (classification) => rows.filter((row) => row.classification === classification).length;
    return {
      totalChecks: rows.length,
      liveChecks: rows.filter((row) => row.phase === 'LIVE').length,
      prematchChecks: rows.filter((row) => row.phase === 'PREMATCH').length,
      w1HomeW2Away: count('W1_HOME_W2_AWAY'),
      w1AwayW2Home: count('W1_AWAY_W2_HOME'),
      mismatches: count('MISMATCH'),
      inconclusive: count('INCONCLUSIVE'),
      eventsChecked: new Set(rows.map((row) => row.providerEventId).filter(Boolean)).size,
      observations: rows
    };
  }
}

export class BookmakerOrientationStore {
  constructor({ file = 'data/calibration/bookmaker-orientation.jsonl', now = () => Date.now(), bookmakers = BOOKMAKER_ORIENTATION_SLUGS } = {}) {
    this.file = file;
    this.now = now;
    this.bookmakers = new Set(bookmakers.map((value) => String(value).toLowerCase()));
  }

  append(input) {
    const bookmakerSlug = String(input?.bookmakerSlug ?? input?.bookmaker ?? '').toLowerCase();
    if (!this.bookmakers.has(bookmakerSlug)) throw new Error('UNSUPPORTED_ORIENTATION_BOOKMAKER');
    const row = sanitizeObservation({ ...input, bookmakerSlug }, this.now());
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(row)}\n`, 'utf8');
    return row;
  }

  list() {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }

  createEventOrientationResolver(options = {}) {
    return createBookmakerEventOrientationResolver(this.list(), { ...options, bookmakers: [...this.bookmakers] });
  }

  report() {
    const rows = this.list();
    const count = (classification) => rows.filter((row) => row.classification === classification).length;
    return {
      totalChecks: rows.length,
      liveChecks: rows.filter((row) => row.phase === 'LIVE').length,
      prematchChecks: rows.filter((row) => row.phase === 'PREMATCH').length,
      w1HomeW2Away: count('W1_HOME_W2_AWAY'),
      w1AwayW2Home: count('W1_AWAY_W2_HOME'),
      mismatches: count('MISMATCH'),
      inconclusive: count('INCONCLUSIVE'),
      eventsChecked: new Set(rows.map((row) => `${row.bookmakerSlug}:${row.providerEventId}`).filter(Boolean)).size,
      observations: rows
    };
  }
}

export function sanitizeMarathonOrientationObservation(input, now = Date.now()) {
  return sanitizeObservation(input, now);
}
