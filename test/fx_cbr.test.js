import test from 'node:test';
import assert from 'node:assert/strict';
import { CbrFxProvider, parseCbrUsdRate } from '../fx/cbr.js';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';

const CBR_XML = `<?xml version="1.0" encoding="utf-8"?>
<ValCurs Date="28.09.2026" name="Official exchange rate">
  <Valute ID="R01010"><NumCode>036</NumCode><CharCode>AUD</CharCode><Nominal>1</Nominal><Name>Австралийский доллар</Name><Value>65,1177</Value></Valute>
  <Valute ID="R01375"><NumCode>156</NumCode><CharCode>CNY</CharCode><Nominal>100</Nominal><Name>Китайский юань</Name><Value>1137,4821</Value></Valute>
  <Valute ID="R01235"><NumCode>840</NumCode><CharCode>USD</CharCode><Nominal>1</Nominal><Name>Доллар США</Name><Value>81,2345</Value></Valute>
</ValCurs>`;

const xmlResponse = () => ({ ok: true, text: async () => CBR_XML });
const failingFetch = () => async () => { throw new Error('network down'); };

test('the CBR parser reads the official USD rate and scales the nominal', () => {
  assert.equal(parseCbrUsdRate(CBR_XML), 81.2345);
  // Regression: currencies listed before USD must never leak into the USD pair.
  assert.notEqual(parseCbrUsdRate(CBR_XML), 65.1177);
  assert.notEqual(parseCbrUsdRate(CBR_XML), 11.374821);
  const scaled = CBR_XML
    .replace('<CharCode>USD</CharCode><Nominal>1</Nominal>', '<CharCode>USD</CharCode><Nominal>100</Nominal>')
    .replace('<Value>81,2345</Value>', '<Value>8123,45</Value>');
  assert.equal(parseCbrUsdRate(scaled), 81.2345);
});

test('the CBR parser fails closed instead of inventing a rate', () => {
  assert.throws(() => parseCbrUsdRate('<ValCurs Date="28.09.2026"></ValCurs>'), /CBR USD rate is missing/);
  assert.throws(() => parseCbrUsdRate('this is not xml'), /CBR USD rate is missing/);
  assert.throws(() => parseCbrUsdRate(''), /CBR USD rate is missing/);
  assert.throws(() => parseCbrUsdRate(undefined), /CBR USD rate is missing/);
});

test('the provider caches the last known good value with source and timestamp', async () => {
  let calls = 0;
  const provider = new CbrFxProvider({ fetchImpl: async () => { calls += 1; return xmlResponse(); } });

  const fresh = await provider.getRate();
  assert.equal(calls, 1);
  assert.equal(fresh.rate, 81.2345);
  assert.equal(fresh.status, 'FRESH');
  assert.equal(fresh.source, 'CBR');
  assert.ok(Number.isFinite(fresh.updatedAt) && fresh.updatedAt > 0);

  // A FRESH value is served from cache without another request.
  const cached = await provider.getRate();
  assert.equal(calls, 1);
  assert.equal(cached.rate, 81.2345);
  assert.equal(cached.source, 'CBR');
});

test('a failed refresh falls back to the cached value and never to a guess', async () => {
  const provider = new CbrFxProvider({ fetchImpl: xmlResponse });
  await provider.getRate();

  provider.fetchImpl = failingFetch();
  const stale = await provider.getRate({ force: true });
  assert.equal(stale.rate, 81.2345);
  assert.equal(stale.status, 'STALE');
  assert.equal(stale.source, 'CBR');
  assert.ok(Number.isFinite(stale.updatedAt));
});

test('without any CBR value the provider reports UNAVAILABLE rather than guessing', async () => {
  const provider = new CbrFxProvider({ fetchImpl: failingFetch() });
  const snapshot = await provider.getRate();
  assert.equal(snapshot.rate, null);
  assert.equal(snapshot.status, 'UNAVAILABLE');
  assert.equal(snapshot.source, 'CBR');
  assert.equal(snapshot.updatedAt, null);
});

test('the CBR rate survives a restart through the repository cache', async () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  const online = new CbrFxProvider({ repository, fetchImpl: xmlResponse });
  assert.equal((await online.getRate()).rate, 81.2345);

  // A restarted process with no network keeps the last known good rate.
  const offline = new CbrFxProvider({ repository, fetchImpl: failingFetch() });
  const snapshot = await offline.getRate({ force: true });
  assert.equal(snapshot.rate, 81.2345);
  assert.equal(snapshot.status, 'STALE');
  assert.equal(snapshot.source, 'CBR');

  database.close();
});

test('a corrupted cache is ignored instead of producing a fabricated rate', () => {
  const provider = new CbrFxProvider({
    repository: { getPreference: () => ({ rate: 'nope', fetchedAt: 'later' }) }
  });
  const snapshot = provider.getSnapshot();
  assert.equal(snapshot.rate, null);
  assert.equal(snapshot.status, 'UNAVAILABLE');
  assert.equal(snapshot.source, 'CBR');
});
