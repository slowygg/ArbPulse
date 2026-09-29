import { buildSignalLatency, loadEvidenceSession } from '../evidence/reports.js';

const args = Object.fromEntries(process.argv.slice(2).map((arg) => { const [key, value = true] = arg.replace(/^--/, '').split('='); return [key, value]; }));
if (!args.session) throw new Error('Usage: paper:signal-latency -- --session=<evidence-session> [--json]');
const loaded = await loadEvidenceSession(args.session);
const report = { session: args.session, file: loaded.file, diagnostics: loaded.diagnostics, ...buildSignalLatency(loaded.events) };
if (args.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`SIGNAL DELIVERY LATENCY · ${report.session}`);
  console.log(`Signals: ${report.signals} · delivered: ${report.delivered} · manually verified: ${report.manuallyVerified}`);
  for (const [label, value] of Object.entries({ 'Candidate to sent': report.candidateDetectedToSent, 'Card render': report.cardRender, 'Telegram send': report.telegramSend, 'Manual open': report.manualOpenDelay })) console.log(`${label}: samples=${value.samples} median=${value.medianMs ?? 'N/A'}ms p90=${value.p90Ms ?? 'N/A'}ms`);
}
