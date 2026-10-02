import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTelegramAlertPolicy } from '../notifications/alert_policy.js';
import { TelegramNotifier } from '../notifications/telegram.js';

test('Telegram alert policy: explicit environment false overrides persisted enabled preference', () => {
  assert.deepEqual(resolveTelegramAlertPolicy({ environmentValue: 'false', persistedEnabled: true }), { hardDisabled: true, enabled: false });
  assert.deepEqual(resolveTelegramAlertPolicy({ environmentValue: 'false', persistedEnabled: false }), { hardDisabled: true, enabled: false });
});

test('Telegram alert policy: normal configured preference remains active without hard-disable', () => {
  assert.deepEqual(resolveTelegramAlertPolicy({ environmentValue: 'true', persistedEnabled: true }), { hardDisabled: false, enabled: true });
  assert.deepEqual(resolveTelegramAlertPolicy({ persistedEnabled: false, defaultEnabled: true }), { hardDisabled: false, enabled: false });
  assert.deepEqual(resolveTelegramAlertPolicy({ defaultEnabled: true }), { hardDisabled: false, enabled: true });
});

test('Telegram notifier: hard-disable blocks delivery, polling, and preference re-enable', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', hardDisabled: true, alertsEnabled: true,
    fetchImpl: async (...args) => { requests.push(args); throw new Error('network must not be called'); }
  });
  notifier.setAlertPreferences({ enabled: true });
  const sent = await notifier.notifyOpportunities([{ id: 'candidate', status: 'EXECUTABLE', lifecycleStatus: 'ACTIVE' }], Date.now());
  assert.deepEqual(sent, []);
  assert.equal(notifier.alertsEnabled, false);
  assert.equal(notifier.startCommandPolling(), false);
  await assert.rejects(() => notifier.sendConnectionTest(), /hard-disabled/);
  assert.equal(requests.length, 0);
  assert.equal(notifier.getStatus().hardDisabled, true);
  assert.equal(notifier.getStatus().deliveryEnabled, false);
  assert.equal(notifier.getStatus().commandPolling, false);
  assert.equal(notifier.getStatus().telegramInbound.polling, false);
});

test('Telegram hard-disable remains authoritative after preference updates and restart policy resolution', async () => {
  const notifier = new TelegramNotifier({ token: 'token', chatId: '42', hardDisabled: true });
  notifier.setAlertPreferences({ enabled: true, verifiedEnabled: true, testCandidatesEnabled: true });
  assert.equal(notifier.alertsEnabled, false);
  assert.equal(notifier.startCommandPolling(), false);
  assert.deepEqual(notifier.getStatus().telegramInbound, { enabled: false, polling: false, ownerPid: null, ownerPort: null, lockStatus: 'DISABLED' });
  assert.deepEqual(resolveTelegramAlertPolicy({ environmentValue: 'false', persistedEnabled: true }), { hardDisabled: true, enabled: false });
});
