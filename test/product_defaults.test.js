import test from 'node:test';
import assert from 'node:assert/strict';
import { settings, publicSettings } from '../config/settings.js';
import { meetsMinimumRawEdge } from '../utils/opportunity-feed.js';

test('default feed edge excludes 2.99% and includes 3% and 5%', () => {
  assert.equal(meetsMinimumRawEdge({ rawArbRoiPct: 2.99 }, settings.minOpportunityEdge), false);
  assert.equal(meetsMinimumRawEdge({ rawArbRoiPct: 3 }, settings.minOpportunityEdge), true);
  assert.equal(meetsMinimumRawEdge({ rawArbRoiPct: 5 }, settings.minOpportunityEdge), true);
});

test('default working capital is 2000 RUB', () => {
  assert.equal(settings.bankRub, 2_000);
  assert.equal(settings.minOpportunityEdge, 0.03);
});

test('explicit user settings override the product defaults', () => {
  const configured = publicSettings({ ...settings, bankRub: 7_500, minOpportunityEdge: 0.05 });
  assert.equal(configured.bankRub, 7_500);
  assert.equal(configured.minOpportunityEdge, 0.05);
  assert.equal(meetsMinimumRawEdge({ rawArbRoiPct: 4.99 }, configured.minOpportunityEdge), false);
  assert.equal(meetsMinimumRawEdge({ rawArbRoiPct: 5 }, configured.minOpportunityEdge), true);
});
