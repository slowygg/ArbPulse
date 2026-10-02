const esc = (value) => String(value ?? '—').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (value) => value === null || value === undefined ? '—' : esc(value);

export function renderPreparationQueue(report) {
  const card = (e) => `<article class="marathon-orientation-card">
    <b>${esc(e.bookmaker)} · ${esc(e.homeTeam)} — ${esc(e.awayTeam)}</b>
    <p>${esc(e.phase)} · ${esc(e.state)} · ${esc(e.market)} · event ${esc(e.providerEventId)}</p>
    <p>Book ${e.bookmakerFresh ? 'FRESH' : 'STALE'} · PM ${e.polymarketFresh ? 'FRESH' : 'STALE'} · PM event ${esc(e.polymarketEventId)} / market ${esc(e.polymarketMarketId)}</p>
    <p>${(e.providerOutcomes ?? []).map((q) => `${esc(q.sourceKey)} @ ${num(q.odds)} · ${num(q.sourceAgeMs)}ms`).join(' | ')}</p>
    <p>${e.outcomes.map((o) => `${esc(o.team)} → token ${esc(o.tokenId)} (${o.fresh ? 'FRESH' : 'STALE'})`).join(' · ')}</p>
    <p>${e.orientationVerified ? e.orientations.map((o) => `${esc(o.sourceKey)} → ${esc(o.team)}`).join(' · ') + ' · VERIFIED FOR THIS EVENT ONLY' : 'Check both participant identities in the bookmaker UI, not by odds or array order.'}</p>
    ${!e.orientationVerified ? `<button data-preparation-map="${esc(e.preparationId)}" data-reverse="false">W1 = ${esc(e.homeTeam)} / W2 = ${esc(e.awayTeam)}</button>
    <button data-preparation-map="${esc(e.preparationId)}" data-reverse="true">W1 = ${esc(e.awayTeam)} / W2 = ${esc(e.homeTeam)}</button>` : ''}
    ${e.bookmakerLink?.url ? `<a href="${esc(e.bookmakerLink.url)}" target="_blank" rel="noopener noreferrer">OPEN ${esc(e.bookmakerLink.specificity)}</a>` : 'Navigation unavailable'}
    <p>Homepage does not open the event. Find the exact event manually before confirming.</p>
    <button data-preparation-window="${esc(e.preparationId)}" data-prepared="${e.bookmakerWindowPrepared ? 'true' : 'false'}">${e.bookmakerWindowPrepared ? 'WINDOW PREPARED · undo' : 'CONFIRM EXACT EVENT ALREADY OPEN'}</button>
    </article>`;
  const prominent = report.prominent ?? [];
  const rest = report.events.filter((e) => !prominent.some((p) => p.preparationId === e.preparationId));
  return `<p>LIVE PREPARED: ${report.preparedLiveEvents}/${report.matchedLiveEvents} (${report.preparedCoveragePct === null ? 'N/A' : report.preparedCoveragePct.toFixed(1) + '%'})</p>
    ${prominent.length ? prominent.map(card).join('') : '<p>No active exact event pairs. No orientation is inferred.</p>'}
    ${rest.length ? `<details><summary>${rest.length} other / stale events</summary>${rest.map(card).join('')}</details>` : ''}`;
}
