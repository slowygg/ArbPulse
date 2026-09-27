import { readFileSync } from 'node:fs';
import { probeApiSportAccess, redactProviderSecrets } from '../diagnostics/provider_access.js';

try {
  loadDotEnv();
  const result = await probeApiSportAccess({
    apiKey: process.env.API_SPORT_API_KEY ?? '',
    bookmakers: String(process.env.ARBPULSE_API_SPORT_BOOKMAKERS ?? 'betboom,melbet,pari,marathon')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.authStatus !== 'AUTH_OK') process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({
    provider: 'API-Sport',
    status: 'PROBE_ERROR',
    lastError: redactProviderSecrets(error?.message ?? error ?? 'Provider probe failed.', [process.env.API_SPORT_API_KEY]).slice(0, 500)
  }, null, 2));
  process.exitCode = 1;
}

function loadDotEnv() {
  let contents;
  try {
    contents = readFileSync(new URL('../.env', import.meta.url), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}
