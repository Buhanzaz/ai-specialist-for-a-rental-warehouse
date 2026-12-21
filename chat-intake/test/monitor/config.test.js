import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { IntakeError } from '../../src/errors.js';
import {
  DEFAULT_NOTIFY_HUB_REL,
  loadNotifyConfig,
  NOTIFY_ENV,
  NOTIFY_HUB_ENV,
} from '../../src/monitor/config.js';
import { tempDir } from './helpers.js';

const HUB_TOKEN = 'hub-token-'.padEnd(64, 'h');
const ENV_TOKEN = 'env-token-'.padEnd(64, 'e');

function writeHub(workspace, raw, relative = DEFAULT_NOTIFY_HUB_REL) {
  const file = path.join(workspace, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw));
  return file;
}

function isConfigInvalid(error) {
  return error instanceof IntakeError && error.code === 'NOTIFY_CONFIG_INVALID';
}

test('hub config: по умолчанию читает bindHost, port и ingestToken из .runtime/notification-hub/config.json', (t) => {
  const workspace = tempDir(t);
  writeHub(workspace, {
    bindHost: '0.0.0.0',
    port: 8787,
    deviceToken: 'device-token-'.padEnd(64, 'd'),
    ingestToken: HUB_TOKEN,
    queueDb: '.runtime/queue/tasks.sqlite3',
  });
  const config = loadNotifyConfig({}, { workspaceRoot: workspace });
  assert.equal(config.ingestUrl, 'http://127.0.0.1:8787/internal/events');
  assert.equal(config.ingestToken, HUB_TOKEN);
  assert.equal(config.statePath, path.join(workspace, '.runtime', 'chat-notify', 'state.json'));

  writeHub(workspace, { bindHost: '100.64.10.20', port: 8899, ingestToken: HUB_TOKEN });
  assert.equal(
    loadNotifyConfig({}, { workspaceRoot: workspace }).ingestUrl,
    'http://100.64.10.20:8899/internal/events',
  );
});

test('hub config: NOTIFY_HUB_CONFIG и явный путь задают другой файл относительно корня', (t) => {
  const workspace = tempDir(t);
  writeHub(workspace, { bindHost: '127.0.0.1', port: 8900, ingestToken: HUB_TOKEN }, 'custom/hub.json');
  const fromEnv = loadNotifyConfig({ [NOTIFY_HUB_ENV]: 'custom/hub.json' }, { workspaceRoot: workspace });
  assert.equal(fromEnv.ingestUrl, 'http://127.0.0.1:8900/internal/events');
  assert.equal(fromEnv.ingestToken, HUB_TOKEN);

  writeHub(
    workspace,
    { bindHost: '100.64.0.5', port: 8901, ingestToken: HUB_TOKEN },
    'other/hub.json',
  );
  const fromOption = loadNotifyConfig(
    { [NOTIFY_HUB_ENV]: 'custom/hub.json' },
    { workspaceRoot: workspace, hubConfigPath: 'other/hub.json' },
  );
  assert.equal(fromOption.ingestUrl, 'http://100.64.0.5:8901/internal/events');
  assert.equal(fromOption.ingestToken, HUB_TOKEN);
});

test('hub config: env/options переопределяют URL и токен по отдельности и вместе', (t) => {
  const workspace = tempDir(t);
  writeHub(workspace, { bindHost: '0.0.0.0', port: 8787, ingestToken: HUB_TOKEN });
  const envUrl = 'http://127.0.0.1:9999/internal/events';

  const bothEnv = loadNotifyConfig(
    { [NOTIFY_ENV.ingestUrl]: envUrl, [NOTIFY_ENV.ingestToken]: ENV_TOKEN },
    { workspaceRoot: workspace },
  );
  assert.equal(bothEnv.ingestUrl, envUrl);
  assert.equal(bothEnv.ingestToken, ENV_TOKEN);

  const urlOnly = loadNotifyConfig({ [NOTIFY_ENV.ingestUrl]: envUrl }, { workspaceRoot: workspace });
  assert.equal(urlOnly.ingestUrl, envUrl);
  assert.equal(urlOnly.ingestToken, HUB_TOKEN);

  const tokenOnly = loadNotifyConfig(
    { [NOTIFY_ENV.ingestToken]: ENV_TOKEN },
    { workspaceRoot: workspace },
  );
  assert.equal(tokenOnly.ingestUrl, 'http://127.0.0.1:8787/internal/events');
  assert.equal(tokenOnly.ingestToken, ENV_TOKEN);

  const optionWins = loadNotifyConfig(
    { [NOTIFY_ENV.ingestUrl]: envUrl, [NOTIFY_ENV.ingestToken]: ENV_TOKEN },
    { workspaceRoot: workspace, ingestUrl: 'https://hub.example/internal/events', ingestToken: HUB_TOKEN },
  );
  assert.equal(optionWins.ingestUrl, 'https://hub.example/internal/events');
  assert.equal(optionWins.ingestToken, HUB_TOKEN);
});

test('hub config: при обоих env-override файл моста не читается; без них отсутствие файла — понятная безопасная ошибка', (t) => {
  const workspace = tempDir(t);
  const env = {
    [NOTIFY_ENV.ingestUrl]: 'http://127.0.0.1:9999/internal/events',
    [NOTIFY_ENV.ingestToken]: ENV_TOKEN,
  };
  // Файла нет и не должно быть создано побочным эффектом загрузки конфига.
  assert.equal(
    loadNotifyConfig(env, { workspaceRoot: workspace }).ingestToken,
    ENV_TOKEN,
  );
  assert.equal(fs.existsSync(path.join(workspace, DEFAULT_NOTIFY_HUB_REL)), false);

  for (const partial of [
    {},
    { [NOTIFY_ENV.ingestUrl]: env[NOTIFY_ENV.ingestUrl] },
    { [NOTIFY_ENV.ingestToken]: ENV_TOKEN },
  ]) {
    let caught;
    try {
      loadNotifyConfig(partial, { workspaceRoot: workspace });
    } catch (error) {
      caught = error;
    }
    assert.ok(isConfigInvalid(caught));
    assert.match(caught.message, /NOTIFY_HUB_CONFIG/);
    assert.equal(caught.message.includes(ENV_TOKEN), false);
  }

  // Битый файл моста не мешает явной паре ingest-параметров.
  writeHub(workspace, `{"ingestToken":"${HUB_TOKEN}"`, 'broken.json');
  assert.equal(
    loadNotifyConfig(
      { ...env, [NOTIFY_HUB_ENV]: 'broken.json' },
      { workspaceRoot: workspace },
    ).ingestUrl,
    env[NOTIFY_ENV.ingestUrl],
  );
});

test('hub config: повреждённый JSON и неверные bindHost/port/token отклоняются без утечки секрета', (t) => {
  const workspace = tempDir(t);
  const secret = 'do-not-print-this-secret-value';
  writeHub(workspace, `{"ingestToken":"${secret}"`);
  assert.throws(
    () => loadNotifyConfig({}, { workspaceRoot: workspace }),
    (error) =>
      isConfigInvalid(error) &&
      error.message.includes(NOTIFY_HUB_ENV) &&
      error.message.includes(secret) === false,
  );

  for (const raw of ['null', '[]', '"text"', '42']) {
    writeHub(workspace, raw);
    assert.throws(() => loadNotifyConfig({}, { workspaceRoot: workspace }), isConfigInvalid);
  }

  const valid = { bindHost: '127.0.0.1', port: 8787, ingestToken: HUB_TOKEN };
  for (const bindHost of [undefined, '', 'localhost', '::1', '127.0.0.1/32', 127]) {
    writeHub(workspace, { ...valid, bindHost });
    assert.throws(
      () => loadNotifyConfig({}, { workspaceRoot: workspace }),
      (error) => isConfigInvalid(error) && error.message.includes(HUB_TOKEN) === false,
      String(bindHost),
    );
  }
  for (const port of [undefined, 0, 65_536, -1, '8787', 8787.5, Number.NaN]) {
    writeHub(workspace, { ...valid, port });
    assert.throws(
      () => loadNotifyConfig({}, { workspaceRoot: workspace }),
      (error) => isConfigInvalid(error) && error.message.includes(HUB_TOKEN) === false,
      String(port),
    );
  }
  for (const ingestToken of [undefined, '', 'short', 'a'.repeat(31), `${'a'.repeat(20)} ${'b'.repeat(20)}`, 'т'.repeat(20), 123]) {
    writeHub(workspace, { ...valid, ingestToken });
    assert.throws(
      () => loadNotifyConfig({}, { workspaceRoot: workspace }),
      (error) =>
        isConfigInvalid(error) &&
        error.message.includes(HUB_TOKEN) === false &&
        (typeof ingestToken !== 'string' || ingestToken === '' || error.message.includes(ingestToken) === false),
      String(ingestToken),
    );
  }
});

test('hub config: из файла валидируются только недостающие значения, env-часть сохраняет строгую проверку', (t) => {
  const workspace = tempDir(t);
  writeHub(workspace, { bindHost: 'not-an-ip', port: 0, ingestToken: HUB_TOKEN });
  // URL переопределён, поэтому bindHost/port не нужны; токен берётся из файла.
  const withUrl = loadNotifyConfig(
    { [NOTIFY_ENV.ingestUrl]: 'http://127.0.0.1:9999/internal/events' },
    { workspaceRoot: workspace },
  );
  assert.equal(withUrl.ingestToken, HUB_TOKEN);
  assert.equal(withUrl.ingestUrl, 'http://127.0.0.1:9999/internal/events');

  // Токен переопределён, поэтому ingestToken из файла не нужен; URL строится из bindHost/port.
  writeHub(workspace, { bindHost: '0.0.0.0', port: 8787, ingestToken: 'bad' });
  const withToken = loadNotifyConfig(
    { [NOTIFY_ENV.ingestToken]: ENV_TOKEN },
    { workspaceRoot: workspace },
  );
  assert.equal(withToken.ingestUrl, 'http://127.0.0.1:8787/internal/events');

  // Невалидный env-override не подменяется значением из файла.
  for (const partial of [
    { [NOTIFY_ENV.ingestUrl]: 'ftp://127.0.0.1:9999/internal/events' },
    { [NOTIFY_ENV.ingestToken]: 'short-env-secret' },
  ]) {
    assert.throws(
      () => loadNotifyConfig(partial, { workspaceRoot: workspace }),
      (error) =>
        isConfigInvalid(error) &&
        error.message.includes(HUB_TOKEN) === false &&
        error.message.includes('short-env-secret') === false,
    );
  }
});
