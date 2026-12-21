import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOT = resolve(PACKAGE_ROOT, '..');

function pick(value, fallback) {
  return value === undefined || value === null ? fallback : value;
}

function positiveInteger(value, fallback, name, max = Number.MAX_SAFE_INTEGER) {
  const raw = pick(value, fallback);
  const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new TypeError(`${name} must be a positive integer${max === Number.MAX_SAFE_INTEGER ? '' : ` from 1 to ${max}`}`);
  }
  return parsed;
}

function nonEmpty(value, fallback, name) {
  const raw = String(pick(value, fallback)).trim();
  if (!raw) throw new TypeError(`${name} must be a non-empty string`);
  return raw;
}

/**
 * Resolve settings from explicit plugin config, optional environment overrides,
 * and safe defaults. Relative database paths are rooted at workspaceRoot.
 */
export function normalizeConfig(raw = {}, options = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('task-dispatch config must be an object');
  }
  const env = options.env ?? {};
  const defaultRoot = options.baseDir ?? WORKSPACE_ROOT;
  const workspaceRoot = resolve(String(pick(raw.workspaceRoot, pick(env.TASK_DISPATCH_WORKSPACE_ROOT, defaultRoot))));
  const dbInput = String(
    pick(raw.dbPath, pick(env.TASK_DISPATCH_DB_PATH, '.runtime/queue-test/tasks.sqlite3')),
  );
  if (!dbInput.trim()) throw new TypeError('dbPath must be a non-empty string');
  const dbPath = isAbsolute(dbInput) ? resolve(dbInput) : resolve(workspaceRoot, dbInput);
  const provider = nonEmpty(pick(raw.provider, env.TASK_DISPATCH_PROVIDER), 'opencode-go', 'provider');
  if (provider !== 'opencode-go') {
    throw new TypeError(`provider must be opencode-go (the configured DeepSeek V4.1 Flash 1214 route)`);
  }
  const subagentProvider = nonEmpty(
    pick(raw.subagentProvider, env.TASK_DISPATCH_SUBAGENT_PROVIDER),
    'spawn',
    'subagentProvider',
  );
  if (subagentProvider !== 'spawn') {
    throw new TypeError('subagentProvider must be spawn (in-process DSH subagents)');
  }
  const agentPreset = nonEmpty(
    pick(raw.agentPreset, env.TASK_DISPATCH_AGENT_PRESET),
    'standard',
    'agentPreset',
  );
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentPreset)) {
    throw new TypeError('agentPreset must be a configured DSH agent preset name');
  }
  const permissionPreset = nonEmpty(
    pick(raw.permissionPreset, env.TASK_DISPATCH_PERMISSION_PRESET),
    'danger-full-access',
    'permissionPreset',
  );
  if (permissionPreset !== 'danger-full-access') {
    throw new TypeError('permissionPreset must be danger-full-access for unattended registry work');
  }
  const enabledValue = pick(
    raw.replyDeliveryEnabled,
    pick(env.TASK_DISPATCH_REPLY_ENABLED, '1'),
  );
  const replyEnabled = !['0', 'false', 'off', 'no'].includes(String(enabledValue).trim().toLowerCase());
  const profileInput = String(
    pick(
      raw.replyProfileDir,
      pick(env.TASK_DISPATCH_REPLY_PROFILE_DIR, '.runtime/chat-intake-test/chrome-profile'),
    ),
  ).trim();
  if (!profileInput) throw new TypeError('replyProfileDir must be a non-empty string');
  const crmUrl = nonEmpty(
    pick(
      raw.replyCrmUrl,
      pick(env.TASK_DISPATCH_REPLY_CRM_URL, 'https://b24-hf0yxh.bitrix24.ru/online/'),
    ),
    'https://b24-hf0yxh.bitrix24.ru/online/',
    'replyCrmUrl',
  );
  try {
    const parsed = new URL(crmUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('scheme');
  } catch {
    throw new TypeError('replyCrmUrl must be an http(s) URL');
  }
  return Object.freeze({
    workspaceRoot,
    dbPath,
    provider,
    model: nonEmpty(pick(raw.model, env.TASK_DISPATCH_MODEL), 'deepseek-v4.1-flash', 'model'),
    reasoningEffort: nonEmpty(
      pick(raw.reasoningEffort, env.TASK_DISPATCH_REASONING_EFFORT),
      'low',
      'reasoningEffort',
    ),
    subagentProvider,
    agentPreset,
    permissionPreset,
    pollIntervalMs: positiveInteger(
      pick(raw.pollIntervalMs, env.TASK_DISPATCH_POLL_INTERVAL_MS),
      1000,
      'pollIntervalMs',
      3_600_000,
    ),
    maxConcurrent: positiveInteger(
      pick(raw.maxConcurrent, env.TASK_DISPATCH_MAX_CONCURRENT),
      1,
      'maxConcurrent',
      8,
    ),
    replyDelivery: Object.freeze({
      enabled: replyEnabled,
      profileDir: isAbsolute(profileInput) ? resolve(profileInput) : resolve(workspaceRoot, profileInput),
      stateRoot: resolve(workspaceRoot, '.runtime/task-dispatch-replies'),
      chromePath: nonEmpty(
        pick(
          raw.replyChromePath,
          pick(
            env.TASK_DISPATCH_REPLY_CHROME_PATH,
            pick(env.CHAT_INTAKE_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe'),
          ),
        ),
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'replyChromePath',
      ),
      crmUrl,
      pollIntervalMs: positiveInteger(
        pick(raw.replyPollIntervalMs, env.TASK_DISPATCH_REPLY_POLL_INTERVAL_MS),
        2000,
        'replyPollIntervalMs',
        3_600_000,
      ),
      maxAttempts: positiveInteger(
        pick(raw.replyMaxAttempts, env.TASK_DISPATCH_REPLY_MAX_ATTEMPTS),
        3,
        'replyMaxAttempts',
        8,
      ),
      retryDelayMs: positiveInteger(
        pick(raw.replyRetryDelayMs, env.TASK_DISPATCH_REPLY_RETRY_DELAY_MS),
        15000,
        'replyRetryDelayMs',
        3_600_000,
      ),
    }),
  });
}

export const DEFAULT_CONFIG = Object.freeze({
  workspaceRoot: WORKSPACE_ROOT,
  dbPath: resolve(WORKSPACE_ROOT, '.runtime/queue-test/tasks.sqlite3'),
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  reasoningEffort: 'low',
  subagentProvider: 'spawn',
  agentPreset: 'standard',
  permissionPreset: 'danger-full-access',
  pollIntervalMs: 1000,
  maxConcurrent: 1,
  replyDelivery: Object.freeze({
    enabled: true,
    profileDir: resolve(WORKSPACE_ROOT, '.runtime/chat-intake-test/chrome-profile'),
    stateRoot: resolve(WORKSPACE_ROOT, '.runtime/task-dispatch-replies'),
    chromePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    crmUrl: 'https://b24-hf0yxh.bitrix24.ru/online/',
    pollIntervalMs: 2000,
    maxAttempts: 3,
    retryDelayMs: 15000,
  }),
});
