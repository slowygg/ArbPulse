const parseOpportunity = (row) => row && ({
  ...JSON.parse(row.snapshot),
  id: row.id,
  firstSeen: row.first_seen,
  lastSeen: row.last_seen,
  peakEdge: row.peak_edge,
  averageEdge: row.average_edge,
  updateCount: row.update_count,
  status: row.status,
  lifecycleStatus: row.lifecycle_status ?? 'NEW',
  maxExecutableStakeRub: row.max_executable ?? 0,
  executableLifetimeMs: row.executable_lifetime ?? 0,
  reasonDisappeared: row.reason_disappeared ?? null,
  lifetimeMs: row.last_seen - row.first_seen
});

const parseExecution = (row) => row && ({
  ...JSON.parse(row.plan),
  id: row.id,
  opportunityId: row.opportunity_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  expiresAt: row.expires_at,
  status: row.status,
  plannedAmountRub: row.planned_amount,
  actualAmountRub: row.actual_amount,
  filledAmountRub: row.filled_amount,
  realizedPnlRub: row.realized_pnl,
  error: row.error
});

export class Repository {
  constructor(database) {
    this.database = database;
  }

  recordQuote(source, quote) {
    this.database.prepare(`INSERT INTO quotes (source, source_timestamp, received_timestamp, processed_timestamp, payload)
      VALUES (?, ?, ?, ?, ?)`)
      .run(source, quote.timestamp, quote.receivedTimestamp, quote.processedTimestamp, JSON.stringify(quote));
  }

  recordOrderBook(orderbook) {
    this.database.prepare('INSERT INTO orderbooks (market_id, source_timestamp, payload) VALUES (?, ?, ?)')
      .run(orderbook.id, orderbook.timestamp, JSON.stringify(orderbook));
  }

  syncOpportunities(drafts, now, { disappearanceGraceMs = 0 } = {}) {
    const seen = new Set();
    const getByKey = this.database.prepare('SELECT * FROM opportunities WHERE match_key = ?');
    const insert = this.database.prepare(`INSERT INTO opportunities
      (id, match_key, event_id, market_id, status, lifecycle_status, first_seen, last_seen, peak_edge, average_edge, update_count, max_executable, executable_lifetime, reason_disappeared, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const update = this.database.prepare(`UPDATE opportunities SET status = ?, lifecycle_status = ?, last_seen = ?, peak_edge = ?, average_edge = ?, update_count = ?, max_executable = ?, executable_lifetime = ?, reason_disappeared = NULL, snapshot = ?
      WHERE id = ?`);

    const persisted = drafts.map((draft) => {
      seen.add(draft.matchKey);
      const existing = getByKey.get(draft.matchKey);
      if (!existing) {
        const sequence = this.database.prepare("SELECT count(*) AS count FROM opportunities WHERE id LIKE ?").get(`ARB-${datePart(now)}-%`).count + 1;
        const id = `ARB-${datePart(now)}-${String(sequence).padStart(6, '0')}`;
        const snapshot = JSON.stringify(draft);
        const maxExecutable = draft.maxExecutableRub ?? 0;
        insert.run(id, draft.matchKey, draft.eventId, draft.marketId, draft.status, 'NEW', now, now, draft.executableEdge ?? 0, draft.executableEdge ?? 0, 1, maxExecutable, 0, null, snapshot);
        return parseOpportunity({ id, first_seen: now, last_seen: now, peak_edge: draft.executableEdge ?? 0, average_edge: draft.executableEdge ?? 0, update_count: 1, max_executable: maxExecutable, executable_lifetime: 0, lifecycle_status: 'NEW', reason_disappeared: null, status: draft.status, snapshot });
      }
      const old = parseOpportunity(existing);
      const updateCount = old.updateCount + 1;
      const executableEdge = draft.executableEdge ?? 0;
      const peakEdge = Math.max(old.peakEdge, executableEdge);
      const averageEdge = (old.averageEdge * old.updateCount + executableEdge) / updateCount;
      const maxExecutableStakeRub = Math.max(old.maxExecutableStakeRub, draft.maxExecutableRub ?? 0);
      const executableLifetimeMs = old.executableLifetimeMs + (old.status === 'EXECUTABLE' ? Math.max(0, now - old.lastSeen) : 0);
      const lifecycleStatus = old.lifecycleStatus === 'DISAPPEARED'
        ? 'NEW'
        : materialSignature(old) === materialSignature(draft) ? 'ACTIVE' : 'UPDATED';
      update.run(draft.status, lifecycleStatus, now, peakEdge, averageEdge, updateCount, maxExecutableStakeRub, executableLifetimeMs, JSON.stringify(draft), old.id);
      return { ...draft, id: old.id, firstSeen: old.firstSeen, lastSeen: now, peakEdge, averageEdge, updateCount, maxExecutableStakeRub, executableLifetimeMs, lifecycleStatus, reasonDisappeared: null, status: draft.status, lifetimeMs: now - old.firstSeen };
    });

    const active = this.database.prepare("SELECT * FROM opportunities WHERE lifecycle_status != 'DISAPPEARED'").all();
    const deferDisappearance = this.database.prepare("UPDATE opportunities SET status = 'STALE', lifecycle_status = 'ACTIVE', snapshot = ? WHERE id = ?");
    const disappear = this.database.prepare("UPDATE opportunities SET lifecycle_status = 'DISAPPEARED', executable_lifetime = ?, reason_disappeared = ?, snapshot = ? WHERE id = ?");
    for (const row of active) {
      if (seen.has(row.match_key)) continue;
      const opportunity = parseOpportunity(row);
      if (now - opportunity.lastSeen < disappearanceGraceMs) {
        deferDisappearance.run(JSON.stringify({
          ...opportunity,
          status: 'STALE',
          lifecycleStatus: 'ACTIVE',
          reason: 'Awaiting a fresh source update.'
        }), row.id);
        continue;
      }
      const reason = 'Market no longer matched or was unavailable.';
      const executableLifetimeMs = opportunity.executableLifetimeMs + (opportunity.status === 'EXECUTABLE' ? Math.max(0, now - opportunity.lastSeen) : 0);
      disappear.run(executableLifetimeMs, reason, JSON.stringify({ ...opportunity, lifecycleStatus: 'DISAPPEARED', executableLifetimeMs, reasonDisappeared: reason }), row.id);
    }
    return this.listOpportunities();
  }

  listOpportunities({ includeDisappeared = false } = {}) {
    const sql = includeDisappeared
      ? 'SELECT * FROM opportunities ORDER BY last_seen DESC'
      : "SELECT * FROM opportunities WHERE lifecycle_status != 'DISAPPEARED' ORDER BY json_extract(snapshot, '$.executableEdge') DESC, last_seen DESC";
    return this.database.prepare(sql).all().map(parseOpportunity);
  }

  getOpportunity(id) {
    return parseOpportunity(this.database.prepare('SELECT * FROM opportunities WHERE id = ?').get(id));
  }

  createExecution(execution) {
    this.database.prepare(`INSERT INTO executions
      (id, opportunity_id, created_at, updated_at, expires_at, status, planned_amount, filled_amount, plan)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(execution.id, execution.opportunityId, execution.createdAt, execution.createdAt, execution.expiresAt, execution.status, execution.plannedAmountRub, 0, JSON.stringify(execution));
    return execution;
  }

  getExecution(id) {
    return parseExecution(this.database.prepare('SELECT * FROM executions WHERE id = ?').get(id));
  }

  listExecutions() {
    return this.database.prepare('SELECT * FROM executions ORDER BY created_at DESC LIMIT 50').all().map(parseExecution);
  }

  updateExecution(id, changes) {
    const current = this.getExecution(id);
    if (!current) return null;
    const next = { ...current, ...changes, updatedAt: Date.now() };
    this.database.prepare(`UPDATE executions SET updated_at = ?, status = ?, actual_amount = ?, filled_amount = ?, realized_pnl = ?, error = ?, plan = ? WHERE id = ?`)
      .run(next.updatedAt, next.status, next.actualAmountRub ?? null, next.filledAmountRub ?? 0, next.realizedPnlRub ?? null, next.error ?? null, JSON.stringify(next), id);
    return next;
  }
}

function datePart(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10).replaceAll('-', '');
}

function materialSignature(opportunity) {
  const rounded = (value) => Number.isFinite(value) ? Number(value.toFixed(6)) : null;
  return JSON.stringify([
    opportunity.status,
    rounded(opportunity.bookmaker?.odds),
    rounded(opportunity.bestAsk),
    rounded(opportunity.vwap),
    rounded(opportunity.executableEdge),
    rounded(opportunity.potentialProfitRub),
    rounded(opportunity.maxExecutableRub),
    rounded(opportunity.bookmakerStakeRub),
    rounded(opportunity.polymarketCostUsdc)
  ]);
}
