import { readFileSync } from 'node:fs';
import { runApiSportLiveValidation } from '../diagnostics/api_sport_live_validation.js';

loadDotEnv();
const result = await runApiSportLiveValidation({ apiKey: process.env.API_SPORT_API_KEY ?? '' });
console.log(JSON.stringify(result, null, 2));
if (result.authStatus !== 'AUTH_OK') process.exitCode = 1;

function loadDotEnv() {
  let contents;
  try { contents = readFileSync(new URL('../.env', import.meta.url), 'utf8'); }
  catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}
