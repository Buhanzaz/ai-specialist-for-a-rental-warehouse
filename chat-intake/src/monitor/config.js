import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';

import { DEFAULT_CRM_URL, WORKSPACE_ROOT } from '../browser/config.js';
import { IntakeError } from '../errors.js';

export const NOTIFY_DEFAULTS = Object.freeze({
  pollIntervalMs: 15_000,
  retryDelayMs: 5_000,
  auditIntervalMs: 900_000,
  auditBatchSize: 4,
  httpTimeoutMs: 5_000,
  chatUrlMode: 'deep',
});

export const NOTIFY_ENV = Object.freeze({
  ingestUrl: 'CHAT_NOTIFY_INGEST_URL',
  ingestToken: 'CHAT_NOTIFY_INGEST_TOKEN',
  statePath: 'CHAT_NOTIFY_STATE_PATH',
  crmUrl: 'CHAT_NOTIFY_CRM_URL',
  chatUrlMode: 'CHAT_NOTIFY_CHAT_URL_MODE',
  pollIntervalMs: 'CHAT_NOTIFY_POLL_INTERVAL_MS',
  retryDelayMs: 'CHAT_NOTIFY_RETRY_DELAY_MS',
  auditIntervalMs: 'CHAT_NOTIFY_AUDIT_INTERVAL_MS',
  auditBatchSize: 'CHAT_NOTIFY_AUDIT_BATCH_SIZE',
  httpTimeoutMs: 'CHAT_NOTIFY_HTTP_TIMEOUT_MS',
  selfDialogId: 'CHAT_INTAKE_SELF_DIALOG_ID',
});

export const NOTIFY_HUB_ENV = 'NOTIFY_HUB_CONFIG';
export const DEFAULT_NOTIFY_HUB_REL = path.join('.runtime', 'notification-hub', 'config.json');

function configError(message) {
  return new IntakeError('NOTIFY_CONFIG_INVALID', message);
}

function readInt(env, name, fallback, { min, max }) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw configError(`${name}: ожидается целое число от ${min} до ${max}`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw configError(`${name}: допустимое значение от ${min} до ${max}`);
  }
  return value;
}

function parseIngestUrl(raw, source = NOTIFY_ENV.ingestUrl) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw configError(`${source}: не задан URL ingest-эндпоинта ПК-моста`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw configError(`${source}: некорректный URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw configError(`${source}: поддерживаются только http/https`);
  }
  if (url.username || url.password) {
    throw configError(`${source}: учётные данные в URL не допускаются`);
  }
  if (url.pathname !== '/internal/events' || url.search || url.hash) {
    throw configError(
      `${source}: ожидается http(s)://<хост>[:порт]/internal/events без query и hash`,
    );
  }
  return url.href;
}

function parseBearerToken(raw, source = NOTIFY_ENV.ingestToken) {
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (!token) {
    throw configError(`${source}: не задан токен ingest ПК-моста`);
  }
  if (/\s/.test(token)) {
    throw configError(`${source}: токен не должен содержать пробелы`);
  }
  if (!/^[\x21-\x7E]+$/.test(token)) {
    throw configError(`${source}: токен должен состоять из видимых ASCII-символов`);
  }
  if (Buffer.byteLength(token, 'utf8') < 32) {
    throw configError(
      `${source}: токен короче минимальных 32 байт, которые принимает ПК-мост`,
    );
  }
  return token;
}

function hubConfigError(message) {
  return configError(`${NOTIFY_HUB_ENV}: ${message}`);
}

function resolveHubConfigPath(env, options, workspaceRoot) {
  const raw = options.hubConfigPath !== undefined ? options.hubConfigPath : env[NOTIFY_HUB_ENV];
  if (raw === undefined || raw === null) {
    return path.resolve(workspaceRoot, DEFAULT_NOTIFY_HUB_REL);
  }
  if (typeof raw !== 'string') {
    throw hubConfigError('путь к config.json должен быть строкой или не задаваться');
  }
  const trimmed = raw.trim();
  return path.resolve(workspaceRoot, trimmed === '' ? DEFAULT_NOTIFY_HUB_REL : trimmed);
}

function readHubConfig(hubConfigPath) {
  let text;
  try {
    text = fs.readFileSync(hubConfigPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw hubConfigError(
        `конфигурация ПК-моста не найдена (${hubConfigPath}); задайте ${NOTIFY_HUB_ENV} ` +
          `или переопределите ${NOTIFY_ENV.ingestUrl} и ${NOTIFY_ENV.ingestToken}`,
      );
    }
    throw hubConfigError(
      `не удалось прочитать конфигурацию ПК-моста (${error?.code ?? 'ошибка ввода-вывода'})`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw hubConfigError('файл конфигурации ПК-моста содержит некорректный JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw hubConfigError('корень конфигурации ПК-моста должен быть JSON-объектом');
  }
  return parsed;
}

function ingestUrlFromHub(hub) {
  const host = typeof hub.bindHost === 'string' ? hub.bindHost.trim() : '';
  if (isIP(host) !== 4) {
    throw hubConfigError('bindHost в конфигурации ПК-моста должен быть корректным IPv4-адресом');
  }
  if (!Number.isInteger(hub.port) || hub.port < 1 || hub.port > 65_535) {
    throw hubConfigError('port в конфигурации ПК-моста должен быть целым числом 1..65535');
  }
  // Мост, слушающий все интерфейсы, монитор достигает через loopback.
  const dialHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  return parseIngestUrl(
    `http://${dialHost}:${hub.port}/internal/events`,
    `bindHost/port из ${NOTIFY_HUB_ENV}`,
  );
}

function parseCrmUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw configError('URL CRM некорректен');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw configError('URL CRM должен использовать http/https');
  }
  return raw;
}

/**
 * Настройки наблюдателя реальных чатов. URL и токен ingest берутся из
 * явного параметра или окружения (CHAT_NOTIFY_INGEST_URL/TOKEN), а
 * недостающие значения — из config.json ПК-моста (NOTIFY_HUB_CONFIG либо
 * .runtime/notification-hub/config.json). Токен никогда не попадает в
 * состояние, сводки и сообщения об ошибках.
 */
export function loadNotifyConfig(env = process.env, options = {}) {
  const workspaceRoot = options.workspaceRoot || WORKSPACE_ROOT;
  // Явно заданный (пусть даже пустой/undefined) env-параметр — это override,
  // а не повод молча взять секрет из файла моста.
  let urlProvided = options.ingestUrl !== undefined;
  let explicitUrl = urlProvided ? options.ingestUrl : undefined;
  if (!urlProvided && Object.hasOwn(env, NOTIFY_ENV.ingestUrl)) {
    urlProvided = true;
    explicitUrl = env[NOTIFY_ENV.ingestUrl];
  }
  let tokenProvided = options.ingestToken !== undefined;
  let explicitToken = tokenProvided ? options.ingestToken : undefined;
  if (!tokenProvided && Object.hasOwn(env, NOTIFY_ENV.ingestToken)) {
    tokenProvided = true;
    explicitToken = env[NOTIFY_ENV.ingestToken];
  }
  let hub = null;
  if (!urlProvided || !tokenProvided) {
    const hubConfigPath = resolveHubConfigPath(env, options, workspaceRoot);
    hub = readHubConfig(hubConfigPath);
  }
  const ingestUrl =
    urlProvided
      ? parseIngestUrl(explicitUrl)
      : ingestUrlFromHub(hub);
  const ingestToken =
    tokenProvided
      ? parseBearerToken(explicitToken)
      : parseBearerToken(hub?.ingestToken, `ingestToken из ${NOTIFY_HUB_ENV}`);
  const crmUrl = parseCrmUrl(
    env[NOTIFY_ENV.crmUrl] ||
      options.crmUrl ||
      env.CHAT_INTAKE_CRM_URL ||
      DEFAULT_CRM_URL,
  );
  const statePath = path.resolve(
    env[NOTIFY_ENV.statePath] ||
      options.statePath ||
      path.join(workspaceRoot, '.runtime', 'chat-notify', 'state.json'),
  );
  const modeRaw = String(env[NOTIFY_ENV.chatUrlMode] || options.chatUrlMode || NOTIFY_DEFAULTS.chatUrlMode)
    .trim()
    .toLowerCase();
  if (modeRaw !== 'deep' && modeRaw !== 'base') {
    throw configError(`${NOTIFY_ENV.chatUrlMode}: допустимо только deep или base`);
  }
  const selfDialogIdRaw =
    options.selfDialogId !== undefined ? options.selfDialogId : env[NOTIFY_ENV.selfDialogId];
  const selfDialogId = String(selfDialogIdRaw ?? '').trim() || null;

  return {
    ingestUrl,
    ingestToken,
    statePath,
    crmUrl,
    chatUrlMode: modeRaw,
    pollIntervalMs: readInt(
      env,
      NOTIFY_ENV.pollIntervalMs,
      NOTIFY_DEFAULTS.pollIntervalMs,
      { min: 100, max: 3_600_000 },
    ),
    retryDelayMs: readInt(
      env,
      NOTIFY_ENV.retryDelayMs,
      NOTIFY_DEFAULTS.retryDelayMs,
      { min: 100, max: 3_600_000 },
    ),
    auditIntervalMs: readInt(
      env,
      NOTIFY_ENV.auditIntervalMs,
      NOTIFY_DEFAULTS.auditIntervalMs,
      { min: 1_000, max: 86_400_000 },
    ),
    auditBatchSize: readInt(
      env,
      NOTIFY_ENV.auditBatchSize,
      NOTIFY_DEFAULTS.auditBatchSize,
      { min: 0, max: 50 },
    ),
    httpTimeoutMs: readInt(
      env,
      NOTIFY_ENV.httpTimeoutMs,
      NOTIFY_DEFAULTS.httpTimeoutMs,
      { min: 100, max: 120_000 },
    ),
    selfDialogId,
  };
}
