import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_EVENT_BODY_BYTES,
  isAllowedIngestRemote,
} from '../src/server.js';
import { normalizeChatEvent } from '../src/events.js';
import {
  DEVICE_TOKEN,
  INGEST_TOKEN,
  PUBLIC_URL,
  captureLogger,
  httpRequest,
  ingest,
  makeTempDir,
  postJson,
  startHub,
  syntheticEvent,
} from './helpers.js';

const WRONG_TOKEN = Buffer.alloc(32, 0x33).toString('hex');

function bearer(token) {
  return { Authorization: `Bearer ${token}` };
}

function rawEventPost(baseUrl, body, headers = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const merged = {
    Authorization: `Bearer ${INGEST_TOKEN}`,
    'Content-Type': 'application/json',
    'Content-Length': buffer.length,
    ...headers,
  };
  // undefined в http.request означает «не отправлять заголовок», а не пустое значение.
  for (const [name, value] of Object.entries(merged)) {
    if (value === undefined) delete merged[name];
  }
  return httpRequest(baseUrl, '/internal/events', {
    method: 'POST',
    headers: merged,
    body: buffer,
  });
}

function assertErrorResponse(response, status, code) {
  assert.equal(response.status, status, response.text);
  assert.match(String(response.headers['content-type']), /^application\/json; charset=utf-8$/i);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.json.ok, false);
  assert.equal(response.json.error.code, code);
  assert.equal(typeof response.json.error.message, 'string');
  assert.ok(response.json.error.message.length > 0);
}

function assertOnlySafeQueueWarning(logs) {
  for (const entry of logs.entries) {
    assert.equal(entry.level, 'warn');
    assert.match(entry.message, /^Очередь задач недоступна \(QUEUE_MISSING\)/);
  }
}

test('HTTP: healthz, маршрутизация, методы, 401/403/415 без раскрытия секретов и логов', async (t) => {
  const logs = captureLogger();
  const { baseUrl } = await startHub(t, { options: { logger: logs.logger } });

  const health = await httpRequest(baseUrl, '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });
  assert.equal(health.headers['cache-control'], 'no-store');
  assert.equal(health.headers['x-content-type-options'], 'nosniff');
  assert.equal((await httpRequest(baseUrl, '/healthz', { headers: bearer(INGEST_TOKEN) })).status, 200);

  const method = await httpRequest(baseUrl, '/healthz', { method: 'POST' });
  assertErrorResponse(method, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(method.headers.allow, 'GET');

  const missing = await httpRequest(baseUrl, '/api/v1/not-a-route');
  assertErrorResponse(missing, 404, 'NOT_FOUND');
  assertErrorResponse(await httpRequest(baseUrl, '/api/v1/status/extra'), 404, 'NOT_FOUND');
  assert.equal((await httpRequest(baseUrl, '/healthz?extra=1')).status, 200);

  for (const path of ['/api/v1/status', '/api/v1/events']) {
    for (const headers of [
      {},
      { Authorization: '' },
      { Authorization: 'Bearer' },
      { Authorization: 'Bearer ' },
      { Authorization: `Basic ${DEVICE_TOKEN}` },
      { Authorization: `Token ${DEVICE_TOKEN}` },
      bearer(WRONG_TOKEN),
      bearer(INGEST_TOKEN),
      bearer(DEVICE_TOKEN.slice(0, -1)),
      { authorization: `bearer ${DEVICE_TOKEN} extra` },
    ]) {
      const denied = await httpRequest(baseUrl, path, { headers });
      assertErrorResponse(denied, 401, 'UNAUTHORIZED');
      assert.equal(denied.headers['www-authenticate'], 'Bearer');
      assert.equal(denied.text.includes(DEVICE_TOKEN), false);
      assert.equal(denied.text.includes(INGEST_TOKEN), false);
      if (headers.Authorization) {
        assert.equal(denied.text.includes(headers.Authorization), false);
      }
    }
    for (const verb of ['POST', 'PUT', 'DELETE']) {
      const badMethod = await httpRequest(baseUrl, path, { method: verb });
      assertErrorResponse(badMethod, 405, 'METHOD_NOT_ALLOWED');
      assert.equal(badMethod.headers.allow, 'GET');
    }
  }

  const status = await httpRequest(baseUrl, '/api/v1/status', {
    headers: { authorization: `bEaReR   ${DEVICE_TOKEN}` },
  });
  assert.equal(status.status, 200, status.text);
  assert.deepEqual(Object.keys(status.json), ['ok', 'protocol', 'latestEventId', 'serverTime']);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.protocol, 1);
  assert.equal(status.json.latestEventId, 0);
  assert.equal(new Date(status.json.serverTime).toISOString(), status.json.serverTime);
  assert.equal(status.text.includes(DEVICE_TOKEN), false);
  assert.equal(status.text.includes(INGEST_TOKEN), false);
  assert.equal(status.text.includes('sqlite'), false);

  const events = await httpRequest(baseUrl, '/api/v1/events', { headers: bearer(DEVICE_TOKEN) });
  assert.equal(events.status, 200);
  assert.deepEqual(events.json, { ok: true, events: [], latestEventId: 0 });

  // Ingest: методы, авторизация (deviceToken не подходит) и Content-Type.
  for (const verb of ['GET', 'PUT', 'DELETE']) {
    const badMethod = await httpRequest(baseUrl, '/internal/events', { method: verb });
    assertErrorResponse(badMethod, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(badMethod.headers.allow, 'POST');
  }
  const secretive = syntheticEvent({ text: 'СЕКРЕТНЫЙ-ТЕКСТ-НЕ-ДОЛЖЕН-ПОПАСТЬ-В-ОШИБКУ' });
  const serialized = JSON.stringify(secretive);
  for (const headers of [
    { Authorization: undefined },
    { Authorization: `Bearer ${WRONG_TOKEN}` },
    bearer(DEVICE_TOKEN),
    bearer(`${INGEST_TOKEN}x`),
  ]) {
    const denied = await rawEventPost(baseUrl, serialized, {
      ...headers,
      'Content-Type': 'application/json',
    });
    // rawEventPost по умолчанию добавляет верный токен; переданный headers его заменяет.
    assertErrorResponse(denied, 401, 'UNAUTHORIZED');
    assert.equal(denied.headers['www-authenticate'], 'Bearer');
    assert.equal(denied.text.includes(INGEST_TOKEN), false);
    assert.equal(denied.text.includes(secretive.text), false);
  }
  for (const contentType of [
    undefined,
    '',
    'text/plain',
    'text/plain; charset=utf-8',
    'application/jsonx',
    'application/problem+json',
    'application/x-www-form-urlencoded',
    'multipart/form-data; boundary=x',
  ]) {
    const headers = { Authorization: `Bearer ${INGEST_TOKEN}` };
    if (contentType !== undefined) headers['Content-Type'] = contentType;
    const response = await rawEventPost(baseUrl, serialized, headers);
    // Если заголовок undefined, helper всё равно подставит application/json;
    // отсутствие Content-Type проверяем отдельным запросом ниже.
    if (contentType === undefined) {
      assert.equal(response.status, 201, response.text);
    } else {
      assertErrorResponse(response, 415, 'UNSUPPORTED_MEDIA_TYPE');
      assert.equal(response.text.includes(secretive.text), false);
    }
  }
  const missingContentType = await httpRequest(baseUrl, '/internal/events', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${INGEST_TOKEN}`,
      'Content-Length': Buffer.byteLength(serialized),
    },
    body: serialized,
  });
  assertErrorResponse(missingContentType, 415, 'UNSUPPORTED_MEDIA_TYPE');

  // Неверная авторизация имеет приоритет над разбором тела и Content-Type.
  const unauthGarbage = await rawEventPost(baseUrl, '{garbage', {
    Authorization: bearer(WRONG_TOKEN).Authorization,
    'Content-Type': 'text/plain',
  });
  assertErrorResponse(unauthGarbage, 401, 'UNAUTHORIZED');

  // Обычный GET /ws без upgrade возвращает 426; неверный метод — 405.
  const plainWs = await httpRequest(baseUrl, '/ws');
  assertErrorResponse(plainWs, 426, 'UPGRADE_REQUIRED');
  assert.equal(plainWs.headers.upgrade, 'websocket');
  const wsPost = await httpRequest(baseUrl, '/ws', { method: 'POST' });
  assertErrorResponse(wsPost, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(wsPost.headers.allow, 'GET');

  const count = await httpRequest(baseUrl, '/api/v1/events', { headers: bearer(DEVICE_TOKEN) });
  assert.equal(count.json.events.length, 1);
  assert.equal(count.json.latestEventId, 1);
  const logsText = logs.text();
  for (const forbidden of [
    DEVICE_TOKEN,
    INGEST_TOKEN,
    WRONG_TOKEN,
    secretive.text,
    secretive.sender,
    secretive.dedupeKey,
    PUBLIC_URL,
    'Bearer',
    'garbage',
  ]) {
    assert.equal(logsText.includes(forbidden), false, 'в логах обнаружены чувствительные данные');
  }
  assertOnlySafeQueueWarning(logs);
});

test('isAllowedIngestRemote разрешает только loopback и tailnet IPv4', () => {
  for (const allowed of [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '::FFFF:127.0.0.1',
    '100.64.0.1',
    '100.100.100.100',
    '100.127.255.254',
    '::ffff:100.64.50.60',
    ' 100.64.1.1 ',
  ]) {
    assert.equal(isAllowedIngestRemote(allowed), true, `должен разрешать ${allowed}`);
  }
  for (const denied of [
    undefined,
    null,
    '',
    127,
    '0.0.0.0',
    '127.0.0.2',
    '127.255.255.255',
    '::2',
    '::ffff:127.0.0.2',
    '192.168.1.10',
    '10.0.0.1',
    '172.16.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '100.64.0.1:443',
    '[::1]',
    'localhost',
    '::ffff:192.168.1.10',
    '2001:db8::1',
    '100.64.00.01',
    '100.64.1.1, 127.0.0.1',
    'unknown',
  ]) {
    assert.equal(isAllowedIngestRemote(denied), false, `должен запрещать ${String(denied)}`);
  }
});

test('HTTP ingest: нормализация personal/group, Event-формат, extras и идемпотентный повтор', async (t) => {
  const logs = captureLogger();
  const { hub, baseUrl } = await startHub(t, { options: { logger: logs.logger } });
  const before = Date.now();
  const personal = {
    kind: 'personal_message',
    dedupeKey: '  synthetic:http:personal:1  ',
    dialogId: '  dialog-личный-1  ',
    messageId: '  message-1  ',
    sender: '  Отправитель Личных  ',
    text: '  Первая строка\n\nТретья строка с пробелами внутри  ',
    chatUrl: `  ${PUBLIC_URL}/personal  `,
    createdAt: '2026-12-21T13:00:00+03:00',
    extraTag: 'синтетическая-метка',
    extraObject: { nested: [1, 'два', null], flag: true },
  };
  const created = await ingest(baseUrl, personal);
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.json, { ok: true, id: 1, duplicate: false });

  const listed = await httpRequest(baseUrl, '/api/v1/events?after=0', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.ok, true);
  assert.equal(listed.json.latestEventId, 1);
  assert.equal(listed.json.events.length, 1);
  const personalEvent = listed.json.events[0];
  assert.deepEqual(Object.keys(personalEvent), [
    'id',
    'kind',
    'createdAt',
    'receivedAt',
    'title',
    'body',
    'sender',
    'chatTitle',
    'chatUrl',
    'data',
  ]);
  assert.equal(personalEvent.id, 1);
  assert.equal(personalEvent.kind, 'personal_message');
  assert.equal(personalEvent.createdAt, '2026-12-21T10:00:00.000Z');
  assert.equal(personalEvent.receivedAt, new Date(personalEvent.receivedAt).toISOString());
  assert.ok(Date.parse(personalEvent.receivedAt) >= before - 1000);
  assert.ok(Date.parse(personalEvent.receivedAt) <= Date.now() + 1000);
  assert.equal(personalEvent.title, 'Отправитель Личных');
  assert.equal(personalEvent.body, 'Первая строка\n\nТретья строка с пробелами внутри');
  assert.equal(personalEvent.sender, 'Отправитель Личных');
  assert.equal(personalEvent.chatTitle, 'Отправитель Личных');
  assert.equal(personalEvent.chatUrl, `${PUBLIC_URL}/personal`);
  assert.deepEqual(personalEvent.data, {
    dialogId: 'dialog-личный-1',
    messageId: 'message-1',
    extraTag: 'синтетическая-метка',
    extraObject: { nested: [1, 'два', null], flag: true },
  });
  assert.equal('dedupeKey' in personalEvent, false);
  assert.equal('text' in personalEvent, false);

  // Повтор с тем же ключом (после trim), но с другими полями: 200, id тот же,
  // ранее сохранённый Event не изменяется.
  const repeated = await ingest(baseUrl, {
    ...personal,
    dedupeKey: 'synthetic:http:personal:1',
    sender: 'Другой Отправитель',
    text: 'Другой синтетический текст',
    extraTag: 'другая-метка',
    createdAt: '2026-12-22T00:00:00.000Z',
  });
  assert.equal(repeated.status, 200, repeated.text);
  assert.deepEqual(repeated.json, { ok: true, id: 1, duplicate: true });
  const afterDuplicate = await httpRequest(baseUrl, '/api/v1/events?after=0&limit=200', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.equal(afterDuplicate.json.events.length, 1);
  assert.deepEqual(afterDuplicate.json.events[0], personalEvent);
  assert.equal(afterDuplicate.json.latestEventId, 1);

  const group = {
    ...syntheticEvent(),
    kind: 'group_message',
    dedupeKey: 'synthetic:http:group:1',
    sender: '  Автор Сообщения  ',
    chatTitle: '  Синтетическая Рабочая Группа  ',
    text: '  Сообщение в группе для аренды  ',
    chatUrl: `${PUBLIC_URL}/group`,
    createdAt: '2026-12-21T11:11:11.000Z',
  };
  const groupResponse = await ingest(baseUrl, group);
  assert.equal(groupResponse.status, 201, groupResponse.text);
  assert.deepEqual(groupResponse.json, { ok: true, id: 2, duplicate: false });
  const afterGroup = await httpRequest(baseUrl, '/api/v1/events?after=1', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.equal(afterGroup.json.latestEventId, 2);
  assert.equal(afterGroup.json.events.length, 1);
  assert.deepEqual(afterGroup.json.events[0], {
    id: 2,
    kind: 'group_message',
    createdAt: '2026-12-21T11:11:11.000Z',
    receivedAt: afterGroup.json.events[0].receivedAt,
    title: 'Синтетическая Рабочая Группа',
    body: 'Сообщение в группе для аренды',
    sender: 'Автор Сообщения',
    chatTitle: 'Синтетическая Рабочая Группа',
    chatUrl: `${PUBLIC_URL}/group`,
    data: { dialogId: group.dialogId, messageId: group.messageId },
  });
  assert.equal(afterGroup.json.events[0].receivedAt, new Date(afterGroup.json.events[0].receivedAt).toISOString());

  // Личный чат: пустой или отсутствующий chatTitle заменяется на sender; http разрешён.
  const fallbackTimeBefore = Date.now();
  const fallback = await ingest(baseUrl, {
    ...syntheticEvent(),
    dedupeKey: 'synthetic:http:fallback:1',
    sender: 'Отправитель Без Времени',
    chatTitle: '   ',
    chatUrl: 'http://example.invalid/plain-http-chat',
    createdAt: 'не-дата-игнорируется',
  });
  assert.equal(fallback.status, 201, fallback.text);
  const noCreatedAt = await ingest(baseUrl, {
    ...syntheticEvent(),
    dedupeKey: 'synthetic:http:fallback:2',
    chatTitle: 'Явное Название Личного Чата',
  });
  // syntheticEvent содержит createdAt; удаляем его для проверки отсутствующего поля.
  assert.equal(noCreatedAt.status, 201, noCreatedAt.text);
  const missingTimePayload = syntheticEvent({ dedupeKey: 'synthetic:http:fallback:3' });
  delete missingTimePayload.createdAt;
  const missingTime = await ingest(baseUrl, missingTimePayload);
  assert.equal(missingTime.status, 201, missingTime.text);
  const fallbackBeforeCheck = Date.now();
  const tail = await httpRequest(baseUrl, '/api/v1/events?after=2&limit=200', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.deepEqual(tail.json.events.map((event) => event.id), [3, 4, 5]);
  const [invalidTimeEvent, explicitTitleEvent, missingTimeEvent] = tail.json.events;
  assert.equal(invalidTimeEvent.chatTitle, 'Отправитель Без Времени');
  assert.equal(invalidTimeEvent.title, 'Отправитель Без Времени');
  assert.equal(invalidTimeEvent.chatUrl, 'http://example.invalid/plain-http-chat');
  assert.equal(invalidTimeEvent.createdAt, invalidTimeEvent.receivedAt);
  assert.ok(Date.parse(invalidTimeEvent.createdAt) >= fallbackTimeBefore - 1000);
  assert.ok(Date.parse(invalidTimeEvent.createdAt) <= fallbackBeforeCheck + 1000);
  assert.equal(explicitTitleEvent.chatTitle, 'Явное Название Личного Чата');
  assert.equal(explicitTitleEvent.title, explicitTitleEvent.sender);
  assert.equal(explicitTitleEvent.createdAt, '2026-12-21T10:00:00.000Z');
  assert.equal(missingTimeEvent.createdAt, missingTimeEvent.receivedAt);
  assert.ok(Date.parse(missingTimeEvent.createdAt) <= Date.now() + 1000);
  assert.equal(hub.latestEventId, 5);
  assertOnlySafeQueueWarning(logs);
});

test('HTTP ingest: отклонение невалидных событий (422/400/413) без записи и без эха значений', async (t) => {
  const logs = captureLogger();
  const { hub, baseUrl } = await startHub(t, { options: { logger: logs.logger } });
  const sentinel = 'СЕНТИНЕЛ-ПРИВАТНЫХ-ДАННЫХ';
  let rejectedCount = 0;

  async function expect422(mutate, label, { raw = false } = {}) {
    const source = syntheticEvent();
    source.text = `Текст ${sentinel}`;
    source.sender = `Отправитель ${sentinel}`;
    const payload = mutate(source);
    let response;
    if (raw) {
      response = await rawEventPost(baseUrl, payload);
    } else {
      response = await ingest(baseUrl, payload);
    }
    assertErrorResponse(response, 422, 'VALIDATION_ERROR');
    assert.equal(response.text.includes(sentinel), false, `${label}: значение попало в ошибку`);
    assert.ok(response.text.length < 1000, `${label}: слишком длинное сообщение об ошибке`);
    rejectedCount += 1;
  }

  for (const badKind of [undefined, null, '', '   ', 42, {}, [], 'rental_task', 'other', 'PERSONAL_MESSAGE', ['personal_message']]) {
    await expect422((event) => ({ ...event, kind: badKind }), `kind=${JSON.stringify(badKind)}`);
  }
  for (const field of ['dedupeKey', 'dialogId', 'messageId', 'sender', 'text', 'chatUrl']) {
    for (const badValue of [undefined, null, '', '   ', 42, true, [], {}]) {
      await expect422((event) => ({ ...event, [field]: badValue }), `${field}=${JSON.stringify(badValue)}`);
    }
    await expect422((event) => {
      const copy = { ...event };
      delete copy[field];
      return copy;
    }, `${field} отсутствует`);
  }
  for (const badUrl of [
    'ftp://example.invalid/file',
    'javascript:alert(1)',
    'data:text/plain,hello',
    'file:///C:/synthetic.txt',
    '//example.invalid/no-scheme',
    'example.invalid/no-scheme',
    'https://',
    'http://',
    'ht tp://example.invalid',
  ]) {
    await expect422((event) => ({ ...event, chatUrl: badUrl }), `chatUrl=${badUrl}`);
  }
  for (const badTitle of [undefined, null, '', '   ', 42, [], {}]) {
    await expect422(
      (event) => ({ ...event, kind: 'group_message', chatTitle: badTitle }),
      `group chatTitle=${JSON.stringify(badTitle)}`,
    );
  }
  for (const badPersonalTitle of [42, [], {}]) {
    await expect422(
      (event) => ({ ...event, chatTitle: badPersonalTitle }),
      `personal chatTitle=${JSON.stringify(badPersonalTitle)}`,
    );
  }

  const tooLong = [
    ['dedupeKey', 'd'.repeat(257)],
    ['dialogId', 'd'.repeat(257)],
    ['messageId', 'm'.repeat(257)],
    ['sender', 's'.repeat(257)],
    ['text', 'т'.repeat(12001)],
    ['chatUrl', `https://example.invalid/${'u'.repeat(2049)}`],
  ];
  for (const [field, value] of tooLong) {
    await expect422((event) => ({ ...event, [field]: value }), `${field} длиннее лимита`);
  }
  await expect422(
    (event) => ({ ...event, kind: 'group_message', chatTitle: 'г'.repeat(513) }),
    'group chatTitle длиннее 512',
  );

  // Сырые JSON-значения не-объекты и синтаксически корректный JSON неверной формы.
  for (const raw of ['null', '[]', '["personal_message"]', '"text"', '42', 'true', '{}']) {
    await expect422(() => raw, `JSON ${raw}`, { raw: true });
  }
  for (const raw of ['{', '{"kind":', '{"kind":"personal_message",}', '{"a":1} {"b":2}', '', '   ']) {
    const response = await rawEventPost(baseUrl, raw);
    assertErrorResponse(response, 400, 'INVALID_JSON');
    assert.equal(response.text.includes(sentinel), false);
    rejectedCount += 1;
  }
  const invalidUtf8 = Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d]);
  const badUtf8 = await rawEventPost(baseUrl, invalidUtf8);
  assertErrorResponse(badUtf8, 400, 'INVALID_JSON');
  rejectedCount += 1;

  // Ни одно отклонённое тело не сохранилось.
  assert.equal(hub.latestEventId, 0);
  const empty = await httpRequest(baseUrl, '/api/v1/events?after=0&limit=200', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.deepEqual(empty.json, { ok: true, events: [], latestEventId: 0 });
  assert.ok(rejectedCount > 100);

  // Content-Type с параметрами и в другом регистре принимается.
  const withCharset = await rawEventPost(baseUrl, JSON.stringify(syntheticEvent()), {
    'Content-Type': 'Application/JSON; Charset=UTF-8',
  });
  assert.equal(withCharset.status, 201, withCharset.text);

  // Точное превышение лимита 64 КиБ: и с Content-Length, и chunked.
  for (const withLength of [true, false]) {
    const oversized = 'x'.repeat(MAX_EVENT_BODY_BYTES + 1);
    const response = await rawEventPost(baseUrl, `{"padding":"${oversized}"}`, {
      ...(withLength ? {} : { 'Content-Length': undefined }),
    });
    assertErrorResponse(response, 413, 'PAYLOAD_TOO_LARGE');
    assert.equal(response.headers.connection, 'close');
    assert.equal(response.text.includes(sentinel), false);
  }
  assert.equal(hub.latestEventId, 1);
  assertOnlySafeQueueWarning(logs);
});

test('HTTP ingest: граничные длины, многобайтовый UTF-8, ровно 64 КиБ и HTTP-срезы', async (t) => {
  const { hub, baseUrl } = await startHub(t);
  const maxUrl = `https://example.invalid/${'u'.repeat(2048 - 'https://example.invalid/'.length)}`;
  assert.equal(maxUrl.length, 2048);
  const maxGroup = {
    kind: 'group_message',
    dedupeKey: 'к'.repeat(256),
    dialogId: 'д'.repeat(256),
    messageId: 'с'.repeat(256),
    sender: 'о'.repeat(256),
    chatTitle: 'г'.repeat(512),
    text: 'т'.repeat(12000),
    chatUrl: maxUrl,
    createdAt: '2026-12-21T10:00:00Z',
    additional: 'дополнительное-поле',
  };
  const first = await ingest(baseUrl, maxGroup);
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.id, 1);
  const listed = await httpRequest(baseUrl, '/api/v1/events', { headers: bearer(DEVICE_TOKEN) });
  const event = listed.json.events[0];
  assert.equal([...event.title].length, 512);
  assert.equal([...event.body].length, 12000);
  assert.equal(event.chatUrl.length, 2048);
  assert.equal(event.sender.length, 256);
  assert.equal(event.data.dialogId.length, 256);
  assert.equal(event.data.messageId.length, 256);
  assert.equal(event.data.additional, 'дополнительное-поле');
  assert.equal(listed.json.latestEventId, 1);

  // Лимиты считаются в символах Unicode, а не в UTF-16 code units / байтах.
  const emoji = '🙂'.repeat(12000);
  const unicodeOk = await ingest(
    baseUrl,
    syntheticEvent({ dedupeKey: '😀'.repeat(256), sender: '😎'.repeat(256), text: emoji }),
  );
  assert.equal(unicodeOk.status, 201, unicodeOk.text);
  assert.equal(unicodeOk.json.id, 2);
  const unicodeTooLong = await ingest(
    baseUrl,
    syntheticEvent({ dedupeKey: 'synthetic:emoji:too-long', text: '🙂'.repeat(12001) }),
  );
  assert.equal(unicodeTooLong.status, 422, unicodeTooLong.text);
  assert.equal(unicodeTooLong.json.error.code, 'VALIDATION_ERROR');
  assert.equal(hub.latestEventId, 2);

  // Ровно 65536 байт тела с корректным Content-Length принимается.
  const exactPayload = syntheticEvent({ dedupeKey: 'synthetic:body-limit:exact', pad: '' });
  const overhead = Buffer.byteLength(JSON.stringify(exactPayload));
  exactPayload.pad = 'p'.repeat(MAX_EVENT_BODY_BYTES - overhead);
  const exactBody = JSON.stringify(exactPayload);
  assert.equal(Buffer.byteLength(exactBody), MAX_EVENT_BODY_BYTES);
  const exact = await rawEventPost(baseUrl, exactBody);
  assert.equal(exact.status, 201, exact.text);
  assert.equal(exact.json.id, 3);

  // HTTP-срез: значения по умолчанию, порядок, границы limit и строгий after.
  for (let index = 2; index <= 8; index += 1) {
    const id = (await ingest(baseUrl, syntheticEvent({ dedupeKey: `synthetic:slice:${index}` }))).json.id;
    assert.equal(id, index + 2);
  }
  assert.equal(hub.latestEventId, 10);
  const all = await httpRequest(baseUrl, '/api/v1/events', { headers: bearer(DEVICE_TOKEN) });
  assert.deepEqual(all.json.events.map((item) => item.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(all.json.latestEventId, 10);
  const afterFive = await httpRequest(baseUrl, '/api/v1/events?after=5', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.deepEqual(afterFive.json.events.map((item) => item.id), [6, 7, 8, 9, 10]);
  const limited = await httpRequest(baseUrl, '/api/v1/events?after=3&limit=2', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.deepEqual(limited.json.events.map((item) => item.id), [4, 5]);
  assert.equal(limited.json.latestEventId, 10);
  const maxLimit = await httpRequest(baseUrl, '/api/v1/events?after=0&limit=200', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.equal(maxLimit.json.events.length, 10);
  assert.equal(maxLimit.json.latestEventId, 10);
  const atLatest = await httpRequest(baseUrl, '/api/v1/events?after=10', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.deepEqual(atLatest.json, { ok: true, events: [], latestEventId: 10 });
  const farFuture = await httpRequest(baseUrl, '/api/v1/events?after=999999999', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.deepEqual(farFuture.json, { ok: true, events: [], latestEventId: 10 });

  // Лимит по умолчанию — 100; верхняя граница — 200. Наполняем журнал
  // синтетическими событиями через тот же ingest-путь, без HTTP-цикла.
  for (let index = 11; index <= 105; index += 1) {
    const record = normalizeChatEvent(
      syntheticEvent({ dedupeKey: `synthetic:http:limit-seed:${index}` }),
    );
    const stored = hub.ingestRecord(record);
    assert.equal(stored.event.id, index);
  }
  assert.equal(hub.latestEventId, 105);
  const defaultLimit = await httpRequest(baseUrl, '/api/v1/events?after=0', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.equal(defaultLimit.json.events.length, 100);
  assert.equal(defaultLimit.json.events[0].id, 1);
  assert.equal(defaultLimit.json.events.at(-1).id, 100);
  assert.equal(defaultLimit.json.latestEventId, 105);
  const explicitHundred = await httpRequest(baseUrl, '/api/v1/events?after=5&limit=100', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.equal(explicitHundred.json.events.length, 100);
  assert.equal(explicitHundred.json.events[0].id, 6);
  assert.equal(explicitHundred.json.events.at(-1).id, 105);
  const upperLimit = await httpRequest(baseUrl, '/api/v1/events?after=0&limit=200', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.equal(upperLimit.json.events.length, 105);
  assert.equal(upperLimit.json.events[104].id, 105);

  for (const badQuery of [
    'after=-1',
    'after=1.5',
    'after=abc',
    'after=',
    'after=1&after=2',
    'after=+1',
    'after=9007199254740992',
    'after=999999999999999999999999',
    'limit=0',
    'limit=-1',
    'limit=201',
    'limit=1.5',
    'limit=abc',
    'limit=',
    'limit=1&limit=2',
    'after=0&limit=200&limit=200',
  ]) {
    const response = await httpRequest(baseUrl, `/api/v1/events?${badQuery}`, {
      headers: bearer(DEVICE_TOKEN),
    });
    assertErrorResponse(response, 400, 'INVALID_QUERY');
  }
  // Неизвестные query-параметры не меняют срез; query не обходит авторизацию.
  const unknownQuery = await httpRequest(baseUrl, '/api/v1/events?after=8&ignored=1', {
    headers: bearer(DEVICE_TOKEN),
  });
  assert.equal(unknownQuery.json.events.length, 97);
  assert.equal(unknownQuery.json.events[0].id, 9);
  assert.equal(unknownQuery.json.events.at(-1).id, 105);
  assert.equal(unknownQuery.json.latestEventId, 105);
  const unauthQuery = await httpRequest(baseUrl, '/api/v1/events?after=0&limit=1');
  assertErrorResponse(unauthQuery, 401, 'UNAUTHORIZED');
});
