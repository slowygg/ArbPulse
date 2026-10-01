import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const finite = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const safe = (value, max = 300) => value === null || value === undefined || value === '' ? null : String(value).slice(0, max);
const normalize = (value) => String(value ?? '').trim().toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').replace(/\s+/g, ' ');

export const MARATHON_ORIENTATION_CLASSIFICATIONS = Object.freeze([
  'W1_HOME_W2_AWAY',
  'W1_AWAY_W2_HOME',
  'MISMATCH',
  'INCONCLUSIVE'
]);

export function classifyMarathonOrientation({ homeTeam, awayTeam, actualFirstOutcomeTeam, actualHomeOdds, actualAwayOdds } = {}) {
  const home = normalize(homeTeam);
  const away = normalize(awayTeam);
  const first = normalize(actualFirstOutcomeTeam);
  const homeOdds = finite(actualHomeOdds);
  const awayOdds = finite(actualAwayOdds);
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
  return {
    schemaVersion: 1,
    observationId: safe(input.observationId) ?? `MAR-ORIENT-${recordedAt}-${safe(input.providerEventId) ?? 'unknown'}`,
    recordedAt,
    verificationTimestamp: finite(input.verificationTimestamp) ?? recordedAt,
    providerEventId: safe(input.providerEventId),
    phase: ['LIVE', 'PREMATCH'].includes(String(input.phase ?? '').toUpperCase()) ? String(input.phase).toUpperCase() : 'UNKNOWN',
    discipline: safe(input.discipline),
    homeTeam: safe(input.homeTeam),
    awayTeam: safe(input.awayTeam),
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

export function sanitizeMarathonOrientationObservation(input, now = Date.now()) {
  return sanitizeObservation(input, now);
}
