import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { loadConfig, loadNotifyBrowserConfig } from '../../src/browser/config.js';

test('loadConfig по умолчанию выбирает изолированный тестовый портал, его runtime и очередь', () => {
  const config = loadConfig({
    CHAT_INTAKE_RUNTIME_DIR: path.resolve('tmp-runtime-test'),
    CHAT_INTAKE_CHROME_PATH: path.resolve('chrome-test.exe'),
  });

  assert.equal(config.runtimeRoot, path.resolve('tmp-runtime-test'));
  assert.equal(config.profileDir, path.join(config.runtimeRoot, 'chrome-profile'));
  assert.equal(config.lockPath, path.join(config.runtimeRoot, 'browser.lock'));
  assert.equal(config.statusPath, path.join(config.runtimeRoot, 'login-status.json'));
  assert.equal(config.dbPath, path.resolve('..', '.runtime', 'queue-test', 'tasks.sqlite3'));
  assert.equal(config.chromePath, path.resolve('chrome-test.exe'));
  assert.equal(config.crmUrl, 'https://b24-hf0yxh.bitrix24.ru/online/');
  assert.equal(config.blockHeavyAssets, false);
});

test('loadConfig без переопределений использует отдельные тестовые runtime и БД', () => {
  const config = loadConfig({ CHAT_INTAKE_CHROME_PATH: path.resolve('chrome-test.exe') });
  assert.equal(config.runtimeRoot, path.resolve('..', '.runtime', 'chat-intake-test'));
  assert.equal(config.dbPath, path.resolve('..', '.runtime', 'queue-test', 'tasks.sqlite3'));
  assert.equal(config.crmUrl, 'https://b24-hf0yxh.bitrix24.ru/online/');
});

test('loadConfig honours explicit database, URL and settle overrides', () => {
  const config = loadConfig({
    CHAT_INTAKE_DB_PATH: path.resolve('alt', 'queue.sqlite3'),
    CHAT_INTAKE_CRM_URL: 'https://example.invalid/online/',
    CHAT_INTAKE_LOGIN_SETTLE_MS: '1200',
  });

  assert.equal(config.dbPath, path.resolve('alt', 'queue.sqlite3'));
  assert.equal(config.crmUrl, 'https://example.invalid/online/');
  assert.equal(config.loginSettleMs, 1200);
});

test('loadConfig включает блокировку медиа только по явному CHAT_INTAKE_BLOCK_MEDIA=1', () => {
  assert.equal(loadConfig({ CHAT_INTAKE_BLOCK_MEDIA: '1' }).blockHeavyAssets, true);
  assert.equal(loadConfig({ CHAT_INTAKE_BLOCK_MEDIA: '0' }).blockHeavyAssets, false);
});

test('loadNotifyBrowserConfig по умолчанию выбирает реальный профиль .runtime/chat-intake, не тестовый', () => {
  const env = { CHAT_INTAKE_CHROME_PATH: path.resolve('chrome-test.exe') };
  const notify = loadNotifyBrowserConfig(env);
  const testRuntime = loadConfig(env);
  assert.equal(notify.runtimeRoot, path.resolve('..', '.runtime', 'chat-intake'));
  assert.equal(notify.profileDir, path.join(notify.runtimeRoot, 'chrome-profile'));
  assert.equal(notify.lockPath, path.join(notify.runtimeRoot, 'browser.lock'));
  assert.equal(notify.statusPath, path.join(notify.runtimeRoot, 'login-status.json'));
  assert.notEqual(notify.runtimeRoot, testRuntime.runtimeRoot);
  assert.equal(testRuntime.runtimeRoot, path.resolve('..', '.runtime', 'chat-intake-test'));
  assert.equal(notify.crmUrl, 'https://b24-hf0yxh.bitrix24.ru/online/');
  assert.equal(notify.blockHeavyAssets, false);
});

test('loadNotifyBrowserConfig принимает отдельные и общие переопределения профиля, Chrome и CRM', () => {
  const dedicated = loadNotifyBrowserConfig({
    CHAT_NOTIFY_RUNTIME_DIR: path.resolve('notify-runtime'),
    CHAT_INTAKE_RUNTIME_DIR: path.resolve('shared-runtime'),
    CHAT_NOTIFY_CHROME_PATH: path.resolve('notify-chrome.exe'),
    CHAT_INTAKE_CHROME_PATH: path.resolve('shared-chrome.exe'),
    CHAT_NOTIFY_CRM_URL: 'https://notify.invalid/online/',
    CHAT_INTAKE_CRM_URL: 'https://shared.invalid/online/',
  });
  assert.equal(dedicated.runtimeRoot, path.resolve('notify-runtime'));
  assert.equal(dedicated.profileDir, path.join(path.resolve('notify-runtime'), 'chrome-profile'));
  assert.equal(dedicated.chromePath, path.resolve('notify-chrome.exe'));
  assert.equal(dedicated.crmUrl, 'https://notify.invalid/online/');

  const shared = loadNotifyBrowserConfig({
    CHAT_INTAKE_RUNTIME_DIR: path.resolve('shared-runtime'),
    CHAT_INTAKE_CRM_URL: 'https://shared.invalid/online/',
    CHAT_INTAKE_CHROME_PATH: path.resolve('shared-chrome.exe'),
  });
  assert.equal(shared.runtimeRoot, path.resolve('shared-runtime'));
  assert.equal(shared.crmUrl, 'https://shared.invalid/online/');
  assert.equal(shared.chromePath, path.resolve('shared-chrome.exe'));

  const fromMonitorConfig = loadNotifyBrowserConfig(
    { CHAT_INTAKE_CHROME_PATH: path.resolve('chrome-test.exe') },
    { crmUrl: 'https://from-notify-config.invalid/online/' },
  );
  assert.equal(fromMonitorConfig.crmUrl, 'https://from-notify-config.invalid/online/');
});
