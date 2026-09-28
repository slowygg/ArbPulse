import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

test('Settings removes manual FX and keeps reset and Telegram controls explicit', async () => {
  const html = await readFile(new URL('web/index.html', root), 'utf8');
  assert.doesNotMatch(html, /name=["']usdcRubRate["']/);
  assert.match(html, /Сбросить PAPER-статистику/);
  assert.match(html, /Отправить тестовое уведомление/);
  assert.match(html, /TEST \/ BLOCKED-кандидаты/);
});

test('blocked opportunity UI never presents guaranteed economics as confirmed', async () => {
  const source = await readFile(new URL('web/app.js', root), 'utf8');
  assert.match(source, /blocked-opportunities/);
  assert.match(source, /ACTIONABLE: NO/);
  assert.match(source, /UNVERIFIED/);
  assert.match(source, /orientationVerified === true/);
  assert.match(source, /История наблюдений будет сохранена/);
});
