import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ConfigError,
  DEFAULT_BIND_PORT,
  DEFAULT_CONFIG_PATH,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  MAX_POLL_INTERVAL_MS,
  MIN_PING_INTERVAL_MS,
  REPO_ROOT,
  connectionInfo,
  detectTailscaleIPv4,
  initConfig,
  isValidConfiguredToken,
  loadConfig,
  resolveConfigPath,
  validateConfig,
} from '../src/config.js';
import { runCli } from '../src/cli.js';
import {
  DEVICE_TOKEN,
  INGEST_TOKEN,
  makeConfig,
  makeTempDir,
} from './helpers.js';

function fakeInterfaces(address) {
  return {
    loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    tailscale: address
      ? [
          { address: 'fe80::1', family: 'IPv6', internal: false },
          { address: '192.168.1.50', family: 'IPv4', internal: false },
          { address, family: 'IPv4', internal: false },
        ]
      : [{ address: '192.168.1.50', family: 'IPv4', internal: false }],
  };
}

test('initConfig создаёт конфиг с независимыми случайными токенами и не перезаписывает его', (t) => {
  const dir = makeTempDir(t);
  const configPath = join(dir, 'nested', 'config.json');
  const created = initConfig({
    configPath,
    host: '127.0.0.1',
    port: '8791',
    pollIntervalMs: '120',
    queueDb: join(dir, 'queue.sqlite3'),
    dbPath: join(dir, 'events.sqlite3'),
  });

  assert.equal(created.configPath, configPath);
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(raw.bindHost, '127.0.0.1');
  assert.equal(raw.port, 8791);
  assert.equal(raw.pollIntervalMs, 120);
  assert.match(raw.deviceToken, /^[0-9a-f]{64}$/);
  assert.match(raw.ingestToken, /^[0-9a-f]{64}$/);
  assert.notEqual(raw.deviceToken, raw.ingestToken);
  assert.equal(raw.pingIntervalMs, undefined);
  assert.equal(isValidConfiguredToken(raw.deviceToken), true);
  assert.equal(isValidConfiguredToken(raw.ingestToken), true);
  assert.deepEqual(created.config, validateConfig(raw));
  if (process.platform !== 'win32') {
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
  }

  const before = readFileSync(configPath, 'utf8');
  assert.throws(
    () => initConfig({ configPath, host: '127.0.0.1' }),
    (error) => error instanceof ConfigError && /уже существует/.test(error.message),
  );
  assert.equal(readFileSync(configPath, 'utf8'), before);

  const regenerated = initConfig({
    configPath,
    host: '127.0.0.1',
    port: '8791',
    pollIntervalMs: '120',
    queueDb: join(dir, 'queue.sqlite3'),
    dbPath: join(dir, 'events.sqlite3'),
    force: true,
  });
  const after = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.notEqual(after.deviceToken, raw.deviceToken);
  assert.notEqual(after.ingestToken, raw.ingestToken);
  assert.notEqual(after.deviceToken, after.ingestToken);
  assert.deepEqual(regenerated.config, validateConfig(after));
  assert.equal(after.port, 8791);
  assert.equal(after.pollIntervalMs, 120);
});

test('bindHost по умолчанию берётся только из Tailscale 100.64.0.0/10', (t) => {
  const dir = makeTempDir(t);
  assert.equal(detectTailscaleIPv4(fakeInterfaces('100.64.0.1')), '100.64.0.1');
  assert.equal(detectTailscaleIPv4(fakeInterfaces('100.127.255.254')), '100.127.255.254');
  assert.equal(detectTailscaleIPv4(fakeInterfaces('100.128.0.1')), null);
  assert.equal(detectTailscaleIPv4(fakeInterfaces('100.63.255.255')), null);
  assert.equal(detectTailscaleIPv4(fakeInterfaces(null)), null);
  assert.equal(detectTailscaleIPv4(null), null);

  const created = initConfig({
    configPath: join(dir, 'config.json'),
    interfaces: fakeInterfaces('100.100.10.20'),
  });
  assert.equal(created.config.bindHost, '100.100.10.20');
  assert.equal(created.config.port, DEFAULT_BIND_PORT);
  assert.equal(created.config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
  assert.equal(created.config.pingIntervalMs, DEFAULT_PING_INTERVAL_MS);
  assert.equal(created.config.queueDb, resolve(REPO_ROOT, '.runtime/queue/tasks.sqlite3'));
  assert.equal(created.config.dbPath, resolve(REPO_ROOT, '.runtime/notification-hub/events.sqlite3'));

  const noTailscalePath = join(dir, 'no-tailscale.json');
  assert.throws(
    () =>
      initConfig({
        configPath: noTailscalePath,
        interfaces: fakeInterfaces(null),
      }),
    (error) => error instanceof ConfigError && /Tailscale/.test(error.message),
  );
  assert.equal(existsSync(noTailscalePath), false);
});

test('validateConfig отклоняет небезопасные и несогласованные значения без эха секретов', (t) => {
  const dir = makeTempDir(t);
  const base = makeConfig(dir);
  const valid = validateConfig(base);
  assert.equal(valid.port, 8787);
  assert.equal(valid.pingIntervalMs, DEFAULT_PING_INTERVAL_MS);
  assert.equal(validateConfig({ ...base, unknownExtra: 'ignored' }).unknownExtra, undefined);
  assert.equal(base.unknownExtra, undefined);

  const base64Token = Buffer.alloc(32, 0x33).toString('base64url');
  assert.equal(validateConfig({ ...base, deviceToken: base64Token }).deviceToken, base64Token);
  // Неоднозначные строки только из hex-алфавита: 43 и 44 символа — это валидный
  // base64url ≥32 байт, даже если hex-трактовка короче 32 байт или невозможна.
  assert.equal(validateConfig({ ...base, deviceToken: 'A'.repeat(43) }).deviceToken, 'A'.repeat(43));
  assert.equal(validateConfig({ ...base, deviceToken: 'a'.repeat(44) }).deviceToken, 'a'.repeat(44));
  assert.equal(validateConfig({ ...base, deviceToken: 'a'.repeat(43) }).deviceToken, 'a'.repeat(43));
  assert.equal(
    validateConfig({ ...base, deviceToken: DEVICE_TOKEN.toUpperCase() }).deviceToken,
    DEVICE_TOKEN.toUpperCase(),
  );
  assert.equal(
    validateConfig({ ...base, pingIntervalMs: MAX_POLL_INTERVAL_MS }).pingIntervalMs,
    MAX_POLL_INTERVAL_MS,
  );
  assert.equal(validateConfig({ ...base, pollIntervalMs: 1 }).pollIntervalMs, 1);

  const invalid = [
    { raw: null, pattern: /JSON-объектом/ },
    { raw: [], pattern: /JSON-объектом/ },
    { raw: 'text', pattern: /JSON-объектом/ },
    { raw: { ...base, bindHost: 'localhost' }, pattern: /bindHost/ },
    { raw: { ...base, bindHost: '100.64.0.1/24' }, pattern: /bindHost/ },
    { raw: { ...base, bindHost: '::1' }, pattern: /bindHost/ },
    { raw: { ...base, port: 0 }, pattern: /port/ },
    { raw: { ...base, port: 65536 }, pattern: /port/ },
    { raw: { ...base, port: 8787.5 }, pattern: /port/ },
    { raw: { ...base, port: '8787' }, pattern: /port/ },
    { raw: { ...base, deviceToken: 'short' }, pattern: /deviceToken/ },
    { raw: { ...base, deviceToken: 'g'.repeat(31) }, pattern: /deviceToken/ },
    { raw: { ...base, deviceToken: '!'.repeat(64) }, pattern: /deviceToken/ },
    { raw: { ...base, deviceToken: `${'a'.repeat(63)}!` }, pattern: /deviceToken/ },
    { raw: { ...base, deviceToken: 'a'.repeat(65) }, pattern: /deviceToken/ },
    { raw: { ...base, deviceToken: base64Token + '=' }, pattern: /deviceToken/ },
    { raw: { ...base, ingestToken: undefined }, pattern: /ingestToken/ },
    {
      raw: { ...base, ingestToken: DEVICE_TOKEN.toUpperCase() },
      pattern: /различаться/,
    },
    { raw: { ...base, queueDb: '' }, pattern: /queueDb/ },
    { raw: { ...base, dbPath: '   ' }, pattern: /dbPath/ },
    { raw: { ...base, dbPath: base.queueDb }, pattern: /разные файлы/ },
    { raw: { ...base, pollIntervalMs: 0 }, pattern: /pollIntervalMs/ },
    { raw: { ...base, pollIntervalMs: 1.5 }, pattern: /pollIntervalMs/ },
    { raw: { ...base, pollIntervalMs: MAX_POLL_INTERVAL_MS + 1 }, pattern: /pollIntervalMs/ },
    { raw: { ...base, pingIntervalMs: MIN_PING_INTERVAL_MS - 1 }, pattern: /pingIntervalMs/ },
    { raw: { ...base, pingIntervalMs: MAX_POLL_INTERVAL_MS + 1 }, pattern: /pingIntervalMs/ },
  ];

  for (const { raw, pattern, skip } of invalid) {
    if (skip) continue;
    assert.throws(
      () => validateConfig(raw),
      (error) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, pattern);
        for (const secret of [DEVICE_TOKEN, INGEST_TOKEN, base64Token, 'short']) {
          assert.equal(error.message.includes(secret), false, 'секрет попал в текст ошибки');
        }
        return true;
      },
    );
  }

  if (process.platform === 'win32') {
    assert.throws(
      () => validateConfig({ ...base, dbPath: base.queueDb.toUpperCase() }),
      /должны указывать на разные файлы/,
    );
  }

  assert.throws(() => initConfig({ host: '127.0.0.1', force: 'yes' }), ConfigError);
  assert.throws(
    () => initConfig({ configPath: join(dir, 'bad-host.json'), host: '127.0.0.1:8787' }),
    ConfigError,
  );
  assert.equal(existsSync(join(dir, 'bad-host.json')), false);
});

test('loadConfig читает конфиг по явному пути, NOTIFY_HUB_CONFIG или пути по умолчанию', (t) => {
  const dir = makeTempDir(t);
  const configPath = join(dir, 'custom.json');
  const raw = makeConfig(dir);
  initConfig({
    configPath,
    host: raw.bindHost,
    queueDb: raw.queueDb,
    dbPath: raw.dbPath,
    port: raw.port,
    pollIntervalMs: raw.pollIntervalMs,
  });
  const loaded = loadConfig({ configPath });
  assert.equal(loaded.bindHost, raw.bindHost);
  assert.equal(loaded.dbPath, raw.dbPath);
  assert.equal(loaded.queueDb, raw.queueDb);
  assert.deepEqual(loadConfig({ env: { NOTIFY_HUB_CONFIG: configPath } }), loaded);
  assert.deepEqual(loadConfig({ configPath, env: { NOTIFY_HUB_CONFIG: 'missing.json' } }), loaded);
  assert.equal(resolveConfigPath({ env: {} }), DEFAULT_CONFIG_PATH);
  assert.equal(resolveConfigPath({ env: { NOTIFY_HUB_CONFIG: '  ' } }), DEFAULT_CONFIG_PATH);
  assert.equal(resolveConfigPath({ env: { NOTIFY_HUB_CONFIG: '  ' }, configPath }), configPath);
  assert.throws(() => resolveConfigPath({ configPath: '   ' }), ConfigError);
  assert.throws(
    () => loadConfig({ configPath: join(dir, 'absent.json') }),
    (error) => error instanceof ConfigError && /не найден/.test(error.message),
  );

  const malformedPath = join(dir, 'malformed.json');
  initConfig({ configPath: malformedPath, host: '127.0.0.1' });
  writeFileSync(malformedPath, '{ not json', 'utf8');
  assert.throws(
    () => loadConfig({ configPath: malformedPath }),
    (error) => error instanceof ConfigError && /JSON/.test(error.message),
  );
});

test('connectionInfo не раскрывает ingest-параметры без явного запроса', () => {
  const config = validateConfig(makeConfig(makeTempDirForPure()));
  const plain = connectionInfo(config);
  assert.equal(plain.websocketUrl, 'ws://127.0.0.1:8787/ws');
  assert.equal(plain.deviceToken, DEVICE_TOKEN);
  assert.equal(Object.hasOwn(plain, 'ingestToken'), false);
  assert.equal(Object.hasOwn(plain, 'ingestUrl'), false);
  assert.equal(JSON.stringify(plain).includes(INGEST_TOKEN), false);

  const withIngest = connectionInfo(config, {
    includeIngestToken: true,
    interfaces: fakeInterfaces('100.88.1.2'),
  });
  assert.equal(withIngest.ingestUrl, 'http://127.0.0.1:8787/internal/events');
  assert.equal(withIngest.ingestToken, INGEST_TOKEN);

  const wildcard = connectionInfo(
    validateConfig({ ...config, bindHost: '0.0.0.0' }),
    { interfaces: fakeInterfaces('100.101.1.2') },
  );
  assert.equal(wildcard.websocketUrl, 'ws://100.101.1.2:8787/ws');
  assert.equal(wildcard.connectHost, '100.101.1.2');
  const fallback = connectionInfo(
    validateConfig({ ...config, bindHost: '0.0.0.0' }),
    { interfaces: fakeInterfaces(null) },
  );
  assert.equal(fallback.websocketUrl, 'ws://127.0.0.1:8787/ws');
});

// Для чистого теста connectionInfo достаточно абсолютного пути в системном temp.
let pureIndex = 0;
function makeTempDirForPure() {
  pureIndex += 1;
  return join(tmpdir(), `notification-hub-config-pure-${process.pid}-${pureIndex}`);
}

test('CLI init/connection: коды выхода, отсутствие секретов в init и ошибках, JSON подключения', async (t) => {
  const dir = makeTempDir(t);
  const configPath = join(dir, 'cli-config.json');
  const out = () => ({
    text: '',
    write(chunk) {
      this.text += chunk;
    },
  });

  let stdout = out();
  let stderr = out();
  let code = await runCli(['--help'], { stdout, stderr });
  assert.equal(code, 0);
  assert.match(stdout.text, /Использование/);
  assert.equal(stderr.text, '');

  stdout = out();
  stderr = out();
  code = await runCli(
    [
      'init',
      '--config',
      configPath,
      '--host',
      '127.0.0.1',
      '--port=8792',
      '--poll-interval-ms',
      '110',
      '--queue-db',
      join(dir, 'queue.sqlite3'),
      '--db',
      join(dir, 'events.sqlite3'),
    ],
    { stdout, stderr },
  );
  assert.equal(code, 0, stderr.text);
  assert.match(stdout.text, /Конфигурация создана/);
  assert.equal(stderr.text, '');
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(stdout.text.includes(raw.deviceToken), false);
  assert.equal(stdout.text.includes(raw.ingestToken), false);
  assert.equal(raw.port, 8792);
  assert.equal(raw.pollIntervalMs, 110);

  stdout = out();
  stderr = out();
  code = await runCli(['init', '--config', configPath, '--host', '127.0.0.1'], { stdout, stderr });
  assert.equal(code, 2);
  assert.equal(stdout.text, '');
  assert.match(stderr.text, /уже существует/);
  assert.equal(stderr.text.includes(raw.deviceToken), false);
  assert.equal(stderr.text.includes(raw.ingestToken), false);

  stdout = out();
  stderr = out();
  code = await runCli(['connection', '--config', configPath], { stdout, stderr });
  assert.equal(code, 0);
  assert.match(stdout.text, /ws:\/\/127\.0\.0\.1:8792\/ws/);
  assert.equal(stdout.text.includes(raw.deviceToken), true);
  assert.equal(stdout.text.includes(raw.ingestToken), false);

  stdout = out();
  stderr = out();
  code = await runCli(['connection', '--config', configPath, '--json'], { stdout, stderr });
  assert.equal(code, 0);
  const json = JSON.parse(stdout.text);
  assert.deepEqual(json, {
    ok: true,
    protocol: 1,
    bindHost: '127.0.0.1',
    connectHost: '127.0.0.1',
    port: 8792,
    websocketUrl: 'ws://127.0.0.1:8792/ws',
    deviceToken: raw.deviceToken,
  });

  stdout = out();
  stderr = out();
  code = await runCli(
    ['connection', '--config', configPath, '--json', '--with-ingest'],
    { stdout, stderr },
  );
  assert.equal(code, 0);
  const withIngest = JSON.parse(stdout.text);
  assert.equal(withIngest.ingestToken, raw.ingestToken);
  assert.equal(withIngest.ingestUrl, 'http://127.0.0.1:8792/internal/events');

  stdout = out();
  stderr = out();
  code = await runCli(['connection', '--config', join(dir, 'missing.json')], { stdout, stderr });
  assert.equal(code, 2);
  assert.equal(stdout.text, '');
  assert.match(stderr.text, /Ошибка:/);

  for (const args of [
    ['init', '--config', join(dir, 'bad.json'), '--host', 'not-an-ip'],
    ['init', '--config', join(dir, 'bad.json'), '--host', '-1'],
    ['init', '--config', join(dir, 'bad.json'), '--force=1'],
    ['init', '--config', join(dir, 'bad.json'), '--unknown', 'value'],
    ['connection', '--json', '--json', '--config', configPath],
    ['unknown-command'],
  ]) {
    stdout = out();
    stderr = out();
    code = await runCli(args, { stdout, stderr });
    assert.equal(code, 2, `${args.join(' ')} → ${code}`);
    assert.equal(stdout.text, '');
    assert.match(stderr.text, /Ошибка:/);
    assert.equal(stderr.text.includes(raw.deviceToken), false);
    assert.equal(stderr.text.includes(raw.ingestToken), false);
  }
  assert.equal(existsSync(join(dir, 'bad.json')), false);
});
