import { readLatestAnalysis } from './paper-soak-analytics.mjs';
console.log(JSON.stringify(await readLatestAnalysis(), null, 2));
