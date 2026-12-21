import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { IntakeError } from '../../src/errors.js';
import { loadNotifyConfig, NOTIFY_DEFAULTS, NOTIFY_ENV } from '../../src/monitor/config.js';
import {
  ATTACHMENT_BODY,
  buildChatUrl,
  buildDedupeKey,
  buildNotificationEvent,
  isDeliverableIncomingMessage,
  NOTIFY_LIMITS,
  truncateChars,
  UNKNOWN_GROUP_AUTHOR,
} from '../../src/monitor/format.js';
import { IngestClient } from '../../src/monitor/ingest-client.js';
import {
  createEmptyMonitorState,
  MAX_DELIVERED_IDS,
  MONITOR_STATE_VERSION,
  MonitorStateStore,
  normalizeMonitorState,
} from '../../src/monitor/state-store.js';
import {
  notifyConfig,
  respondJson,
  startIngestServer,
  tempDir,
} from './helpers.js';

const TOKEN = 'Bearer-secret-token-'.padEnd(40, 'Z');

function codeOf(expected) {
  return (error) => error instanceof IntakeError && error.code === expected;
}

test('config: значения по умолчанию и валидное окружение', () => {
  const cwd = tempDir(test);
  const config = loadNotifyConfig(
    {
      [NOTIFY_ENV.ingestUrl]: 'http://127.0.0.1:8765/internal/events',
      [NOTIFY_ENV.ingestToken]: ` ${TOKEN} `,
      [NOTIFY_ENV.crmUrl]: 'https://example.bitrix24.ru/',
      [NOTIFY_ENV.chatUrlMode]: 'DEEP',
      [NOTIFY_ENV.selfDialogId]: '67302',
    },
    { workspaceRoot: cwd },
  );
  assert.equal(config.ingestUrl, 'http://127.0.0.1:8765/internal/events');
  assert.equal(config.ingestToken, TOKEN);
  assert.equal(config.crmUrl, 'https://example.bitrix24.ru/');
  assert.equal(config.statePath, path.join(cwd, '.runtime', 'chat-notify', 'state.json'));
  assert.equal(config.chatUrlMode, 'deep');
  assert.equal(config.selfDialogId, '67302');
  for (const [key, value] of Object.entries(NOTIFY_DEFAULTS)) {
    if (key !== 'chatUrlMode') assert.equal(config[key], value, key);
  }
  assert.equal(
    loadNotifyConfig(
      { [NOTIFY_ENV.ingestUrl]: 'https://hub.example/internal/events', [NOTIFY_ENV.ingestToken]: TOKEN },
      { workspaceRoot: cwd, crmUrl: 'https://from-option.bitrix24.ru' },
    ).crmUrl,
    'https://from-option.bitrix24.ru',
  );
  assert.equal(
    loadNotifyConfig(
      { [NOTIFY_ENV.ingestUrl]: 'https://hub.example/internal/events', [NOTIFY_ENV.ingestToken]: TOKEN },
      { workspaceRoot: cwd, chatUrlMode: 'base' },
    ).chatUrlMode,
    'base',
  );
});

test('config: все параметры читаются из окружения и проверяются диапазоны', () => {
  const env = {
    [NOTIFY_ENV.ingestUrl]: 'http://localhost:3000/internal/events',
    [NOTIFY_ENV.ingestToken]: TOKEN,
    [NOTIFY_ENV.statePath]: '/tmp/custom-monitor-state.json',
    [NOTIFY_ENV.chatUrlMode]: 'base',
    [NOTIFY_ENV.pollIntervalMs]: '100',
    [NOTIFY_ENV.retryDelayMs]: '3600000',
    [NOTIFY_ENV.auditIntervalMs]: '1000',
    [NOTIFY_ENV.auditBatchSize]: '0',
    [NOTIFY_ENV.httpTimeoutMs]: '120000',
  };
  const config = loadNotifyConfig(env, { workspaceRoot: 'C:/ignored' });
  assert.equal(config.pollIntervalMs, 100);
  assert.equal(config.retryDelayMs, 3_600_000);
  assert.equal(config.auditIntervalMs, 1_000);
  assert.equal(config.auditBatchSize, 0);
  assert.equal(config.httpTimeoutMs, 120_000);
  assert.equal(config.statePath, path.resolve('/tmp/custom-monitor-state.json'));
  for (const [name, bad] of [
    [NOTIFY_ENV.pollIntervalMs, '99'],
    [NOTIFY_ENV.retryDelayMs, '3600001'],
    [NOTIFY_ENV.auditIntervalMs, '999'],
    [NOTIFY_ENV.auditBatchSize, '51'],
    [NOTIFY_ENV.httpTimeoutMs, 'abc'],
  ]) {
    assert.throws(
      () => loadNotifyConfig({ ...env, [name]: bad }, { workspaceRoot: 'C:/ignored' }),
      codeOf('NOTIFY_CONFIG_INVALID'),
      name,
    );
  }
});

test('config: URL ingest, токен и режим ссылки отклоняются безопасно для секрета', () => {
  const base = { [NOTIFY_ENV.ingestUrl]: 'http://127.0.0.1:1/internal/events', [NOTIFY_ENV.ingestToken]: TOKEN };
  for (const bad of [
    undefined,
    'ftp://host/internal/events',
    'http://user:pass@host/internal/events',
    'http://host/other',
    'http://host/internal/events?x=1',
    'http://host/internal/events#frag',
    'not a url',
  ]) {
    assert.throws(
      () => loadNotifyConfig({ ...base, [NOTIFY_ENV.ingestUrl]: bad }),
      codeOf('NOTIFY_CONFIG_INVALID'),
      String(bad),
    );
  }
  for (const badToken of [
    '',
    'short',
    'a'.repeat(31),
    'a'.repeat(20) + ' ' + 'b'.repeat(20),
    'a'.repeat(31) + '\n',
    'a'.repeat(31) + '\u0007',
    'т'.repeat(17),
  ]) {
    let caught;
    try {
      loadNotifyConfig({ ...base, [NOTIFY_ENV.ingestToken]: badToken });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.code, 'NOTIFY_CONFIG_INVALID');
    assert.equal(caught.message.includes(badToken.trim() || '___'), false);
    assert.equal(caught.message.includes(TOKEN), false);
  }
  assert.doesNotThrow(() => loadNotifyConfig({ ...base, [NOTIFY_ENV.ingestToken]: 't'.repeat(32) }));
  assert.throws(
    () => loadNotifyConfig({ ...base, [NOTIFY_ENV.chatUrlMode]: 'internal' }),
    codeOf('NOTIFY_CONFIG_INVALID'),
  );
  assert.throws(
    () => loadNotifyConfig({ ...base, [NOTIFY_ENV.crmUrl]: 'javascript:alert(1)' }),
    codeOf('NOTIFY_CONFIG_INVALID'),
  );
});

test('format: dedupeKey стабилен, различает чат/сообщение и ограничен 256 символами', () => {
  const key = buildDedupeKey('101', '9001');
  assert.equal(key, 'bitrix24:message:101:9001');
  assert.equal(buildDedupeKey('101', '9001'), key);
  assert.notEqual(buildDedupeKey('101', '9002'), key);
  assert.notEqual(buildDedupeKey('102', '9001'), key);
  const longId = 'я'.repeat(400);
  const longKey = buildDedupeKey('chat1', longId);
  assert.match(longKey, /^bitrix24:message:sha256:[0-9a-f]{64}$/);
  assert.ok([...longKey].length <= NOTIFY_LIMITS.dedupeKey);
  assert.equal(buildDedupeKey('chat1', longId), longKey);
  assert.notEqual(buildDedupeKey('chat1', longId + 'x'), longKey);
  assert.equal(truncateChars('абвгд', 3), 'аб…');
  assert.equal(truncateChars('абв', 3), 'абв');
  assert.equal([...truncateChars('😀'.repeat(20), 5)].length, 5);
});

test('format: глубокая ссылка ведёт в /online/?IM_DIALOG= для личного и chatN', () => {
  assert.equal(
    buildChatUrl('https://portal.bitrix24.ru/crm/deal/?x=1#hash', '67302'),
    'https://portal.bitrix24.ru/online/?IM_DIALOG=67302',
  );
  assert.equal(
    buildChatUrl('https://portal.bitrix24.ru/crm/', 'chat101596', 'deep'),
    'https://portal.bitrix24.ru/online/?IM_DIALOG=chat101596',
  );
  assert.equal(
    buildChatUrl('https://portal.bitrix24.ru/online/?foo=1#x', 'chat1a b', 'deep'),
    'https://portal.bitrix24.ru/online/?IM_DIALOG=chat1a+b',
  );
  assert.equal(buildChatUrl('https://portal.bitrix24.ru/crm/?a=1#x', 'chat42', 'base'), 'https://portal.bitrix24.ru/crm/?a=1');
  assert.throws(
    () => buildChatUrl('https://portal.bitrix24.ru/', '1'.repeat(NOTIFY_LIMITS.chatUrl)),
    codeOf('NOTIFY_CONFIG_INVALID'),
  );
});

test('format: доставляемость, фильтры и payload события', () => {
  const incoming = {
    id: '901',
    direction: 'incoming',
    text: '  Привет\nмиру  ',
    kind: 'text',
    attachment: false,
    author: 'Иван',
    bot: false,
  };
  assert.equal(isDeliverableIncomingMessage(incoming), true);
  assert.equal(isDeliverableIncomingMessage({ ...incoming, direction: 'outgoing' }), false);
  assert.equal(isDeliverableIncomingMessage({ ...incoming, direction: 'system' }), false);
  assert.equal(isDeliverableIncomingMessage({ ...incoming, bot: true }), false);
  assert.equal(isDeliverableIncomingMessage({ ...incoming, kind: 'deleted' }), false);
  assert.equal(isDeliverableIncomingMessage({ ...incoming, id: '' }), false);
  assert.equal(isDeliverableIncomingMessage({ ...incoming, text: '   ' }), false);
  assert.equal(isDeliverableIncomingMessage({ ...incoming, text: '', kind: 'attachment', attachment: true }), true);

  const common = {
    crmUrl: 'https://portal.bitrix24.ru/',
    dialogId: 'chat55',
    isGroup: true,
    chatTitle: ' Группа  аренды ',
    message: { ...incoming, id: '905', quote: { author: 'Секрет', text: 'Цитата не должна попасть' } },
  };
  const group = buildNotificationEvent({ ...common, sender: ' Иван ' });
  assert.deepEqual(group, {
    kind: 'group_message',
    dedupeKey: 'bitrix24:message:chat55:905',
    dialogId: 'chat55',
    messageId: '905',
    sender: 'Иван',
    chatTitle: 'Группа аренды',
    text: 'Привет\nмиру',
    chatUrl: 'https://portal.bitrix24.ru/online/?IM_DIALOG=chat55',
  });
  assert.deepEqual(Object.keys(group).sort(), [
    'chatTitle', 'chatUrl', 'dedupeKey', 'dialogId', 'kind', 'messageId', 'sender', 'text',
  ]);
  assert.equal(JSON.stringify(group).includes('Цитата'), false);
  assert.equal('quote' in group, false);

  const personal = buildNotificationEvent({
    ...common,
    dialogId: '101',
    isGroup: false,
    chatTitle: 'Менеджер',
    sender: 'Менеджер',
    message: { ...incoming, id: '906', text: '', kind: 'attachment', attachment: true },
  });
  assert.equal(personal.kind, 'personal_message');
  assert.equal(personal.chatUrl, 'https://portal.bitrix24.ru/online/?IM_DIALOG=101');
  assert.equal(personal.text, ATTACHMENT_BODY);
  assert.equal(personal.sender, 'Менеджер');

  const noAuthor = buildNotificationEvent({ ...common, sender: '   ' });
  assert.equal(noAuthor.sender, UNKNOWN_GROUP_AUTHOR);
  assert.equal(buildNotificationEvent({ ...common, message: { ...incoming, text: ' ' } }), null);
  assert.throws(
    () => buildNotificationEvent({ ...common, chatTitle: '  ' }),
    codeOf('CHAT_META_MISSING'),
  );
  assert.throws(
    () => buildNotificationEvent({ ...common, isGroup: false, sender: '' }),
    codeOf('CHAT_META_MISSING'),
  );
  const huge = buildNotificationEvent({ ...common, message: { ...incoming, text: 'я'.repeat(12050) } });
  assert.equal([...huge.text].length, NOTIFY_LIMITS.text);
  assert.equal(huge.text.endsWith('…'), true);
  const longIds = buildNotificationEvent({
    ...common,
    dialogId: '1'.repeat(300),
    message: { ...incoming, id: '2'.repeat(300) },
  });
  assert.equal([...longIds.dialogId].length, NOTIFY_LIMITS.dialogId);
  assert.equal([...longIds.messageId].length, NOTIFY_LIMITS.messageId);
  assert.equal([...longIds.dedupeKey].length <= NOTIFY_LIMITS.dedupeKey, true);
  assert.throws(
    () =>
      buildNotificationEvent({
        ...common,
        crmUrl: `https://portal.bitrix24.ru/${'x'.repeat(2050)}`,
        chatUrlMode: 'base',
      }),
    codeOf('NOTIFY_CONFIG_INVALID'),
  );
});

test('state: пустое состояние, нормализация, лимит id и сохранение isBot/selectedHandled', () => {
  assert.deepEqual(createEmptyMonitorState(), {
    version: MONITOR_STATE_VERSION,
    updatedAt: null,
    dialogs: {},
    pending: [],
  });
  const longIds = Array.from({ length: MAX_DELIVERED_IDS + 25 }, (_, i) => `m${i}`);
  const raw = {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    dialogs: {
      chat7: {
        initialized: true,
        isGroup: true,
        isBot: true,
        cursorMessageId: '525',
        cursorNumeric: '525',
        deliveredIds: [...longIds, 'm1', 42],
        recentDigest: 'abc',
        baselineAt: 'a',
        lastSeenAt: 'b',
        lastAuditAt: 'c',
        selectedHandled: true,
        extra: 'must be dropped',
      },
    },
    pending: [
      {
        event: {
          kind: 'group_message', dedupeKey: 'k', dialogId: 'chat7', messageId: '526',
          sender: 's', chatTitle: 't', text: 'x', chatUrl: 'u',
        },
        attempts: 2,
        lastErrorCode: 'E',
        enqueuedAt: 'e',
        lastAttemptAt: 'l',
      },
      { event: { kind: 'personal_message', dedupeKey: 'k2', dialogId: '1', messageId: '2', sender: 's', chatTitle: 't', text: '', chatUrl: 'u' } },
    ],
  };
  const normalized = normalizeMonitorState(raw);
  assert.equal(normalized.dialogs.chat7.deliveredIds.length, MAX_DELIVERED_IDS);
  assert.equal(normalized.dialogs.chat7.deliveredIds.at(-1), 'm224');
  assert.equal(normalized.dialogs.chat7.deliveredIds.includes('m0'), false);
  assert.equal(new Set(normalized.dialogs.chat7.deliveredIds).size, MAX_DELIVERED_IDS);
  assert.equal(normalized.dialogs.chat7.isBot, true);
  assert.equal(normalized.dialogs.chat7.selectedHandled, true);
  assert.equal('extra' in normalized.dialogs.chat7, false);
  assert.equal(normalized.pending[0].attempts, 2);
  assert.equal(normalized.pending[1].attempts, 0);
  assert.equal(normalizeMonitorState({ version: 1, dialogs: {}, pending: [] }).dialogs.chat7, undefined);
  assert.equal(
    normalizeMonitorState({ version: 1, dialogs: { chat7: { cursorMessageId: '777' } }, pending: [] }).dialogs.chat7.cursorNumeric,
    '777',
  );
  for (const bad of [
    null,
    [],
    { version: 2, dialogs: {}, pending: [] },
    { version: 1, dialogs: [], pending: [] },
    { version: 1, dialogs: {}, pending: {} },
    { version: 1, dialogs: { x: { cursorNumeric: 'abc', cursorMessageId: 'abc' } }, pending: [] },
    { version: 1, dialogs: {}, pending: [{}] },
    { version: 1, dialogs: {}, pending: [{ event: {} }] },
  ]) {
    assert.throws(() => normalizeMonitorState(bad), codeOf('STATE_CORRUPT'));
  }
});

test('state-store: отсутствие файла, атомарный roundtrip и отказ перезаписать повреждение', (t) => {
  const dir = tempDir(t);
  const store = new MonitorStateStore(path.join(dir, 'nested', 'state.json'));
  const state = store.load();
  assert.deepEqual(state, createEmptyMonitorState());
  state.dialogs['101'] = {
    initialized: true, isGroup: false, isBot: false, cursorMessageId: '50', cursorNumeric: '50',
    deliveredIds: ['49', '50'], recentDigest: 'digest', baselineAt: 't0', lastSeenAt: 't0',
    lastAuditAt: 't0', selectedHandled: false,
  };
  store.save();
  const text = fs.readFileSync(store.filePath, 'utf8');
  assert.equal(text.includes('"101"'), true);
  assert.equal(text.includes('name'), false);
  assert.equal(fs.existsSync(`${store.filePath}.${process.pid}.tmp`), false);
  const again = new MonitorStateStore(store.filePath);
  assert.equal(again.load().dialogs['101'].cursorMessageId, '50');

  fs.writeFileSync(store.filePath, '{broken', 'utf8');
  const broken = new MonitorStateStore(store.filePath);
  assert.throws(() => broken.load(), codeOf('STATE_CORRUPT'));
  assert.equal(fs.readFileSync(store.filePath, 'utf8'), '{broken');
  assert.throws(() => broken.save(), codeOf('STATE_NOT_LOADED'));

  const failingStore = new MonitorStateStore(path.join(dir, 'fail', 'state.json'), {
    fsImpl: {
      ...fs,
      mkdirSync: fs.mkdirSync.bind(fs),
      writeFileSync: () => {
        const error = new Error('disk full');
        error.code = 'ENOSPC';
        throw error;
      },
      renameSync: fs.renameSync.bind(fs),
      unlinkSync: fs.unlinkSync.bind(fs),
    },
  });
  failingStore.state = createEmptyMonitorState();
  assert.throws(() => failingStore.save(), codeOf('STATE_WRITE_FAILED'));
  const unreadable = new MonitorStateStore(path.join(dir, 'state.json'), {
    fsImpl: { readFileSync: () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; } },
  });
  assert.throws(() => unreadable.load(), codeOf('STATE_UNREADABLE'));
});

test('ingest client: POST /internal/events с Bearer, 201/200 — подтверждение, тело не возвращается', async (t) => {
  const server = await startIngestServer(t);
  const client = new IngestClient({ url: server.url, token: TOKEN, timeoutMs: 1_000 });
  const event = { dedupeKey: 'bitrix24:message:1:2', text: 'секретный текст' };
  const accepted = await client.send(event);
  assert.deepEqual(accepted, { ok: true, status: 201, duplicate: false, retryable: false, code: 'ACCEPTED' });
  server.setHandler(respondJson(200, { ok: true, deduplicated: true, secret: 'server-body' }));
  const duplicate = await client.send(event);
  assert.deepEqual(duplicate, { ok: true, status: 200, duplicate: true, retryable: false, code: 'DUPLICATE' });
  assert.equal(JSON.stringify(duplicate).includes('server-body'), false);
  const req = server.requests[0];
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/internal/events');
  assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(req.headers['content-type'], 'application/json');
  assert.deepEqual(req.body, event);
  assert.equal(server.requests.length, 2);
});

test('ingest client: 401/403/422/429/500/timeout/network и смена токена', async (t) => {
  const server = await startIngestServer(t);
  const client = new IngestClient({ url: server.url, token: TOKEN, timeoutMs: 120 });
  const cases = [
    [401, { ok: false, status: 401, duplicate: false, retryable: false, code: 'INGEST_UNAUTHORIZED' }],
    [403, { ok: false, status: 403, duplicate: false, retryable: false, code: 'INGEST_UNAUTHORIZED' }],
    [422, { ok: false, status: 422, duplicate: false, retryable: false, code: 'INGEST_REJECTED' }],
    [429, { ok: false, status: 429, duplicate: false, retryable: true, code: 'INGEST_HTTP_RETRYABLE' }],
    [503, { ok: false, status: 503, duplicate: false, retryable: true, code: 'INGEST_HTTP_RETRYABLE' }],
  ];
  for (const [status, expected] of cases) {
    server.setHandler(respondJson(status, { error: 'should-not-leak' }));
    const result = await client.send({ dedupeKey: 'k' });
    assert.deepEqual(result, expected);
    assert.equal(JSON.stringify(result).includes('should-not-leak'), false);
  }
  server.setHandler((req, res) => {
    setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end('{}');
      }
    }, 250);
  });
  const timedOut = await client.send({ dedupeKey: 'k' });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.retryable, true);
  assert.equal(['INGEST_TIMEOUT', 'INGEST_UNAVAILABLE'].includes(timedOut.code), true);
  assert.equal(timedOut.status, 0);
  const closedPortClient = new IngestClient({ url: 'http://127.0.0.1:1/internal/events', token: TOKEN, timeoutMs: 500 });
  const unavailable = await closedPortClient.send({ dedupeKey: 'k' });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.retryable, true);
  assert.equal(unavailable.status, 0);
  assert.match(unavailable.code, /^INGEST_/);
  const wrongClient = new IngestClient({ url: server.url, token: 'wrong-token-'.repeat(5), timeoutMs: 500 });
  server.setHandler((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return respondJson(401)(req, res);
    return respondJson(201)(req, res);
  });
  const denied = await wrongClient.send({ dedupeKey: 'k' });
  assert.equal(denied.code, 'INGEST_UNAUTHORIZED');
  assert.equal(denied.ok, false);
});
