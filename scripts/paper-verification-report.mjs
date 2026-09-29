import { buildVerificationReport, formatVerificationReport, loadVerificationInputs } from '../reports/verification_report.js';

const args = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.startsWith('--')).map((arg) => {
  const [key, value = 'true'] = arg.slice(2).split('='); return [key, value];
}));
const report = buildVerificationReport(await loadVerificationInputs({ session: args.session ?? null }));
if (args.json) console.log(JSON.stringify(report, null, 2));
else console.log(formatVerificationReport(report));
