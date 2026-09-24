// Read-only local smoke check: never loads credentials, prepares a plan, or sends notifications.
const baseUrl = new URL(process.env.ARBPULSE_CHECK_URL ?? 'http://127.0.0.1:8787');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(baseUrl.hostname)) throw new Error('This check only accepts a local server.');
const request = async (path) => {
  const response = await fetch(new URL(path, baseUrl), { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`Local API returned HTTP ${response.status}`);
  return response.json();
};
try {
  const health = await request('/api/health');
  const streamUrl = new URL('/ws/opportunities', baseUrl);
  streamUrl.protocol = baseUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  const stream = await new Promise((resolve, reject) => {
    const client = new WebSocket(streamUrl);
    const snapshots = [];
    let heartbeats = 0;
    let largestFrameBytes = 0;
    let complete = false;
    const finish = (error) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      client.close();
      if (error) reject(error);
      else resolve({ heartbeats, snapshots, largestFrameBytes });
    };
    const timer = setTimeout(() => finish(new Error('No advancing snapshot within 25 seconds.')), 25_000);
    client.addEventListener('error', () => finish(new Error('Local WebSocket failed.')));
    client.addEventListener('close', () => { if (!complete) finish(new Error('Local WebSocket closed before verification.')); });
    client.addEventListener('message', ({ data }) => {
      try {
        const message = JSON.parse(data);
        largestFrameBytes = Math.max(largestFrameBytes, Buffer.byteLength(data));
        if (message.type === 'heartbeat') heartbeats += 1;
        if (message.type === 'opportunities' && message.data.generatedAt) {
          const previous = snapshots.at(-1);
          if (!previous || message.data.generatedAt > previous.generatedAt) snapshots.push({ generatedAt: message.data.generatedAt, opportunities: message.data.opportunities.length });
        }
        if (snapshots.length >= 2 && heartbeats >= 2) finish();
      } catch { finish(new Error('Malformed WebSocket update.')); }
    });
  });
  const finalHealth = await request('/api/health');
  const bookmaker = finalHealth.services.bookmaker;
  console.log(JSON.stringify({ ok: true, mode: health.mode, realtime: stream, scan: { lastDurationMs: finalHealth.runtime.lastRefreshDurationMs, lastError: finalHealth.runtime.lastRefreshError }, providers: (bookmaker.sources ?? [bookmaker]).map((source) => ({ source: source.source, connected: source.connected, nextRetryAt: source.nextRetryAt ?? source.quotaBlockedUntil ?? null, lastError: source.lastError })), note: 'Transport health does not imply fresh bookmaker prices or a profitable opportunity.' }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
}
