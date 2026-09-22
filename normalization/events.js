import { normalizeTeamName } from './teams.js';

export function normalizedEventKey({ sport, league, homeTeam, awayTeam, startsAt }) {
  const teams = [normalizeTeamName(homeTeam), normalizeTeamName(awayTeam)].sort();
  const day = new Date(startsAt).toISOString().slice(0, 10);
  return [String(sport).toLowerCase(), String(league).toLowerCase(), ...teams, day].join('|');
}
