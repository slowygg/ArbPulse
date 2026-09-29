import { buildReplayCoverage, loadEvidenceSession } from '../evidence/reports.js';

const args = Object.fromEntries(process.argv.slice(2).map((arg) => { const [key, value = true] = arg.replace(/^--/, '').split('='); return [key, value]; }));
if (!args.session) throw new Error('Usage: paper:replay:coverage -- --session=<evidence-session> [--json]');
const loaded = await loadEvidenceSession(args.session);
const report = { session: args.session, file: loaded.file, coverage: buildReplayCoverage(loaded.events, loaded.diagnostics) };
if (args.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`EVIDENCE REPLAY COVERAGE · ${report.session}`);
  for (const [key, value] of Object.entries(report.coverage)) console.log(`${key}: ${value}`);
}
