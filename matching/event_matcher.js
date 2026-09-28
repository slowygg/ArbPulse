import { normalizeTeamName } from '../normalization/teams.js';

export function matchEvents(bookmakerEvent, polymarketEvent) {
  const bookmakerTeams = [normalizeTeamName(bookmakerEvent.homeTeam), normalizeTeamName(bookmakerEvent.awayTeam)].sort();
  const polymarketTeams = [normalizeTeamName(polymarketEvent.homeTeam), normalizeTeamName(polymarketEvent.awayTeam)].sort();
  if (bookmakerTeams.some((team) => !team) || bookmakerTeams[0] === bookmakerTeams[1]) return false;
  if (bookmakerTeams.join('|') !== polymarketTeams.join('|')) return false;
  if (normalizeSport(bookmakerEvent.sport, bookmakerEvent.league) !== normalizeSport(polymarketEvent.sport, polymarketEvent.league)) return false;
  const bookmakerDiscipline = esportsDiscipline(bookmakerEvent);
  const polymarketDiscipline = esportsDiscipline(polymarketEvent);
  if (bookmakerDiscipline && polymarketDiscipline && bookmakerDiscipline !== polymarketDiscipline) return false;
  const bookmakerPhase = eventPhase(bookmakerEvent);
  const polymarketPhase = eventPhase(polymarketEvent);
  if (bookmakerPhase && polymarketPhase && bookmakerPhase !== polymarketPhase) return false;
  const bookmakerStart = Date.parse(bookmakerEvent.startsAt);
  const polymarketStart = Date.parse(polymarketEvent.startsAt);
  return Number.isFinite(bookmakerStart) && Number.isFinite(polymarketStart)
    && Math.abs(bookmakerStart - polymarketStart) <= 2 * 60 * 60_000;
}

function eventPhase(event) {
  const explicit = String(event?.phase ?? '').toLowerCase();
  if (['live', 'prematch'].includes(explicit)) return explicit;
  const status = String(event?.providerRawStatus ?? event?.status ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (['inprogress', 'live'].includes(status)) return 'live';
  if (['notstarted', 'pending', 'scheduled', 'upcoming'].includes(status)) return 'prematch';
  return null;
}

function esportsDiscipline(event) {
  if (['cs2', 'dota2'].includes(event?.discipline)) return event.discipline;
  const description = `${event.sport ?? ''} ${event.league ?? ''} ${event.slug ?? ''}`.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  if (/\b(cs2|csgo|counter strike)\b/.test(description)) return 'cs2';
  if (/\b(dota2|dota 2)\b/.test(description)) return 'dota2';
  return null;
}

function normalizeSport(value, league) {
  const sport = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const competition = `${sport} ${String(league ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
  return sport.includes('esport') || /\b(cs2|counter strike|dota 2)\b/.test(competition)
    ? 'esports'
    : sport;
}
