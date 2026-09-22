const parseOpportunity = (row) => row && ({
  ...JSON.parse(row.snapshot),
  id: row.id,
  firstSeen: row.first_seen,
  lastSeen: row.last_seen,
  peakEdge: row.peak_edge,
  averageEdge: row.average_edge,
  updateCount: row.update_count,
  status: row.status,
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

  syncOpportunities(drafts, now) {
    const seen = new Set();
    const getByKey = this.database.prepare('SELECT * FROM opportunities WHERE match_key = ?');
    const insert = this.database.prepare(`INSERT INTO opportunities
      (id, match_key, event_id, market_id, status, first_seen, last_seen, peak_edge, average_edge, update_count, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const update = this.database.prepare(`UPDATE opportunities SET status = ?, last_seen = ?, peak_edge = ?, average_edge = ?, update_count = ?, snapshot = ?
      WHERE id = ?`);

    const persisted = drafts.map((draft) => {
      seen.add(draft.matchKey);
      const existing = getByKey.get(draft.matchKey);
      if (!existing) {
        const sequence = this.database.prepare("SELECT count(*) AS count FROM opportunities WHERE id LIKE ?").get(`ARB-${datePart(now)}-%`).count + 1;
        const id = `ARB-${datePart(now)}-${String(sequence).padStart(6, '0')}`;
        const snapshot = JSON.stringify(draft);
        insert.run(id, draft.matchKey, draft.eventId, draft.marketId, draft.status, now, now, draft.executableEdge ?? 0, draft.executableEdge ?? 0, 1, snapshot);
        return parseOpportunity({ id, first_seen: now, last_seen: now, peak_edge: draft.executableEdge ?? 0, average_edge: draft.executableEdge ?? 0, update_count: 1, status: draft.status, snapshot });
      }
      const old = parseOpportunity(existing);
      const updateCount = old.updateCount + 1;
      const executableEdge = draft.executableEdge ?? 0;
      const peakEdge = Math.max(old.peakEdge, executableEdge);
      const averageEdge = (old.averageEdge * old.updateCount + executableEdge) / updateCount;
      update.run(draft.status, now, peakEdge, averageEdge, updateCount, JSON.stringify(draft), old.id);
      return { ...draft, id: old.id, firstSeen: old.firstSeen, lastSeen: now, peakEdge, averageEdge, updateCount, status: draft.status, lifetimeMs: now - old.firstSeen };
    });

    const active = this.database.prepare("SELECT * FROM opportunities WHERE status IN ('THEORETICAL', 'VERIFIED', 'EXECUTABLE', 'STALE')").all();
    const disappear = this.database.prepare("UPDATE opportunities SET status = 'DISAPPEARED', snapshot = ? WHERE id = ?");
    for (const row of active) {
      if (seen.has(row.match_key)) continue;
      const opportunity = parseOpportunity(row);
      disappear.run(JSON.stringify({ ...opportunity, status: 'DISAPPEARED', reasonDisappeared: 'Market no longer matched or was unavailable.' }), row.id);
    }
    return persisted;
  }

  listOpportunities({ includeDisappeared = false } = {}) {
    const sql = includeDisappeared
      ? 'SELECT * FROM opportunities ORDER BY last_seen DESC'
      : "SELECT * FROM opportunities WHERE status != 'DISAPPEARED' ORDER BY json_extract(snapshot, '$.executableEdge') DESC, last_seen DESC";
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
