import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const MODULE_ROOT = path.resolve(HERE, '..', '..');
export const WORKSPACE_ROOT = path.resolve(MODULE_ROOT, '..');
export const DEFAULT_CRM_URL = 'https://b24-hf0yxh.bitrix24.ru/online/';
export const DEFAULT_DB_PATH = path.join(WORKSPACE_ROOT, '.runtime', 'queue-test', 'tasks.sqlite3');
export const DEFAULT_RUNTIME_ROOT = path.join(WORKSPACE_ROOT, '.runtime', 'chat-intake-test');
export const DEFAULT_NOTIFY_RUNTIME_ROOT = path.join(WORKSPACE_ROOT, '.runtime', 'chat-intake');

const WINDOWS_CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

/**
 * Finds an installed browser without ever downloading one.
 * Playwright's bundled path is the last resort because this module pins
 * playwright-core and relies on the browser already installed on the machine.
 */
export function findBrowserExecutable(env = process.env) {
  const candidates = [];
  if (env.CHAT_INTAKE_CHROME_PATH) {
    // An explicit path is authoritative: report launch problems instead of
    // silently switching to a different browser/profile.
    return path.resolve(env.CHAT_INTAKE_CHROME_PATH);
  }
  if (process.platform === 'win32') {
    candidates.push(...WINDOWS_CHROME_CANDIDATES);
    const localAppData = env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(localAppData, 'ms-playwright'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function positiveInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env = process.env) {
  const runtimeRoot = path.resolve(env.CHAT_INTAKE_RUNTIME_DIR || DEFAULT_RUNTIME_ROOT);
  return {
    workspaceRoot: WORKSPACE_ROOT,
    moduleRoot: MODULE_ROOT,
    runtimeRoot,
    profileDir: path.join(runtimeRoot, 'chrome-profile'),
    lockPath: path.join(runtimeRoot, 'browser.lock'),
    statusPath: path.join(runtimeRoot, 'login-status.json'),
    browserLogDir: path.join(runtimeRoot, 'browser-logs'),
    dbPath: path.resolve(env.CHAT_INTAKE_DB_PATH || DEFAULT_DB_PATH),
    crmUrl: env.CHAT_INTAKE_CRM_URL || DEFAULT_CRM_URL,
    chromePath: findBrowserExecutable(env),
    loginSettleMs: positiveInt(env.CHAT_INTAKE_LOGIN_SETTLE_MS, 3000),
    scanTimeoutMs: positiveInt(env.CHAT_INTAKE_SCAN_TIMEOUT_MS, 180000),
    headless: env.CHAT_INTAKE_HEADLESS !== '0',
    // По умолчанию не вмешиваемся в загрузку медиа: на живом CRM перехват
    // совпадал с потерей части JS-бандлов. Флаг оставлен для диагностики.
    blockHeavyAssets: env.CHAT_INTAKE_BLOCK_MEDIA === '1',
  };
}

/**
 * Браузерный runtime монитора уведомлений. По умолчанию это отдельный
 * профиль реального портала `.runtime/chat-intake`, а не тестовый профиль
 * `scan`/`watch`. CHAT_NOTIFY_RUNTIME_DIR (или общий CHAT_INTAKE_RUNTIME_DIR)
 * позволяет выбрать другой изолированный каталог; лимит одного процесса
 * действует через browser.lock внутри выбранного каталога.
 */
export function loadNotifyBrowserConfig(env = process.env, options = {}) {
  const runtime = env.CHAT_NOTIFY_RUNTIME_DIR || env.CHAT_INTAKE_RUNTIME_DIR;
  const crmUrl = options.crmUrl || env.CHAT_NOTIFY_CRM_URL;
  const chromePath = env.CHAT_NOTIFY_CHROME_PATH || env.CHAT_INTAKE_CHROME_PATH;
  const merged = {
    ...env,
    CHAT_INTAKE_RUNTIME_DIR: runtime || DEFAULT_NOTIFY_RUNTIME_ROOT,
  };
  if (crmUrl) merged.CHAT_INTAKE_CRM_URL = crmUrl;
  if (chromePath) merged.CHAT_INTAKE_CHROME_PATH = chromePath;
  else delete merged.CHAT_INTAKE_CHROME_PATH;
  return loadConfig(merged);
}

export function ensureRuntimeDirectories(config) {
  fs.mkdirSync(config.runtimeRoot, { recursive: true });
  fs.mkdirSync(config.profileDir, { recursive: true });
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
}
