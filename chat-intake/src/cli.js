#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { createBitrixDomAdapter } from './adapters/bitrix-dom.js';
import { clarifyBatch, enqueueDraft, skipBatch } from './app/service.js';
import { scanInbox } from './app/scanner.js';
import { loadConfig, loadNotifyBrowserConfig } from './browser/config.js';
import { BrowserLock } from './browser/lock.js';
import { runLogin } from './browser/login.js';
import {
  closeSession,
  inspectLogin,
  isLoginSnapshot,
  launchSession,
  openCrm,
} from './browser/session.js';
import { IntakeError } from './errors.js';
import { loadNotifyConfig } from './monitor/config.js';
import { runNotifyLoop, runNotifyOnce } from './monitor/run.js';
import { openQueue } from './queue/queue.js';

function printError(error) {
  const code = error?.code || error?.name || 'ERROR';
  const details =
    error?.details && Object.keys(error.details).length ? ` ${JSON.stringify(error.details)}` : '';
  console.error(`${code}: ${error?.message || String(error)}${details}`);
}

export function parseOptions(args) {
  const positional = [];
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const equals = body.indexOf('=');
    if (equals >= 0) {
      options[body.slice(0, equals)] = body.slice(equals + 1);
    } else if (index + 1 < args.length && !args[index + 1].startsWith('--')) {
      options[body] = args[index + 1];
      index += 1;
    } else {
      options[body] = true;
    }
  }
  return { positional, options };
}

function requiredOption(options, name) {
  const value = options[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new IntakeError('INVALID_ARGUMENTS', `Не указан обязательный параметр --${name}`);
  }
  return value;
}

function withQueue(config, callback) {
  const queue = openQueue(config.dbPath);
  try {
    return callback(queue);
  } finally {
    queue.close();
  }
}

export async function waitForCrm(
  page,
  config,
  timeoutMs = Math.min(config.scanTimeoutMs, 120_000),
) {
  const deadline = Date.now() + timeoutMs;
  // После commit страница портала ещё успевает заменить стартовый документ.
  // Даём ей короткую фору, чтобы не опрашивать промежуточный контекст.
  await delay(Math.min(1_500, Math.max(0, deadline - Date.now())));
  while (true) {
    try {
      const state = await page.evaluate(() => ({
        messenger: Boolean(document.querySelector('[data-testid="im-messenger"]')),
        password: Boolean(document.querySelector('input[type="password"]')),
      }));
      if (state.messenger) return;
      if (state.password) {
        throw new IntakeError('AUTH_REQUIRED', 'Сессия CRM не авторизована; выполните login');
      }
    } catch (error) {
      // A CRM page can replace its document while loading. The next poll runs
      // against the new document instead of failing the whole scan.
      if (error instanceof IntakeError) throw error;
    }
    if (Date.now() >= deadline) {
      const snapshot = await inspectLogin(page);
      if (isLoginSnapshot(snapshot)) {
        throw new IntakeError('AUTH_REQUIRED', 'Сессия CRM не авторизована; выполните login');
      }
      throw new IntakeError('CRM_NOT_READY', 'Не дождались загрузки мессенджера CRM', {
        hint: 'Проверьте вход командой login и повторите',
      });
    }
    await delay(Math.min(500, Math.max(0, deadline - Date.now())));
  }
}

/**
 * Битрикс при нестабильной сети иногда закрывает часть JS-соединений и
 * остаётся без мессенджера. Повторное открытие портала — безопасная
 * идемпотентная загрузка; сообщения и черновик на этом шаге не трогаются.
 */
export async function loadCrmWithRetry(session, config, {
  open = openCrm,
  wait = waitForCrm,
  sleep = delay,
  attempts = 3,
  retryDelayMs = 1_500,
  attemptTimeoutMs = Math.min(
    45_000,
    Math.max(5_000, Math.floor(config.scanTimeoutMs / attempts)),
  ),
} = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await open(session, config);
      await wait(session.page, config, attemptTimeoutMs);
      return { attempts: attempt };
    } catch (error) {
      const retryable =
        error instanceof IntakeError &&
        (error.code === 'CRM_NOT_READY' || error.code === 'NAVIGATION_FAILED');
      if (!retryable || attempt === attempts) throw error;
      await sleep(retryDelayMs);
    }
  }
  throw new IntakeError('CRM_NOT_READY', 'Не удалось открыть CRM после нескольких попыток');
}

async function withAuthenticatedAdapter(config, callback) {
  const lock = new BrowserLock(config.lockPath);
  lock.acquire();
  let session;
  try {
    session = await launchSession(config);
    await loadCrmWithRetry(session, config);
    const adapter = createBitrixDomAdapter(session.page, {
      readyTimeoutMs: config.scanTimeoutMs,
    });
    return await callback(adapter);
  } finally {
    await closeSession(session);
    lock.release();
  }
}

function publicClarifyResult(result) {
  return {
    ok: true,
    recovered: Boolean(result.recovered),
    batchId: result.batch.id,
    batchStatus: result.batch.status,
    clarification: {
      id: result.clarification.id,
      status: result.clarification.status,
      sentMessageId: result.clarification.sentMessageId,
      fields: result.clarification.fields,
    },
  };
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const config = loadConfig();
  const { positional, options } = parseOptions(rest);

  if (command === 'login') {
    const result = await runLogin(config, { logger: (line) => console.log(line) });
    console.log(JSON.stringify({ ok: result.ok, state: result.state }));
    return 0;
  }

  if (command === 'pending') {
    withQueue(config, (queue) => {
      console.log(JSON.stringify({ batches: queue.listPendingBatches() }));
    });
    return 0;
  }

  if (command === 'show-batch') {
    const batchId = positional[0];
    if (!batchId) throw new IntakeError('INVALID_ARGUMENTS', 'Укажите batchId');
    withQueue(config, (queue) => {
      const batch = queue.getBatch(batchId);
      if (!batch) throw new IntakeError('NOT_FOUND', 'Пакет не найден', { batchId });
      const activeClarification = queue.getActiveClarificationForBatch(batchId);
      const taskId = batch.outcome?.taskId;
      const task = taskId ? queue.getTask(taskId) : null;
      console.log(JSON.stringify({ batch, activeClarification, task }));
    });
    return 0;
  }

  if (command === 'skip') {
    const batchId = positional[0];
    if (!batchId) throw new IntakeError('INVALID_ARGUMENTS', 'Укажите batchId');
    const reason = requiredOption(options, 'reason');
    withQueue(config, (queue) => {
      const batch = skipBatch(queue, batchId, reason);
      console.log(JSON.stringify({ ok: true, batchId: batch.id, status: batch.status }));
    });
    return 0;
  }

  if (command === 'enqueue') {
    const batchId = positional[0];
    if (!batchId) throw new IntakeError('INVALID_ARGUMENTS', 'Укажите batchId');
    const draftFile = requiredOption(options, 'draft-file');
    let draft;
    try {
      draft = JSON.parse(fs.readFileSync(path.resolve(draftFile), 'utf8'));
    } catch (error) {
      throw new IntakeError('INVALID_DRAFT_FILE', 'Не удалось прочитать JSON черновика', {
        reason: String(error?.message || error).slice(0, 160),
      });
    }
    withQueue(config, (queue) => {
      const result = enqueueDraft(queue, batchId, draft);
      console.log(JSON.stringify({ ok: true, created: result.created, task: result.task }));
    });
    return 0;
  }

  if (command === 'clarify') {
    const batchId = positional[0];
    if (!batchId) throw new IntakeError('INVALID_ARGUMENTS', 'Укажите batchId');
    const fields = requiredOption(options, 'fields')
      .split(',')
      .map((field) => field.trim())
      .filter(Boolean);
    const context = {};
    if (typeof options.type === 'string') context.type = options.type;
    if (options['replace-deleted'] !== undefined && options['replace-deleted'] !== true) {
      throw new IntakeError('INVALID_ARGUMENTS', '--replace-deleted используется без значения');
    }
    const replaceDeleted = options['replace-deleted'] === true;
    const result = await withQueueAsync(config, (queue) =>
      withAuthenticatedAdapter(config, (adapter) =>
        clarifyBatch({ queue, adapter, batchId, fields, context, replaceDeleted }),
      ),
    );
    console.log(JSON.stringify(publicClarifyResult(result)));
    return 0;
  }

  if (command === 'scan') {
    let scanLimit;
    if (options.limit !== undefined) {
      scanLimit = Number(options.limit);
      if (!Number.isInteger(scanLimit) || scanLimit < 0) {
        throw new IntakeError('INVALID_ARGUMENTS', '--limit должен быть целым числом >= 0');
      }
    }
    const selfDialogId = process.env.CHAT_INTAKE_SELF_DIALOG_ID || null;
    const result = await withQueueAsync(config, (queue) =>
      withAuthenticatedAdapter(config, (adapter) =>
        scanInbox({ adapter, queue, config: { selfDialogId, scanLimit } }),
      ),
    );
    // В stdout scan попадает только безопасная сводка без имён и текстов.
    // Содержимое новых пакетов читается отдельно командой pending.
    console.log(
      JSON.stringify({
        ok: true,
        summary: result.summary,
        pendingCount: result.pending.length,
        openBatches: result.openBatches,
      }),
    );
    return 0;
  }

  if (command === 'tasks') {
    withQueue(config, (queue) => {
      const taskId = positional[0];
      if (taskId) {
        const task = queue.getTask(taskId);
        if (!task) throw new IntakeError('NOT_FOUND', 'Задача не найдена', { taskId });
        console.log(JSON.stringify({ task, events: queue.getTaskEvents(taskId) }));
      } else {
        console.log(JSON.stringify({ tasks: queue.listTasks() }));
      }
    });
    return 0;
  }

  if (command === 'notify') {
    if (positional.length > 0) {
      throw new IntakeError('INVALID_ARGUMENTS', 'Команда notify не принимает позиционные аргументы');
    }
    for (const key of Object.keys(options)) {
      if (key !== 'once') {
        throw new IntakeError('INVALID_ARGUMENTS', `Неизвестный параметр notify: --${key}`);
      }
    }
    if (options.once !== undefined && options.once !== true) {
      throw new IntakeError('INVALID_ARGUMENTS', '--once используется без значения');
    }
    const notifyConfig = loadNotifyConfig(process.env, { workspaceRoot: config.workspaceRoot });
    const browserConfig = loadNotifyBrowserConfig(process.env, { crmUrl: notifyConfig.crmUrl });

    if (options.once === true) {
      const result = await withAuthenticatedAdapter(browserConfig, (adapter) =>
        runNotifyOnce({ config: notifyConfig, adapter, now: () => new Date() }),
      );
      console.log(
        JSON.stringify({
          ok: result.ok,
          retry: result.retry,
          retryCode: result.retryCode,
          summary: result.summary,
        }),
      );
      return result.ok ? 0 : 1;
    }

    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const logTick = (result, { tick }) => {
      const summary = result.summary;
      const active =
        result.retry ||
        summary.baselined > 0 ||
        summary.inspected > 0 ||
        summary.eventsCreated > 0 ||
        summary.eventsSent > 0 ||
        summary.duplicates > 0 ||
        summary.errors > 0;
      if (active) {
        console.log(
          JSON.stringify({
            tick,
            ok: !result.retry,
            retry: result.retry,
            retryCode: result.retryCode,
            summary,
          }),
        );
      }
    };
    let outcome;
    try {
      outcome = await withAuthenticatedAdapter(browserConfig, (adapter) =>
        runNotifyLoop({
          config: notifyConfig,
          adapter,
          signal: controller.signal,
          onTick: logTick,
          now: () => new Date(),
        }),
      );
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    console.log(
      JSON.stringify({
        stopped: outcome.stopped,
        ticks: outcome.ticks,
        ok: outcome.ok,
        last: outcome.lastResult
          ? {
              retry: outcome.lastResult.retry,
              retryCode: outcome.lastResult.retryCode,
              summary: outcome.lastResult.summary,
            }
          : null,
      }),
    );
    return outcome.ok ? 0 : 1;
  }

  throw new IntakeError('UNKNOWN_COMMAND', `Неизвестная команда: ${command || '(пусто)'}`);
}

async function withQueueAsync(config, callback) {
  const queue = openQueue(config.dbPath);
  try {
    return await callback(queue);
  } finally {
    queue.close();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invokedPath === import.meta.url) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      printError(error);
      process.exitCode = error?.code === 'LOCKED' ? 2 : 1;
    },
  );
}
