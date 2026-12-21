import test from 'node:test';
import assert from 'node:assert/strict';

import { IntakeError } from '../../src/errors.js';
import {
  parseScanCliResult,
  parseWatcherArgs,
  runWatcher,
} from '../../src/watcher/watcher.js';

const EMPTY_SCAN = {
  ok: true,
  summary: { dialogsScanned: 2, baselined: 0, batchesCreated: 0, batchesExisting: 0, errors: [] },
  pendingCount: 0,
  openBatches: [],
};

const PENDING_SCAN = {
  ok: true,
  summary: { dialogsScanned: 2, baselined: 0, batchesCreated: 1, batchesExisting: 0, errors: [] },
  pendingCount: 1,
  openBatches: [{ id: 'batch_1', dialogId: '14', status: 'pending' }],
};

test('watcher опрашивает scan по интервалу и завершается только при появившемся pending', async () => {
  const replies = [EMPTY_SCAN, EMPTY_SCAN, PENDING_SCAN];
  const sleeps = [];
  const events = [];

  const result = await runWatcher({
    scan: async () => replies.shift(),
    sleep: async (ms) => sleeps.push(ms),
    intervalMs: 30000,
    onEvent: (event) => events.push(event),
  });

  assert.deepEqual(sleeps, [30000, 30000]);
  assert.equal(result.event, 'pending_found');
  assert.equal(result.scans, 3);
  assert.equal(result.pendingCount, 1);
  assert.deepEqual(result.openBatches, PENDING_SCAN.openBatches);
  assert.deepEqual(result.summary, PENDING_SCAN.summary);
  assert.equal(events.filter((event) => event.event === 'scan_ok').length, 2);
  assert.equal(JSON.stringify(result).includes('Test User'), false);
});

test('watcher передаёт агенту успешный scan с ошибками отдельных диалогов', async () => {
  const scanWithErrors = {
    ...EMPTY_SCAN,
    summary: {
      ...EMPTY_SCAN.summary,
      errors: [{ dialogId: '42', code: 'DIALOG_NOT_OPENED', message: 'не открылся' }],
    },
  };
  const sleeps = [];

  const result = await runWatcher({
    scan: async () => scanWithErrors,
    sleep: async (ms) => sleeps.push(ms),
    intervalMs: 30000,
  });

  assert.deepEqual(sleeps, []);
  assert.equal(result.event, 'scan_errors');
  assert.equal(result.scans, 1);
  assert.deepEqual(result.errors, scanWithErrors.summary.errors);
});

test('watcher переживает временные ошибки, но считает их подряд и сбрасывает после успеха', async () => {
  const steps = [
    () => Promise.reject(new IntakeError('LOCKED', 'занято')),
    () => Promise.reject(new IntakeError('CRM_NOT_READY', 'не загрузилось')),
    () => Promise.resolve(EMPTY_SCAN),
    () => Promise.reject(new IntakeError('NAVIGATION_FAILED', 'сеть')),
    () => Promise.reject(new IntakeError('LOCKED', 'занято')),
    () => Promise.resolve(PENDING_SCAN),
  ];
  const sleeps = [];
  const events = [];

  const result = await runWatcher({
    scan: () => steps.shift()(),
    sleep: async (ms) => sleeps.push(ms),
    intervalMs: 1000,
    maxTransientErrors: 3,
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.event, 'pending_found');
  assert.equal(result.scans, 2);
  assert.deepEqual(sleeps, [1000, 1000, 1000, 1000, 1000]);
  assert.deepEqual(
    events.filter((event) => event.event === 'transient_error').map((event) => event.code),
    ['LOCKED', 'CRM_NOT_READY', 'NAVIGATION_FAILED', 'LOCKED'],
  );
  assert.deepEqual(
    events
      .filter((event) => event.event === 'transient_error')
      .map((event) => event.consecutiveTransientErrors),
    [1, 2, 1, 2],
  );
});

test('watcher завершается с последней ошибкой после исчерпания лимита временных сбоев', async () => {
  let calls = 0;
  const sleeps = [];

  await assert.rejects(
    () =>
      runWatcher({
        scan: async () => {
          calls += 1;
          throw new IntakeError('CRM_NOT_READY', 'не загрузилось');
        },
        sleep: async (ms) => sleeps.push(ms),
        intervalMs: 1000,
        maxTransientErrors: 2,
      }),
    { code: 'CRM_NOT_READY' },
  );

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000]);
});

test('watcher не глотает AUTH_REQUIRED и сразу передаёт проблему агенту', async () => {
  let calls = 0;
  const sleeps = [];

  await assert.rejects(
    () =>
      runWatcher({
        scan: async () => {
          calls += 1;
          throw new IntakeError('AUTH_REQUIRED', 'нужен вход');
        },
        sleep: async (ms) => sleeps.push(ms),
      }),
    { code: 'AUTH_REQUIRED' },
  );

  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('parseScanCliResult читает безопасную сводку успешного scan', () => {
  const parsed = parseScanCliResult({
    code: 0,
    stdout: `\n${JSON.stringify(PENDING_SCAN)}\n`,
    stderr: '',
  });

  assert.deepEqual(parsed, PENDING_SCAN);
});

test('parseScanCliResult преобразует stderr CLI в код ошибки watcher', () => {
  assert.throws(
    () =>
      parseScanCliResult({
        code: 2,
        stdout: '',
        stderr: 'LOCKED: Профиль браузера уже занят другим процессом {"pid":42}\n',
      }),
    (error) =>
      error.code === 'LOCKED' &&
      error.message.includes('уже занят') &&
      error.details.exitCode === 2,
  );

  assert.throws(
    () =>
      parseScanCliResult({
        code: 1,
        stdout: '',
        stderr: 'AUTH_REQUIRED: Сессия CRM не авторизована\n',
      }),
    { code: 'AUTH_REQUIRED' },
  );

  assert.throws(
    () => parseScanCliResult({ code: 0, stdout: 'not-json', stderr: '' }),
    { code: 'INVALID_SCAN_OUTPUT' },
  );
});

test('parseWatcherArgs проверяет интервал и лимит временных ошибок', () => {
  assert.deepEqual(parseWatcherArgs([], {}), { intervalMs: 30000, maxTransientErrors: 3 });
  assert.deepEqual(
    parseWatcherArgs(['--interval-ms', '20000', '--max-transient-errors', '4'], {}),
    { intervalMs: 20000, maxTransientErrors: 4 },
  );
  assert.deepEqual(
    parseWatcherArgs([], {
      CHAT_INTAKE_WATCH_INTERVAL_MS: '45000',
      CHAT_INTAKE_WATCH_MAX_ERRORS: '5',
    }),
    { intervalMs: 45000, maxTransientErrors: 5 },
  );
  assert.throws(() => parseWatcherArgs(['--interval-ms', '10'], {}), {
    code: 'INVALID_ARGUMENTS',
  });
  assert.throws(() => parseWatcherArgs(['--max-transient-errors', '0'], {}), {
    code: 'INVALID_ARGUMENTS',
  });
  assert.throws(() => parseWatcherArgs(['--unknown'], {}), { code: 'INVALID_ARGUMENTS' });
});
