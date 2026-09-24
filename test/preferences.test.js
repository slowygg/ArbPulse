import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';

test('application preferences persist as JSON values', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const preferences = { enabled: false, minEdge: 0.05 };

  assert.equal(repository.getPreference('telegram_alerts'), null);
  assert.deepEqual(repository.setPreference('telegram_alerts', preferences, 123), preferences);
  assert.deepEqual(repository.getPreference('telegram_alerts'), preferences);
});
