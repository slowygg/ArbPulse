export const PAPER_STATS_RESET_KEY = 'paper_stats_reset_at';

export function readPaperStatsResetAt(repository) {
  const value = Number(repository.getPreference(PAPER_STATS_RESET_KEY, 0));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function resetPaperStats(repository, now = Date.now()) {
  const timestamp = Number(now);
  if (!Number.isFinite(timestamp) || timestamp <= 0) throw new Error('Invalid PAPER stats reset timestamp.');
  repository.setPreference(PAPER_STATS_RESET_KEY, timestamp, timestamp);
  return timestamp;
}

export function calculatePaperStats(executions, resetAt = 0) {
  const rows = executions.filter((item) => item.paperMode === true && item.status === 'FILLED' && Number(item.createdAt) >= resetAt);
  return {
    paperPnlRub: rows.reduce((sum, item) => sum + (Number(item.realizedPnlRub) || 0), 0),
    paperWins: rows.filter((item) => Number(item.realizedPnlRub) > 0).length,
    paperLosses: rows.filter((item) => Number(item.realizedPnlRub) < 0).length,
    paperFills: rows.length,
    paperStatsResetAt: resetAt || null
  };
}
