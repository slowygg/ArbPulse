const aliases = new Map([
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

export function normalizeTeamName(value) {
  const normalized = String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter((part) => !['team', 'esport', 'esports', 'gaming'].includes(part))
    .join(' ');
  return aliases.get(normalized) ?? normalized;
}
