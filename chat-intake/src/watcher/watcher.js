import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { MODULE_ROOT } from '../browser/config.js';
import { IntakeError } from '../errors.js';

export const DEFAULT_WATCH_INTERVAL_MS = 30_000;
export const DEFAULT_MAX_TRANSIENT_ERRORS = 3;
export const TRANSIENT_SCAN_ERROR_CODES = Object.freeze(
  new Set(['LOCKED', 'CRM_NOT_READY', 'NAVIGATION_FAILED', 'SCAN_TIMEOUT']),
);

function parseInteger(value, name, { min, max }) {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new IntakeError('INVALID_ARGUMENTS', `${name} должен быть целым числом`, {
      field: name,
    });
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new IntakeError('INVALID_ARGUMENTS', `${name} должен быть от ${min} до ${max}`, {
      field: name,
      min,
      max,
    });
  }
  return parsed;
}

export function parseWatcherArgs(args = [], env = process.env) {
  let intervalMs =
    env.CHAT_INTAKE_WATCH_INTERVAL_MS === undefined ||
    env.CHAT_INTAKE_WATCH_INTERVAL_MS === ''
      ? DEFAULT_WATCH_INTERVAL_MS
      : parseInteger(env.CHAT_INTAKE_WATCH_INTERVAL_MS, 'CHAT_INTAKE_WATCH_INTERVAL_MS', {
          min: 1_000,
          max: 3_600_000,
        });
  let maxTransientErrors =
    env.CHAT_INTAKE_WATCH_MAX_ERRORS === undefined || env.CHAT_INTAKE_WATCH_MAX_ERRORS === ''
      ? DEFAULT_MAX_TRANSIENT_ERRORS
      : parseInteger(env.CHAT_INTAKE_WATCH_MAX_ERRORS, 'CHAT_INTAKE_WATCH_MAX_ERRORS', {
          min: 1,
          max: 100,
        });

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--interval-ms') {
      if (index + 1 >= args.length) {
        throw new IntakeError('INVALID_ARGUMENTS', 'Не указано значение --interval-ms');
      }
      intervalMs = parseInteger(args[index + 1], '--interval-ms', {
        min: 1_000,
        max: 3_600_000,
      });
      index += 1;
    } else if (arg === '--max-transient-errors') {
      if (index + 1 >= args.length) {
        throw new IntakeError('INVALID_ARGUMENTS', 'Не указано значение --max-transient-errors');
      }
      maxTransientErrors = parseInteger(args[index + 1], '--max-transient-errors', {
        min: 1,
        max: 100,
      });
      index += 1;
    } else {
      throw new IntakeError('INVALID_ARGUMENTS', `Неизвестный параметр watcher: ${arg}`);
    }
  }

  return { intervalMs, maxTransientErrors };
}

export function parseScanCliResult({ code, stdout = '', stderr = '' }) {
  if (code !== 0) {
    const lines = String(stderr)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const errorLine =
      lines.find((line) => /^[A-Z][A-Z0-9_]*:\s/.test(line)) || lines[0] || '';
    const match = errorLine.match(/^([A-Z][A-Z0-9_]*):\s*(.*)$/);
    const errorCode = code === 2 ? 'LOCKED' : match?.[1] || 'SCAN_FAILED';
    const message = match?.[2]?.trim() || `scan завершился с кодом ${String(code)}`;
    throw new IntakeError(errorCode, message, { exitCode: code });
  }

  const outputLines = String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let parsed;
  try {
    parsed = JSON.parse(outputLines.at(-1) ?? '');
  } catch {
    throw new IntakeError('INVALID_SCAN_OUTPUT', 'scan вернул некорректный JSON');
  }
  if (
    !parsed ||
    parsed.ok !== true ||
    !Number.isInteger(parsed.pendingCount) ||
    parsed.pendingCount < 0 ||
    !Array.isArray(parsed.openBatches)
  ) {
    throw new IntakeError('INVALID_SCAN_OUTPUT', 'scan вернул неполную сводку');
  }
  return parsed;
}

export function createCliScan({
  cwd = MODULE_ROOT,
  env = process.env,
  timeoutMs = 600_000,
} = {}) {
  const cliPath = path.join(cwd, 'src', 'cli.js');
  return () =>
    new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callback(value);
      };

      const child = spawn(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', cliPath, 'scan'],
        {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      const timer = setTimeout(() => {
        child.kill();
        finish(
          reject,
          new IntakeError('SCAN_TIMEOUT', 'scan не завершился за отведённое время', {
            timeoutMs,
          }),
        );
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout = `${stdout}${chunk}`.slice(-500_000);
      });
      child.stderr.on('data', (chunk) => {
        stderr = `${stderr}${chunk}`.slice(-100_000);
      });
      child.on('error', (error) => {
        finish(
          reject,
          new IntakeError('SCAN_SPAWN_FAILED', 'Не удалось запустить scan', {
            reason: String(error?.message || error),
          }),
        );
      });
      child.on('close', (code) => {
        try {
          finish(resolve, parseScanCliResult({ code: code ?? -1, stdout, stderr }));
        } catch (error) {
          finish(reject, error);
        }
      });
    });
}

/**
 * Детерминированный watcher: сам вызывает scan, не запускает модель и
 * завершается только когда появился pending либо нужна помощь агента/человека.
 * Возвращённая сводка не содержит имён и текстов переписки.
 */
export async function runWatcher({
  scan,
  sleep = (ms) => delay(ms),
  intervalMs = DEFAULT_WATCH_INTERVAL_MS,
  maxTransientErrors = DEFAULT_MAX_TRANSIENT_ERRORS,
  onEvent = () => {},
}) {
  if (typeof scan !== 'function') {
    throw new IntakeError('INVALID_ARGUMENTS', 'scan должен быть функцией');
  }
  if (!Number.isInteger(intervalMs) || intervalMs < 1) {
    throw new IntakeError('INVALID_ARGUMENTS', 'intervalMs должен быть положительным целым');
  }
  if (!Number.isInteger(maxTransientErrors) || maxTransientErrors < 1) {
    throw new IntakeError('INVALID_ARGUMENTS', 'maxTransientErrors должен быть положительным целым');
  }

  let scans = 0;
  let consecutiveTransientErrors = 0;

  while (true) {
    let result;
    try {
      result = await scan();
    } catch (error) {
      const code = error?.code || 'SCAN_FAILED';
      if (!TRANSIENT_SCAN_ERROR_CODES.has(code)) throw error;
      consecutiveTransientErrors += 1;
      onEvent({
        event: 'transient_error',
        code,
        message: String(error?.message || error),
        consecutiveTransientErrors,
        maxTransientErrors,
        scans,
      });
      if (consecutiveTransientErrors >= maxTransientErrors) throw error;
      await sleep(intervalMs);
      continue;
    }

    scans += 1;
    consecutiveTransientErrors = 0;
    if (
      !result ||
      result.ok !== true ||
      !Number.isInteger(result.pendingCount) ||
      result.pendingCount < 0 ||
      !Array.isArray(result.openBatches)
    ) {
      throw new IntakeError('INVALID_SCAN_OUTPUT', 'scan вернул неполную сводку');
    }

    const scanErrors = Array.isArray(result.summary?.errors) ? result.summary.errors : [];
    if (result.pendingCount > 0) {
      const summary = {
        event: 'pending_found',
        intervalMs,
        scans,
        summary: result.summary ?? null,
        pendingCount: result.pendingCount,
        openBatches: result.openBatches,
      };
      onEvent(summary);
      return summary;
    }
    if (scanErrors.length > 0) {
      const summary = {
        event: 'scan_errors',
        intervalMs,
        scans,
        summary: result.summary,
        errors: scanErrors,
      };
      onEvent(summary);
      return summary;
    }

    onEvent({
      event: 'scan_ok',
      scans,
      summary: result.summary ?? null,
      pendingCount: 0,
    });
    await sleep(intervalMs);
  }
}
