import assert from 'node:assert/strict';
import test from 'node:test';

import { loadCrmWithRetry, waitForCrm } from '../src/cli.js';
import { IntakeError } from '../src/errors.js';

test('waitForCrm переживает замену документа во время загрузки CRM', async () => {
  let polls = 0;
  const page = {
    async evaluate() {
      polls += 1;
      if (polls < 3) throw new Error('Execution context was destroyed');
      return { messenger: true, password: false };
    },
  };
  await waitForCrm(page, { scanTimeoutMs: 5_000 });
  assert.equal(polls, 3);
});

test('waitForCrm сообщает CRM_NOT_READY по истечении срока без мессенджера', async () => {
  const page = {
    async evaluate() {
      return { messenger: false, password: false };
    },
  };
  await assert.rejects(
    waitForCrm(page, { scanTimeoutMs: 20 }),
    (error) => error.code === 'CRM_NOT_READY',
  );
});

test('waitForCrm распознаёт форму пароля как AUTH_REQUIRED', async () => {
  const page = {
    async evaluate() {
      return { messenger: false, password: true };
    },
  };
  await assert.rejects(
    waitForCrm(page, { scanTimeoutMs: 1_000 }),
    (error) => error.code === 'AUTH_REQUIRED',
  );
});

test('loadCrmWithRetry перезагружает CRM после CRM_NOT_READY и возвращает число попыток', async () => {
  const calls = { open: [], wait: [], sleep: [] };
  let waitAttempt = 0;
  const session = { page: { id: 'page' } };
  const config = { scanTimeoutMs: 9_000 };
  const result = await loadCrmWithRetry(session, config, {
    open: async (target, cfg) => calls.open.push([target, cfg]),
    wait: async (page, cfg, timeoutMs) => {
      waitAttempt += 1;
      calls.wait.push([page, cfg, timeoutMs]);
      if (waitAttempt === 1) throw new IntakeError('CRM_NOT_READY', 'часть скриптов не загрузилась');
    },
    sleep: async (ms) => calls.sleep.push(ms),
    attempts: 3,
    attemptTimeoutMs: 12_345,
    retryDelayMs: 77,
  });

  assert.deepEqual(result, { attempts: 2 });
  assert.equal(calls.open.length, 2);
  assert.deepEqual(calls.wait.map((item) => item[2]), [12_345, 12_345]);
  assert.deepEqual(calls.sleep, [77]);
});

test('loadCrmWithRetry не повторяет открытие при AUTH_REQUIRED', async () => {
  let opened = 0;
  let slept = 0;
  await assert.rejects(
    loadCrmWithRetry({ page: {} }, { scanTimeoutMs: 9_000 }, {
      open: async () => { opened += 1; },
      wait: async () => { throw new IntakeError('AUTH_REQUIRED', 'нужен вход'); },
      sleep: async () => { slept += 1; },
      attempts: 3,
      attemptTimeoutMs: 100,
    }),
    (error) => error.code === 'AUTH_REQUIRED',
  );
  assert.equal(opened, 1);
  assert.equal(slept, 0);
});

test('loadCrmWithRetry повторяет NAVIGATION_FAILED и возвращает последнюю ошибку после исчерпания попыток', async () => {
  let opened = 0;
  let slept = 0;
  await assert.rejects(
    loadCrmWithRetry({ page: {} }, { scanTimeoutMs: 9_000 }, {
      open: async () => {
        opened += 1;
        throw new IntakeError('NAVIGATION_FAILED', 'сеть закрыла соединение');
      },
      wait: async () => {
        throw new Error('wait не должен вызываться после ошибки открытия');
      },
      sleep: async () => { slept += 1; },
      attempts: 3,
      attemptTimeoutMs: 100,
      retryDelayMs: 0,
    }),
    (error) => error.code === 'NAVIGATION_FAILED',
  );
  assert.equal(opened, 3);
  assert.equal(slept, 2);
});
