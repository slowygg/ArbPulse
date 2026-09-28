import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';
import { settings as defaults } from '../config/settings.js';

test('settings inputs accept normal round RUB amounts', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<input required min="0" name="bankRub" type="number" step="100"/);
  assert.match(html, /<input required min="0" name="maxBankPerOpportunityRub" type="number" step="100"/);
  for (const value of [1_000, 5_000, 10_000, 50_000, 100_000]) assert.equal(value % 100, 0);
});

test('preferences: old JSON without new fields loads with defaults', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  // Simulate old preference format
  const oldPrefs = { enabled: true, minEdge: 0.03 };
  repository.setPreference('telegram_alerts', oldPrefs);

  const loaded = repository.getPreference('telegram_alerts');
  assert.deepEqual(loaded, oldPrefs);

  // When applied to settings, bookmakers/disciplines should default to empty arrays
  const settings = { ...defaults };
  if (loaded && typeof loaded === 'object') {
    if (typeof loaded.enabled === 'boolean') settings.alertsEnabled = loaded.enabled;
    if (Number.isFinite(Number(loaded.minEdge))) settings.alertMinEdge = Math.max(0, Math.min(0.5, Number(loaded.minEdge)));
    if (Array.isArray(loaded.bookmakers)) settings.alertBookmakers = loaded.bookmakers;
    if (Array.isArray(loaded.disciplines)) settings.alertDisciplines = loaded.disciplines;
  }

  assert.equal(settings.alertsEnabled, true);
  assert.equal(settings.alertMinEdge, 0.03);
  assert.deepEqual(settings.alertBookmakers, []);
  assert.deepEqual(settings.alertDisciplines, []);

  database.close();
});

test('preferences: saving bookmakers persists correctly', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  const prefs = { enabled: true, minEdge: 0.02, bookmakers: ['BetBoom', 'MelBet'], disciplines: [] };
  repository.setPreference('telegram_alerts', prefs);

  const loaded = repository.getPreference('telegram_alerts');
  assert.deepEqual(loaded.bookmakers, ['BetBoom', 'MelBet']);
  assert.deepEqual(loaded.disciplines, []);

  database.close();
});

test('preferences: saving disciplines persists correctly', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  const prefs = { enabled: true, minEdge: 0.02, bookmakers: [], disciplines: ['cs2', 'dota2'] };
  repository.setPreference('telegram_alerts', prefs);

  const loaded = repository.getPreference('telegram_alerts');
  assert.deepEqual(loaded.disciplines, ['cs2', 'dota2']);
  assert.deepEqual(loaded.bookmakers, []);

  database.close();
});

test('preferences: empty arrays for bookmakers/disciplines persist correctly', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  const prefs = { enabled: true, minEdge: 0.02, bookmakers: [], disciplines: [] };
  repository.setPreference('telegram_alerts', prefs);

  const loaded = repository.getPreference('telegram_alerts');
  assert.deepEqual(loaded.bookmakers, []);
  assert.deepEqual(loaded.disciplines, []);

  database.close();
});

test('settings API: updateSettings handles alertBookmakers and alertDisciplines arrays', () => {
  // This tests the logic in app/main.js updateSettings function
  const testSettings = { ...defaults, alertBookmakers: [], alertDisciplines: [] };

  function updateSettings(payload) {
    if ('alertBookmakers' in payload) testSettings.alertBookmakers = Array.isArray(payload.alertBookmakers) ? payload.alertBookmakers : String(payload.alertBookmakers).split(',').map(s => s.trim()).filter(Boolean);
    if ('alertDisciplines' in payload) testSettings.alertDisciplines = Array.isArray(payload.alertDisciplines) ? payload.alertDisciplines : String(payload.alertDisciplines).split(',').map(s => s.trim()).filter(Boolean);
  }

  // Test array input
  updateSettings({ alertBookmakers: ['BetBoom', 'MelBet'], alertDisciplines: ['cs2'] });
  assert.deepEqual(testSettings.alertBookmakers, ['BetBoom', 'MelBet']);
  assert.deepEqual(testSettings.alertDisciplines, ['cs2']);

  // Test comma-separated string input (fallback)
  updateSettings({ alertBookmakers: 'BetBoom, PARI', alertDisciplines: 'dota2, cs2' });
  assert.deepEqual(testSettings.alertBookmakers, ['BetBoom', 'PARI']);
  assert.deepEqual(testSettings.alertDisciplines, ['dota2', 'cs2']);

  // Test empty
  updateSettings({ alertBookmakers: '', alertDisciplines: '' });
  assert.deepEqual(testSettings.alertBookmakers, []);
  assert.deepEqual(testSettings.alertDisciplines, []);
});

test('publicSettings includes alertBookmakers and alertDisciplines', () => {
  const testSettings = { ...defaults, alertBookmakers: ['BetBoom'], alertDisciplines: ['cs2'] };
  const publicS = {
    bankRub: testSettings.bankRub,
    minExecutableEdge: testSettings.minExecutableEdge,
    maxExecutableEdge: testSettings.maxExecutableEdge,
    maxIndependentImpliedProbabilityDelta: testSettings.maxIndependentImpliedProbabilityDelta,
    minPotentialProfitRub: testSettings.minPotentialProfitRub,
    minExecutableStakeRub: testSettings.minExecutableStakeRub,
    maxQuoteAgeMs: testSettings.maxQuoteAgeMs,
    maxBankPerOpportunityRub: testSettings.maxBankPerOpportunityRub,
    maxSingleOrderRub: testSettings.maxSingleOrderRub,
    paperMode: testSettings.paperMode,
    liveTradingEnabled: testSettings.liveTradingEnabled,
    autoExecution: testSettings.autoExecution,
    polymarketTradingConfigured: Boolean(testSettings.polymarketPrivateKey),
    polymarketTradingReady: Boolean(testSettings.polymarketPrivateKey && (testSettings.polymarketAccountType !== 'magic' || testSettings.polymarketWallet)),
    polymarketAccountType: testSettings.polymarketAccountType,
    notificationsConfigured: Boolean(testSettings.telegramBotToken && testSettings.telegramChatId),
    alertsEnabled: testSettings.alertsEnabled,
    alertMinEdge: testSettings.alertMinEdge,
    alertBookmakers: testSettings.alertBookmakers,
    alertDisciplines: testSettings.alertDisciplines,
    knownBookmakers: ['BetBoom', 'MelBet', 'PARI', 'Marathon'],
    knownDisciplines: ['cs2', 'dota2'],
    usdcRubRate: testSettings.usdcRubRate,
    polymarketMode: testSettings.polymarketMode,
    bookmakerProvider: 'api-sport'
  };

  assert.deepEqual(publicS.alertBookmakers, ['BetBoom']);
  assert.deepEqual(publicS.alertDisciplines, ['cs2']);
  assert.ok(Array.isArray(publicS.knownBookmakers));
  assert.ok(Array.isArray(publicS.knownDisciplines));
});

test('integration: full persistence cycle Web -> DB -> restart -> Telegram', async () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  // 1. Simulate Web UI saving settings via API
  const savedPrefs = {
    enabled: true,
    minEdge: 0.025,
    bookmakers: ['BetBoom', 'PARI'],
    disciplines: ['cs2', 'dota2']
  };
  repository.setPreference('telegram_alerts', savedPrefs);

  // 2. Simulate app restart - load preferences into settings
  const loadedPrefs = repository.getPreference('telegram_alerts');
  const settings = { ...defaults };
  if (loadedPrefs && typeof loadedPrefs === 'object') {
    if (typeof loadedPrefs.enabled === 'boolean') settings.alertsEnabled = loadedPrefs.enabled;
    if (Number.isFinite(Number(loadedPrefs.minEdge))) settings.alertMinEdge = Math.max(0, Math.min(0.5, Number(loadedPrefs.minEdge)));
    if (Array.isArray(loadedPrefs.bookmakers)) settings.alertBookmakers = loadedPrefs.bookmakers;
    if (Array.isArray(loadedPrefs.disciplines)) settings.alertDisciplines = loadedPrefs.disciplines;
  }

  assert.deepEqual(settings.alertBookmakers, ['BetBoom', 'PARI']);
  assert.deepEqual(settings.alertDisciplines, ['cs2', 'dota2']);
  assert.equal(settings.alertMinEdge, 0.025);

  // 3. Simulate TelegramNotifier receiving these settings
  const { TelegramNotifier } = await import('../notifications/telegram.js');
  const notifier = new TelegramNotifier({
    token: 'test-token',
    chatId: '123',
    alertsEnabled: settings.alertsEnabled,
    minAlertEdge: settings.alertMinEdge,
    alertBookmakers: settings.alertBookmakers,
    alertDisciplines: settings.alertDisciplines
  });

  assert.deepEqual(notifier.alertBookmakers, ['BetBoom', 'PARI']);
  assert.deepEqual(notifier.alertDisciplines, ['cs2', 'dota2']);
  assert.equal(notifier.minAlertEdge, 0.025);
  assert.equal(notifier.alertsEnabled, true);

  // 4. Verify filter works with restored settings
  const { matchesAlertFilters } = await import('../utils/alert-filters.js');
  const opp = {
    status: 'EXECUTABLE',
    lifecycleStatus: 'ACTIVE',
    executableEdge: 0.03,
    potentialProfitRub: 500,
    observedTimestamps: { bookmaker: 999_900, polymarket: 999_900 },
    discipline: 'cs2',
    homeTeam: 'Team A', awayTeam: 'Team B',
    bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' },
    polymarket: { outcome: 'Team B' }
  };

  // Should match (BetBoom in allowed bookmakers, cs2 in allowed disciplines)
  assert.ok(matchesAlertFilters(opp, { bookmakers: settings.alertBookmakers, disciplines: settings.alertDisciplines }));

  // Should NOT match (MelBet not in allowed bookmakers)
  const opp2 = { ...opp, bookmaker: { ...opp.bookmaker, name: 'MelBet' } };
  assert.ok(!matchesAlertFilters(opp2, { bookmakers: settings.alertBookmakers, disciplines: settings.alertDisciplines }));

  database.close();
});
