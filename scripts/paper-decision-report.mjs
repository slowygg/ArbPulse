import { loadEvidence } from './paper-evidence.js';
const evidence = await loadEvidence();
if (process.argv.includes('--json')) console.log(JSON.stringify(evidence, null, 2)); else { console.log('ARBPULSE PAPER EVIDENCE'); for (const [k, v] of Object.entries(evidence)) { if (['provenance', 'generatedAt'].includes(k)) continue; console.log(`\n${k.toUpperCase()}`); console.log(typeof v === 'object' ? JSON.stringify(v, null, 2) : v); } console.log(`\nREAL_MONEY_READY = ${evidence.realMoneyReady}`); }
