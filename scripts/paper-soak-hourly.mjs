import { readLatestAnalysis } from './paper-soak-analytics.mjs';
console.log(JSON.stringify(readLatestAnalysis(), null, 2));
