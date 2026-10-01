import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveBookmakerLink } from '../bookmaker/link_resolver.js';

const identity = { bookmakerSlug: 'pari', providerEventId: 'evt-1', marketId: 'winner', outcomeId: 'w2', homeTeam: 'Alpha', awayTeam: 'Bravo', league: 'CS2', phase: 'LIVE' };

test('source-provided outcome URL preserves exact selection specificity', () => {
  const result = resolveBookmakerLink({ ...identity, sourceUrl: { url: 'https://pari.ru/event/evt-1/market/winner/outcome/w2', specificity: 'OUTCOME', canPrefillSelection: true } });
  assert.equal(result.url, 'https://pari.ru/event/evt-1/market/winner/outcome/w2');
  assert.equal(result.specificity, 'OUTCOME');
  assert.equal(result.canPrefillSelection, true);
  assert.equal(result.canPrefillStake, false);
});

test('event-only URL is not upgraded to market or selection', () => {
  const result = resolveBookmakerLink({ ...identity, sourceUrl: 'https://melbet.com/event/evt-1' });
  assert.equal(result.specificity, 'EVENT');
  assert.equal(result.canPrefillSelection, false);
  assert.equal(result.canPrefillStake, false);
});

test('homepage-only URL is explicitly classified as homepage', () => {
  const result = resolveBookmakerLink({ ...identity, sourceUrl: 'https://betboom.ru/' });
  assert.equal(result.specificity, 'HOMEPAGE');
  assert.match(result.reason, /homepage/i);
});

test('missing source URL is unavailable and never claims prefill', () => {
  const result = resolveBookmakerLink(identity);
  assert.equal(result.specificity, 'UNAVAILABLE');
  assert.equal(result.url, null);
  assert.equal(result.canPrefillSelection, false);
  assert.equal(result.canPrefillStake, false);
});

