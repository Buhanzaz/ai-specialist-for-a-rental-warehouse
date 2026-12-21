import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Корень репозитория определяется по положению модуля, а не по cwd:
// относительные пути конфигурации по контракту разрешаются от корня.
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_CONFIG_REL = '.runtime/notification-hub/config.json';
export const DEFAULT_CONFIG_PATH = resolve(REPO_ROOT, DEFAULT_CONFIG_REL);
export const DEFAULT_BIND_PORT = 8787;
export const DEFAULT_POLL_INTERVAL_MS = 1500;
export const DEFAULT_PING_INTERVAL_MS = 30_000;
export const MIN_PING_INTERVAL_MS = 25_000;
export const MAX_POLL_INTERVAL_MS = 3_600_000;
export const MIN_TOKEN_BYTES = 32;

const MAX_TOKEN_CHARS = 1024;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function decodeConfiguredToken(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_CHARS) {
    return null;
  }
  let decoded = null;
  // Строка из одних hex-символов может быть как hex, так и base64url.
  // Принимаем наиболее длинную допустимую трактовку: например, 43-символьный
  // base64url из букв A-F — это 32 байта, хотя как hex он нечётной длины.
  if (/^[0-9a-fA-F]+$/.test(token) && token.length % 2 === 0) {
    const bytes = Buffer.from(token, 'hex');
    if (bytes.length >= MIN_TOKEN_BYTES) decoded = bytes;
  }
  // Длины 4k+1 не существует в base64url (остаётся неполный байт).
  if (/^[A-Za-z0-9_-]+$/.test(token) && token.length % 4 !== 1) {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.length >= MIN_TOKEN_BYTES && (!decoded || bytes.length > decoded.length)) {
      decoded = bytes;
    }
  }
  return decoded;
}

export function isValidConfiguredToken(token) {
  const bytes = decodeConfiguredToken(token);
  return bytes !== null && bytes.length >= MIN_TOKEN_BYTES;
}

function equalBuffers(left, right) {
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function isTailscaleIPv4(address) {
  if (typeof address !== 'string' || !isIPv4(address)) return false;
  const parts = address.split('.').map(Number);
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

/**
 * Находит первый не внутренний IPv4-адрес Tailscale (100.64.0.0/10).
 * Возвращает null, если такого интерфейса нет: молча подставлять 0.0.0.0 нельзя.
 */
export function detectTailscaleIPv4(interfaces = networkInterfaces()) {
  for (const entries of Object.values(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (!entry || entry.internal) continue;
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      if (isTailscaleIPv4(entry.address)) return entry.address;
    }
  }
  return null;
}

function requirePath(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigError(`Поле ${field} должно быть непустой строкой пути`);
  }
  return value.trim();
}

export function resolveFromRepo(value) {
  return isAbsolute(value) ? resolve(value) : resolve(REPO_ROOT, value);
}

function samePath(left, right) {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Проверяет уже разобранный JSON конфигурации и возвращает нормализованную копию.
 * Значения секретов никогда не попадают в текст ошибок.
 */
export function validateConfig(raw) {
  if (!isPlainObject(raw)) {
    throw new ConfigError('Конфигурация должна быть JSON-объектом');
  }

  if (typeof raw.bindHost !== 'string' || !isIPv4(raw.bindHost.trim())) {
    throw new ConfigError('Поле bindHost должно быть корректным IPv4-адресом');
  }
  const bindHost = raw.bindHost.trim();

  if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
    throw new ConfigError('Поле port должно быть целым числом от 1 до 65535');
  }

  if (!isValidConfiguredToken(raw.deviceToken)) {
    throw new ConfigError(
      `Поле deviceToken должно быть секретом не короче ${MIN_TOKEN_BYTES} байт в hex или base64url`,
    );
  }
  if (!isValidConfiguredToken(raw.ingestToken)) {
    throw new ConfigError(
      `Поле ingestToken должно быть секретом не короче ${MIN_TOKEN_BYTES} байт в hex или base64url`,
    );
  }
  // Авторизация сравнивает переданные строки, поэтому разные строки — разные
  // секреты, даже если hex- и base64url-представления декодируются в те же байты.
  if (
    equalBuffers(
      Buffer.from(raw.deviceToken, 'utf8'),
      Buffer.from(raw.ingestToken, 'utf8'),
    )
  ) {
    throw new ConfigError('Токены deviceToken и ingestToken должны различаться');
  }

  const queueDb = resolveFromRepo(requirePath(raw.queueDb, 'queueDb'));
  const dbPath = resolveFromRepo(requirePath(raw.dbPath, 'dbPath'));
  if (samePath(queueDb, dbPath)) {
    throw new ConfigError('Пути queueDb и dbPath должны указывать на разные файлы');
  }

  if (
    !Number.isInteger(raw.pollIntervalMs) ||
    raw.pollIntervalMs < 1 ||
    raw.pollIntervalMs > MAX_POLL_INTERVAL_MS
  ) {
    throw new ConfigError(
      `Поле pollIntervalMs должно быть целым числом от 1 до ${MAX_POLL_INTERVAL_MS}`,
    );
  }

  let pingIntervalMs = DEFAULT_PING_INTERVAL_MS;
  if (raw.pingIntervalMs !== undefined) {
    if (
      !Number.isInteger(raw.pingIntervalMs) ||
      raw.pingIntervalMs < MIN_PING_INTERVAL_MS ||
      raw.pingIntervalMs > MAX_POLL_INTERVAL_MS
    ) {
      throw new ConfigError(
        `Поле pingIntervalMs должно быть целым числом от ${MIN_PING_INTERVAL_MS} до ${MAX_POLL_INTERVAL_MS}`,
      );
    }
    pingIntervalMs = raw.pingIntervalMs;
  }

  // Необязательные поля сверх схемы намеренно игнорируются: контракт разрешает
  // хранить в config.json дополнительные ключи.
  return {
    bindHost,
    port: raw.port,
    deviceToken: raw.deviceToken,
    ingestToken: raw.ingestToken,
    queueDb,
    dbPath,
    pollIntervalMs: raw.pollIntervalMs,
    pingIntervalMs,
  };
}

export function resolveConfigPath({ configPath, env = process.env } = {}) {
  let selected;
  if (configPath !== undefined && configPath !== null) {
    if (typeof configPath !== 'string' || configPath.trim().length === 0) {
      throw new ConfigError('Путь к конфигурации должен быть непустой строкой');
    }
    selected = configPath.trim();
  } else if (typeof env?.NOTIFY_HUB_CONFIG === 'string' && env.NOTIFY_HUB_CONFIG.trim().length > 0) {
    selected = env.NOTIFY_HUB_CONFIG.trim();
  } else {
    return DEFAULT_CONFIG_PATH;
  }
  return resolveFromRepo(selected);
}

export function loadConfig({ configPath, env = process.env } = {}) {
  const resolvedPath = resolveConfigPath({ configPath, env });
  let text;
  try {
    text = readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new ConfigError(
        `Файл конфигурации не найден: ${resolvedPath}. Сначала выполните команду init.`,
      );
    }
    throw new ConfigError(
      `Не удалось прочитать файл конфигурации (${error?.code ?? 'ошибка ввода-вывода'})`,
    );
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError('Файл конфигурации не является корректным JSON');
  }
  return validateConfig(raw);
}

function coerceInteger(value, field) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value.trim())) {
    return Number(value.trim());
  }
  throw new ConfigError(`Поле ${field} должно быть целым числом`);
}

/**
 * Создаёт новый config.json с криптографически случайными токенами.
 * Существующий файл не перезаписывается без явного force: так нельзя случайно
 * потерять токены уже настроенного телефона. Сами секреты не печатаются.
 */
export function initConfig(options = {}) {
  const {
    env = process.env,
    force = false,
    interfaces = networkInterfaces(),
  } = options;
  if (typeof force !== 'boolean') {
    throw new ConfigError('Параметр force должен быть булевым');
  }
  const configPath = resolveConfigPath({ configPath: options.configPath, env });

  let bindHost;
  if (options.host !== undefined) {
    if (typeof options.host !== 'string' || !isIPv4(options.host.trim())) {
      throw new ConfigError('Параметр host должен быть корректным IPv4-адресом');
    }
    bindHost = options.host.trim();
  } else {
    bindHost = detectTailscaleIPv4(interfaces);
    if (!bindHost) {
      throw new ConfigError(
        'Не найден IPv4-адрес Tailscale (100.64.0.0/10). Укажите bindHost явно, например --host 127.0.0.1 для автономного теста.',
      );
    }
  }

  const port =
    options.port === undefined ? DEFAULT_BIND_PORT : coerceInteger(options.port, 'port');
  const pollIntervalMs =
    options.pollIntervalMs === undefined
      ? DEFAULT_POLL_INTERVAL_MS
      : coerceInteger(options.pollIntervalMs, 'pollIntervalMs');

  let deviceToken;
  let ingestToken;
  do {
    deviceToken = randomBytes(32).toString('hex');
    ingestToken = randomBytes(32).toString('hex');
  } while (deviceToken === ingestToken);

  const raw = {
    bindHost,
    port,
    deviceToken,
    ingestToken,
    queueDb:
      options.queueDb === undefined ? '.runtime/queue/tasks.sqlite3' : options.queueDb,
    dbPath:
      options.dbPath === undefined
        ? '.runtime/notification-hub/events.sqlite3'
        : options.dbPath,
    pollIntervalMs,
  };
  // Валидируем до создания каталогов и файлов.
  const normalized = validateConfig(raw);

  if (!force && existsSync(configPath)) {
    throw new ConfigError(
      `Файл конфигурации уже существует: ${configPath}. Для намеренной перегенерации используйте --force.`,
    );
  }

  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // На Windows POSIX-режим может не применяться; каталог .runtime игнорируется.
    }
    if (!force && existsSync(configPath)) {
      throw new ConfigError('Файл конфигурации уже существует');
    }
    renameSync(tmpPath, configPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(
      `Не удалось записать файл конфигурации (${error?.code ?? 'ошибка ввода-вывода'})`,
    );
  }

  return { configPath, config: normalized };
}

function formatHostForUrl(host) {
  return host.includes(':') ? `[${host}]` : host;
}

/**
 * Параметры подключения для пользователя. Токены возвращаются только явно
 * вызванной командой connection и никогда не пишутся в журнал сервера.
 */
export function connectionInfo(
  config,
  { includeIngestToken = false, interfaces = networkInterfaces() } = {},
) {
  let connectHost = config.bindHost;
  if (connectHost === '0.0.0.0') {
    connectHost = detectTailscaleIPv4(interfaces) ?? '127.0.0.1';
  }
  const urlHost = formatHostForUrl(connectHost);
  const info = {
    bindHost: config.bindHost,
    connectHost,
    port: config.port,
    websocketUrl: `ws://${urlHost}:${config.port}/ws`,
    deviceToken: config.deviceToken,
  };
  if (includeIngestToken) {
    info.ingestUrl = `http://${urlHost}:${config.port}/internal/events`;
    info.ingestToken = config.ingestToken;
  }
  return info;
}
