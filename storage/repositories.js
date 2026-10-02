const parseOpportunity = (row) => {
  if (!row) return null;
  const snapshot = JSON.parse(row.snapshot);
  const episodeStartedAt = Number.isFinite(Number(snapshot.episodeStartedAt)) ? Number(snapshot.episodeStartedAt) : row.first_seen;
  const episodeExecutableLifetimeMs = Number.isFinite(Number(snapshot.episodeExecutableLifetimeMs))
    ? Number(snapshot.episodeExecutableLifetimeMs)
    : (row.executable_lifetime ?? 0);
  return {
  ...snapshot,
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
  episodeExecutableLifetimeMs,
  everExecutable: Boolean(row.ever_executable) || row.status === 'EXECUTABLE' || (row.executable_lifetime ?? 0) > 0,
  peakPotentialProfitRub: row.peak_potential_profit ?? 0,
  reasonDisappeared: row.reason_disappeared ?? null,
  // Match keys are intentionally stable. This duration is only the currently
  // observed episode, never a claim that separated reappearances were one
  // continuous executable window.
  episodeStartedAt,
  lifetimeMs: Math.max(0, row.last_seen - episodeStartedAt),
  totalObservedLifetimeMs: Math.max(0, row.last_seen - row.first_seen)
};
};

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
    this.lastQuotes = new Map();
    this.lastBooks = new Map();
  }

  transaction(work) {
    if (this.database.isTransaction) return work();
    this.database.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.database.exec('COMMIT'); return result; }
    catch (error) { this.database.exec('ROLLBACK'); throw error; }
  }

  recordSourceSnapshots(quotes, books) {
    // A scan is one atomic durable batch, not hundreds of WAL fsyncs. Clear
    // dedupe state on rollback so a failed batch can be faithfully retried.
    try { this.transaction(() => {
      for (const q of quotes) this.recordQuote(q.bookmakerName ?? q.sourceName ?? 'bookmaker', q);
      for (const b of books) this.recordOrderBook(b);
    }); } catch (error) { this.lastQuotes.clear(); this.lastBooks.clear(); throw error; }
  }

  getPreference(key, fallback = null) {
    const row = this.database.prepare('SELECT preference_value FROM app_preferences WHERE preference_key = ?').get(String(key));
    if (!row) return fallback;
    try { return JSON.parse(row.preference_value); } catch { return fallback; }
  }

  setPreference(key, value, now = Date.now()) {
    this.database.prepare(`INSERT INTO app_preferences (preference_key, preference_value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(preference_key) DO UPDATE SET preference_value = excluded.preference_value, updated_at = excluded.updated_at`)
      .run(String(key), JSON.stringify(value), now);
    return value;
  }

  recordQuote(source, quote) {
    if (!changedSnapshot(this.lastQuotes, `${source}|${quote.id}`, { ...quote, processedTimestamp: undefined })) return;
    this.database.prepare(`INSERT INTO quotes (source, source_timestamp, received_timestamp, processed_timestamp, payload)
      VALUES (?, ?, ?, ?, ?)`)
      .run(
        source,
        quote.timestamp ?? quote.sourceTimestamp ?? null,
        quote.receivedTimestamp ?? null,
        quote.processedTimestamp ?? quote.receivedTimestamp ?? Date.now(),
        JSON.stringify(quote)
      );
  }

  recordOrderBook(orderbook) {
    if (!changedSnapshot(this.lastBooks, orderbook.id, { ...orderbook, processedTimestamp: undefined })) return;
    this.database.prepare('INSERT INTO orderbooks (market_id, source_timestamp, payload) VALUES (?, ?, ?)')
      .run(orderbook.id, orderbook.timestamp, JSON.stringify(orderbook));
  }

  syncDiagnostics(items, now = Date.now()) {
    if (!this.database.isTransaction) return this.transaction(() => this.syncDiagnostics(items, now));
    const get = this.database.prepare('SELECT first_seen, check_count FROM diagnostics WHERE diagnostic_key = ?');
    const upsert = this.database.prepare(`INSERT INTO diagnostics
      (diagnostic_key, bookmaker, event_id, status, reason_code, first_seen, last_seen, check_count, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(diagnostic_key) DO UPDATE SET
        bookmaker = excluded.bookmaker,
        event_id = excluded.event_id,
        status = excluded.status,
        reason_code = excluded.reason_code,
        last_seen = excluded.last_seen,
        check_count = excluded.check_count,
        snapshot = excluded.snapshot`);
    for (const item of items) {
      const existing = get.get(item.diagnosticKey);
      const firstSeen = existing?.first_seen ?? now;
      const checkCount = (existing?.check_count ?? 0) + 1;
      const snapshot = { ...item, firstSeen, lastSeen: now, checkCount };
      upsert.run(item.diagnosticKey, item.bookmaker, item.eventId, item.status, item.reasonCode, firstSeen, now, checkCount, JSON.stringify(snapshot));
    }
    this.database.prepare('DELETE FROM diagnostics WHERE last_seen < ?').run(now - 7 * 24 * 60 * 60_000);
    return this.listDiagnostics();
  }

  listDiagnostics(limit = 100) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return this.database.prepare('SELECT snapshot FROM diagnostics ORDER BY last_seen DESC LIMIT ?').all(safeLimit)
      .map((row) => JSON.parse(row.snapshot));
  }

  syncOpportunities(drafts, now, { disappearanceGraceMs = 0, preserveUnseen = false, scopedOnly = false } = {}) {
    if (!this.database.isTransaction) return this.transaction(() => this.syncOpportunities(drafts, now, { disappearanceGraceMs, preserveUnseen, scopedOnly }));
    const seen = new Set();
    const changed = [];
    const getByKey = this.database.prepare('SELECT * FROM opportunities WHERE match_key = ?');
    const insert = this.database.prepare(`INSERT INTO opportunities
      (id, match_key, event_id, market_id, status, lifecycle_status, first_seen, last_seen, peak_edge, average_edge, update_count, max_executable, executable_lifetime, reason_disappeared, ever_executable, peak_potential_profit, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const update = this.database.prepare(`UPDATE opportunities SET status = ?, lifecycle_status = ?, last_seen = ?, peak_edge = ?, average_edge = ?, update_count = ?, max_executable = ?, executable_lifetime = ?, ever_executable = ?, peak_potential_profit = ?, reason_disappeared = NULL, snapshot = ?
      WHERE id = ?`);

    drafts.forEach((input) => {
      const draft = { ...input, qualityVersion: 2, qualityMeasuredSince: now, episodeStartedAt: now, episodeExecutableLifetimeMs: 0, measuredPeakEdge: input.executableEdge ?? 0, measuredPeakProfit: input.potentialProfitRub ?? 0 };
      draft.currentRawEdgePct = Number.isFinite(Number(input.rawArbRoiPct)) ? Number(input.rawArbRoiPct) : null;
      seen.add(draft.matchKey);
      const existing = getByKey.get(draft.matchKey);
      if (!existing) {
        const sequence = this.database.prepare("SELECT count(*) AS count FROM opportunities WHERE id LIKE ?").get(`ARB-${datePart(now)}-%`).count + 1;
        const id = `ARB-${datePart(now)}-${String(sequence).padStart(6, '0')}`;
        const maxExecutable = draft.maxExecutableRub ?? 0;
        const everExecutable = draft.status === 'EXECUTABLE' ? 1 : 0;
        const peakPotentialProfit = draft.potentialProfitRub ?? 0;
        draft.peakRawEdgePct = draft.currentRawEdgePct;
        const snapshot = JSON.stringify(draft);
        insert.run(id, draft.matchKey, draft.eventId, draft.marketId, draft.status, 'NEW', now, now, draft.executableEdge ?? 0, draft.executableEdge ?? 0, 1, maxExecutable, 0, null, everExecutable, peakPotentialProfit, snapshot);
        changed.push(parseOpportunity({ id, first_seen: now, last_seen: now, peak_edge: draft.executableEdge ?? 0, average_edge: draft.executableEdge ?? 0, update_count: 1, max_executable: maxExecutable, executable_lifetime: 0, lifecycle_status: 'NEW', reason_disappeared: null, ever_executable: everExecutable, peak_potential_profit: peakPotentialProfit, status: draft.status, snapshot }));
        return;
      }
      const old = parseOpportunity(existing);
      const reappeared = old.lifecycleStatus === 'DISAPPEARED';
      if (old.qualityVersion === 2 && !reappeared) {
        draft.qualityMeasuredSince = old.qualityMeasuredSince ?? old.firstSeen;
        draft.episodeStartedAt = old.episodeStartedAt ?? old.firstSeen;
        draft.measuredPeakEdge = Math.max(old.measuredPeakEdge ?? old.peakEdge, draft.measuredPeakEdge);
        draft.measuredPeakProfit = Math.max(old.measuredPeakProfit ?? old.peakPotentialProfitRub, draft.measuredPeakProfit);
      }
      const updateCount = reappeared ? 1 : old.updateCount + 1;
      const executableEdge = draft.executableEdge ?? 0;
      const peakEdge = reappeared ? executableEdge : Math.max(old.peakEdge, executableEdge);
      const averageEdge = reappeared ? executableEdge : (old.averageEdge * old.updateCount + executableEdge) / updateCount;
      const maxExecutableStakeRub = reappeared ? (draft.maxExecutableRub ?? 0) : Math.max(old.maxExecutableStakeRub, draft.maxExecutableRub ?? 0);
      const gap = Math.max(0, now - old.lastSeen);
      const consecutive = !reappeared && old.qualityVersion === 2 && old.lifecycleStatus !== 'DISAPPEARED' && old.status === 'EXECUTABLE' && draft.status === 'EXECUTABLE' && gap <= 5_000;
      // Keep the historic cumulative window for evidence, while the separate
      // episode field prevents a reappeared stable identity from looking like
      // one uninterrupted live opportunity.
      const executableLifetimeMs = (old.qualityVersion === 2 ? old.executableLifetimeMs : 0) + (consecutive ? gap : 0);
      draft.episodeExecutableLifetimeMs = reappeared
        ? 0
        : (old.episodeExecutableLifetimeMs ?? old.executableLifetimeMs ?? 0) + (consecutive ? gap : 0);
      const everExecutable = (old.qualityVersion === 2 && old.everExecutable) || draft.status === 'EXECUTABLE';
      const peakPotentialProfitRub = reappeared ? (draft.potentialProfitRub ?? 0) : Math.max(old.peakPotentialProfitRub, draft.potentialProfitRub ?? 0);
      draft.peakRawEdgePct = reappeared
        ? draft.currentRawEdgePct
        : Math.max(Number(old.peakRawEdgePct ?? old.rawArbRoiPct ?? -Infinity), Number(draft.currentRawEdgePct ?? -Infinity));
      const lifecycleStatus = reappeared
        ? 'NEW'
        : materialSignature(old) === materialSignature(draft) ? 'ACTIVE' : 'UPDATED';
      update.run(draft.status, lifecycleStatus, now, peakEdge, averageEdge, updateCount, maxExecutableStakeRub, executableLifetimeMs, everExecutable ? 1 : 0, peakPotentialProfitRub, JSON.stringify(draft), old.id);
      changed.push({ ...draft, id: old.id, firstSeen: old.firstSeen, lastSeen: now, peakEdge, averageEdge, updateCount, maxExecutableStakeRub, executableLifetimeMs, everExecutable, peakPotentialProfitRub, lifecycleStatus, reasonDisappeared: null, status: draft.status, lifetimeMs: now - draft.episodeStartedAt, totalObservedLifetimeMs: now - old.firstSeen });
    });

    if (preserveUnseen) return scopedOnly ? changed : this.listOpportunities({ includeStale: true });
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
      const executableLifetimeMs = opportunity.executableLifetimeMs;
      disappear.run(executableLifetimeMs, reason, JSON.stringify({ ...opportunity, lifecycleStatus: 'DISAPPEARED', executableLifetimeMs, reasonDisappeared: reason }), row.id);
    }
    return this.listOpportunities({ includeStale: true });
  }

  listOpportunities({ includeDisappeared = false, includeStale = includeDisappeared, seenSince = null } = {}) {
    const conditions = [];
    const parameters = [];
    if (Number.isFinite(seenSince)) { conditions.push('last_seen >= ?'); parameters.push(seenSince); }
    if (!includeDisappeared) conditions.push("lifecycle_status != 'DISAPPEARED'");
    if (!includeStale) conditions.push("status != 'STALE'");
    const sql = `SELECT * FROM opportunities${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''} ORDER BY json_extract(snapshot, '$.executableEdge') DESC, last_seen DESC`;
    return this.database.prepare(sql).all(...parameters).map(parseOpportunity);
  }

  getOpportunity(id) {
    return parseOpportunity(this.database.prepare('SELECT * FROM opportunities WHERE id = ?').get(id));
  }

  listOpportunityQuality(limit = 100) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const records = this.database.prepare('SELECT * FROM opportunities ORDER BY last_seen DESC LIMIT ?').all(safeLimit)
      .map(parseOpportunity)
      .map((opportunity) => qualityRecord(opportunity));
    // Global quality counters need identity/timing/status, not every historic
    // multi-level orderbook. Preserve the same qualityRecord semantics using a
    // compact projection; recent detail records above remain unchanged.
    const all = this.database.prepare(`SELECT id, status, lifecycle_status, first_seen, last_seen, ever_executable, executable_lifetime,
      json_object('sourceMode', json_extract(snapshot, '$.sourceMode'),
        'qualityVersion', json_extract(snapshot, '$.qualityVersion'),
        'qualityMeasuredSince', json_extract(snapshot, '$.qualityMeasuredSince'),
        'episodeStartedAt', json_extract(snapshot, '$.episodeStartedAt'),
        'polymarket', json_object('tokenId', json_extract(snapshot, '$.polymarket.tokenId'))) AS snapshot
      FROM opportunities`).all().map(parseOpportunity).map((opportunity) => qualityRecord(opportunity));
    const live = all.filter((item) => item.sourceMode === 'live' && item.qualityVersion === 2);
    const totalLifetime = all.reduce((sum, item) => sum + item.lifetimeMs, 0);
    return {
      generatedAt: Date.now(),
      stats: {
        observed: all.length,
        active: all.filter((item) => item.lifecycleStatus !== 'DISAPPEARED').length,
        disappeared: all.filter((item) => item.lifecycleStatus === 'DISAPPEARED').length,
        liveObserved: live.length,
        mockObserved: all.filter((item) => item.sourceMode === 'mock').length,
        unverifiedObserved: all.length - live.length - all.filter((item) => item.sourceMode === 'mock').length,
        everExecutable: live.filter((item) => item.everExecutable).length,
        actionableWindows: live.filter((item) => item.qualityOutcome === 'ACTIONABLE_WINDOW').length,
        fleeting: live.filter((item) => item.qualityOutcome === 'FLEETING').length,
        averageLifetimeMs: all.length ? totalLifetime / all.length : 0
      },
      records
    };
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

  listPaperExecutionsSince(resetAt = 0) {
    const timestamp = Number.isFinite(Number(resetAt)) ? Number(resetAt) : 0;
    return this.database.prepare("SELECT * FROM executions WHERE created_at >= ? AND json_extract(plan, '$.paperMode') = 1 ORDER BY created_at DESC")
      .all(timestamp).map(parseExecution);
  }

  listActiveExecutions() {
    return this.database.prepare("SELECT * FROM executions WHERE status IN ('READY', 'SUBMITTED', 'PARTIALLY_FILLED', 'POLYMARKET_SUBMITTED', 'POLYMARKET_PENDING', 'POLYMARKET_MATCHED', 'POLYMARKET_UNKNOWN') ORDER BY created_at DESC").all().map(parseExecution);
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

function qualityRecord(opportunity) {
  const active = opportunity.lifecycleStatus !== 'DISAPPEARED';
  const everExecutable = opportunity.everExecutable || opportunity.status === 'EXECUTABLE' || opportunity.executableLifetimeMs > 0;
  const measuredOutcome = active
    ? opportunity.status === 'EXECUTABLE' ? 'LIVE_EXECUTABLE' : 'MONITORING'
    : opportunity.executableLifetimeMs >= 3_000 ? 'ACTIONABLE_WINDOW'
      : everExecutable ? 'FLEETING' : 'NEVER_EXECUTABLE';
  const sourceMode = opportunity.sourceMode ?? (/mock/i.test(opportunity.polymarket?.tokenId ?? '') ? 'mock' : 'unknown');
  const dataOrigin = sourceMode === 'live' ? 'REAL_PAPER' : sourceMode === 'mock' ? 'DEMO' : 'UNVERIFIED_LEGACY';
  const qualityOutcome = sourceMode === 'mock' ? 'DEMO_ONLY' : opportunity.qualityVersion !== 2 || sourceMode !== 'live' ? 'UNVERIFIED_HISTORY' : measuredOutcome;
  return {
    id: opportunity.id,
    homeTeam: opportunity.homeTeam,
    awayTeam: opportunity.awayTeam,
    startsAt: opportunity.startsAt ?? null,
    discipline: opportunity.discipline ?? null,
    phase: opportunity.phase ?? null,
    marketType: opportunity.marketType ?? null,
    bookmaker: opportunity.bookmaker?.name ?? 'Bookmaker',
    status: opportunity.status,
    lifecycleStatus: opportunity.lifecycleStatus,
    orientationVerified: opportunity.bookmaker?.orientationVerified === true,
    orientationEvidence: opportunity.bookmaker?.orientationEvidence ?? 'NONE',
    qualityOutcome,
    sourceMode,
    dataOrigin,
    qualityVersion: opportunity.qualityVersion ?? 1,
    everExecutable,
    firstSeen: opportunity.qualityMeasuredSince ?? opportunity.firstSeen,
    lastSeen: opportunity.lastSeen,
    lifetimeMs: Math.max(0, opportunity.lastSeen - (opportunity.qualityMeasuredSince ?? opportunity.firstSeen)),
    executableLifetimeMs: opportunity.qualityVersion === 2 ? Math.min(opportunity.executableLifetimeMs, opportunity.lifetimeMs) : null,
    peakEdge: opportunity.measuredPeakEdge ?? opportunity.peakEdge,
    averageEdge: opportunity.averageEdge,
    rawArbRoiPct: opportunity.rawArbRoiPct ?? null,
    executableGuaranteedRoiPct: opportunity.executableGuaranteedRoiPct ?? null,
    executableGuaranteedProfit: opportunity.executableGuaranteedProfit ?? opportunity.potentialProfitRub ?? null,
    totalCapitalRequired: opportunity.totalCapitalRequired ?? opportunity.deployedRub ?? null,
    maxExecutableRub: opportunity.maxExecutableStakeRub,
    estimatedPnlRub: opportunity.measuredPeakProfit ?? opportunity.peakPotentialProfitRub ?? opportunity.potentialProfitRub ?? null,
    reasonDisappeared: opportunity.reasonDisappeared
  };
}

function changedSnapshot(cache, key, value) {
  const fingerprint = JSON.stringify(value);
  if (cache.get(key) === fingerprint) return false;
  cache.delete(key);
  cache.set(key, fingerprint);
  if (cache.size > 5_000) cache.delete(cache.keys().next().value);
  return true;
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
