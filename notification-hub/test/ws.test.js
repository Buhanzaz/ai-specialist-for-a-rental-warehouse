import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { WebSocket } from 'ws';
import { NotificationHub } from '../src/server.js';
import {
  DEVICE_TOKEN,
  INGEST_TOKEN,
  captureLogger,
  delay,
  getEvents,
  httpRequest,
  ingest,
  makeConfig,
  makeTempDir,
  openWs,
  rejectedUpgrade,
  startHub,
  syntheticEvent,
} from './helpers.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRONG_TOKEN = '33'.repeat(32);
const EVENT_KEYS = ['id', 'kind', 'createdAt', 'receivedAt', 'title', 'body', 'sender', 'chatTitle', 'chatUrl', 'data'];

function inclusiveIds(from, to) {
  if (to < from) return [];
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}

async function connectClient(t, wsUrl, options = {}) {
  const client = await openWs(wsUrl, options);
  t.after(() => client.terminate());
  return client;
}

function subscribeFrame(after, overrides = {}) {
  return { type: 'subscribe', protocol: 1, deviceId: randomUUID(), after, ...overrides };
}

/**
 * Читает реальный поток кадров от welcome до момента, когда доставлены все
 * события после after включительно до finalId. Проверяет порядок, отсутствие
 * повторов, границы страниц, неизменность latestId снимка и синхронность synced.
 */
async function collectDelivery(client, { after, finalId, timeout = 12_000 } = {}) {
  const started = Date.now();
  const deadline = started + timeout;
  const frames = [];
  const events = [];
  const liveIds = [];
  let snapshot = null;
  let serverId = null;
  let phase = 'welcome';
  let nextId = after + 1;

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`collectDelivery timeout: after=${after} finalId=${finalId} frames=${frames.length}`);
    const frame = await client.nextMessage(remaining);
    frames.push(frame);

    if (phase === 'welcome') {
      assert.deepEqual(Object.keys(frame), ['type', 'protocol', 'serverId', 'latestId'], JSON.stringify(frame));
      assert.equal(frame.type, 'welcome');
      assert.equal(frame.protocol, 1);
      assert.match(frame.serverId, UUID_PATTERN);
      assert.ok(Number.isSafeInteger(frame.latestId) && frame.latestId >= 0);
      snapshot = frame.latestId;
      serverId = frame.serverId;
      assert.ok(snapshot >= after, `сервер не должен принимать after=${after} при latestId=${snapshot}`);
      assert.ok(snapshot <= finalId, 'снимок не может опережать фактически сохранённые события');
      phase = 'snapshot';
      continue;
    }

    if (phase === 'snapshot') {
      if (frame.type === 'events') {
        assert.deepEqual(Object.keys(frame), ['type', 'events', 'latestId']);
        assert.equal(frame.latestId, snapshot);
        assert.ok(Array.isArray(frame.events));
        assert.ok(frame.events.length >= 1 && frame.events.length <= 100, `размер страницы ${frame.events.length}`);
        for (const event of frame.events) {
          assert.deepEqual(Object.keys(event), EVENT_KEYS);
          assert.equal(event.id, nextId, 'backfill обязан идти строго по возрастанию без пропусков и дублей');
          events.push(event);
          nextId += 1;
        }
        assert.ok(nextId - 1 <= snapshot);
      } else if (frame.type === 'synced') {
        assert.deepEqual(Object.keys(frame), ['type', 'latestId']);
        assert.equal(frame.latestId, snapshot);
        assert.equal(nextId - 1, snapshot, 'перед synced должны быть доставлены ровно все события снимка');
        phase = 'live';
      } else {
        assert.fail(`неожиданный кадр до synced: ${JSON.stringify(frame).slice(0, 300)}`);
      }
    } else if (frame.type === 'event') {
      assert.deepEqual(Object.keys(frame), ['type', 'event']);
      assert.deepEqual(Object.keys(frame.event), EVENT_KEYS);
      assert.ok(frame.event.id > snapshot, 'событие из снимка не должно повторяться live-кадром');
      assert.equal(frame.event.id, nextId, 'live-события обязаны идти строго по возрастанию без пропусков и дублей');
      liveIds.push(frame.event.id);
      events.push(frame.event);
      nextId += 1;
    } else {
      assert.fail(`неожиданный кадр после synced: ${JSON.stringify(frame).slice(0, 300)}`);
    }

    if (phase === 'live' && nextId - 1 === finalId) break;
  }

  assert.deepEqual(events.map((event) => event.id), inclusiveIds(after + 1, finalId));
  assert.equal(events.length, finalId - after);
  return { frames, events, liveIds, snapshot, serverId };
}

async function readLive(client, expectedIds, timeout = 5000) {
  const received = [];
  for (const id of expectedIds) {
    const frame = await client.nextMessage(timeout);
    assert.deepEqual(Object.keys(frame), ['type', 'event'], JSON.stringify(frame).slice(0, 300));
    assert.equal(frame.type, 'event');
    assert.deepEqual(Object.keys(frame.event), EVENT_KEYS);
    assert.equal(frame.event.id, id);
    received.push(frame.event);
  }
  return received;
}

async function expectRejectedSubscribe(client, payload, code) {
  client.sendJson(payload);
  const frame = await client.nextMessage(3000);
  assert.deepEqual(Object.keys(frame).sort(), ['code', 'message', 'type']);
  assert.equal(frame.type, 'error');
  assert.equal(frame.code, code);
  assert.equal(typeof frame.message, 'string');
  assert.ok(frame.message.length > 0);
  const closed = await client.waitClosed(3000);
  assert.equal(closed.code, 1008);
  assert.equal(closed.reason, code);
  await delay(25);
  assert.equal(client.messages.length, 1, `после error не должно быть других кадров: ${JSON.stringify(client.messages)}`);
  return frame;
}

test('WS: авторизация upgrade до переключения протокола, только /ws, без утечки токенов', { timeout: 15_000 }, async (t) => {
  const logs = captureLogger();
  const { baseUrl, wsUrl } = await startHub(t, { options: { logger: logs.logger } });

  const deniedTokens = [
    null,
    WRONG_TOKEN,
    INGEST_TOKEN,
    DEVICE_TOKEN.slice(0, -1),
    `${DEVICE_TOKEN}00`,
    `Basic ${DEVICE_TOKEN}`,
  ];
  for (const token of deniedTokens) {
    const rejected = await rejectedUpgrade(wsUrl, token);
    assert.equal(rejected.status, 401);
    assert.match(String(rejected.headers['content-type']), /^application\/json; charset=utf-8$/i);
    assert.equal(rejected.headers['cache-control'], 'no-store');
    assert.equal(rejected.headers['x-content-type-options'], 'nosniff');
    assert.equal(rejected.headers['www-authenticate'], 'Bearer');
    assert.equal(rejected.headers.connection.toLowerCase(), 'close');
    assert.equal(rejected.json?.ok, false);
    assert.equal(rejected.json?.error?.code, 'UNAUTHORIZED');
    assert.equal(rejected.text.includes(DEVICE_TOKEN), false);
    assert.equal(rejected.text.includes(INGEST_TOKEN), false);
    assert.equal(rejected.text.includes('synthetic'), false);
  }
  // Токен в query не является альтернативой заголовку Authorization.
  const queryDenied = await rejectedUpgrade(`${wsUrl}?token=${DEVICE_TOKEN}`, null);
  assert.equal(queryDenied.status, 401);
  assert.equal(queryDenied.json.error.code, 'UNAUTHORIZED');
  assert.equal(queryDenied.text.includes(DEVICE_TOKEN), false);

  for (const path of ['/ws/extra', '/wsx', '/healthz', '/api/v1/status', '/unknown', '/']) {
    const rejected = await rejectedUpgrade(new URL(path, baseUrl).href.replace(/^http/, 'ws'), DEVICE_TOKEN);
    assert.equal(rejected.status, 404, `${path}: ${rejected.text}`);
    assert.equal(rejected.json.ok, false);
    assert.equal(rejected.json.error.code, 'NOT_FOUND');
    assert.equal(rejected.text.includes(DEVICE_TOKEN), false);
  }

  // Успешный upgrade с корректным токеном (и безобидным query) и пустым журналом.
  const client = await connectClient(t, `${wsUrl}?diagnostic=1`);
  client.sendJson(subscribeFrame(0));
  const delivery = await collectDelivery(client, { after: 0, finalId: 0 });
  assert.deepEqual(delivery.frames, [
    { type: 'welcome', protocol: 1, serverId: delivery.serverId, latestId: 0 },
    { type: 'synced', latestId: 0 },
  ]);
  assert.deepEqual(delivery.events, []);
  await client.noMoreMessages(60);

  const logText = logs.text();
  for (const secret of [DEVICE_TOKEN, INGEST_TOKEN, WRONG_TOKEN]) {
    assert.equal(logText.includes(secret), false);
  }
  assert.equal(logText.includes('Bearer'), false);
});

test('WS: BAD_SUBSCRIBE/CURSOR_AHEAD, закрытие 1008, таймаут первого сообщения и ping до subscribe', { timeout: 20_000 }, async (t) => {
  const logs = captureLogger();
  const { baseUrl, wsUrl } = await startHub(t, {
    options: { logger: logs.logger, subscribeTimeoutMs: 350 },
  });
  const uuid = randomUUID();

  // Ни одного кадра от клиента: сервер сам закрывает соединение через таймаут.
  const idle = await connectClient(t, wsUrl);
  const idleClosed = await idle.waitClosed(3000);
  assert.equal(idleClosed.code, 1008);
  assert.equal(idleClosed.reason, 'SUBSCRIBE_TIMEOUT');
  assert.equal(idle.messages.length, 0);

  // Мусорные кадры игнорируются и не мешают затем подписаться; ping доступен до subscribe.
  const noisy = await connectClient(t, wsUrl);
  noisy.sendRaw('{это не json');
  noisy.sendRaw(Buffer.from([1, 2, 3, 4]), { binary: true });
  noisy.sendJson(['not', 'an', 'object']);
  noisy.sendJson({ type: 'unknown', hello: 'ignored' });
  noisy.sendJson({ type: 'ping', id: 'before-subscribe' });
  assert.deepEqual(await noisy.nextMessage(2000), { type: 'pong', id: 'before-subscribe' });
  noisy.sendJson({ type: 'ping' });
  assert.deepEqual(await noisy.nextMessage(2000), { type: 'pong', id: null });
  noisy.sendJson({ ...subscribeFrame(0, { deviceId: uuid.toUpperCase(), extra: 'игнорируется' }) });
  const noisyDelivery = await collectDelivery(noisy, { after: 0, finalId: 0 });
  assert.match(noisyDelivery.serverId, UUID_PATTERN);
  await noisy.noMoreMessages(50);
  noisy.ws.close(1000, 'test-finished');
  assert.equal((await noisy.waitClosed(2000)).code, 1000);

  const invalidSubscribes = [
    { type: 'subscribe' }, // нет protocol, deviceId и after
    { type: 'subscribe', protocol: 0, deviceId: uuid, after: 0 },
    { type: 'subscribe', protocol: 2, deviceId: uuid, after: 0 },
    { type: 'subscribe', protocol: '1', deviceId: uuid, after: 0 },
    { type: 'subscribe', protocol: null, deviceId: uuid, after: 0 },
    { type: 'subscribe', protocol: true, deviceId: uuid, after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: uuid, after: 0 }, // контрольный валидный случай
    { type: 'subscribe', protocol: 1, after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: '', after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: 'not-a-uuid', after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: '123e4567-e89b-12d3-a456-42661417400g', after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: uuid.replaceAll('-', ''), after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: `{${uuid}}`, after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: 42, after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: null, after: 0 },
    { type: 'subscribe', protocol: 1, deviceId: uuid },
    { type: 'subscribe', protocol: 1, deviceId: uuid, after: null },
    { type: 'subscribe', protocol: 1, deviceId: uuid, after: -1 },
    { type: 'subscribe', protocol: 1, deviceId: uuid, after: 1.5 },
    { type: 'subscribe', protocol: 1, deviceId: uuid, after: '0' },
    { type: 'subscribe', protocol: 1, deviceId: uuid, after: true },
    { type: 'subscribe', protocol: 1, deviceId: uuid, after: [] },
    { type: 'subscribe', protocol: 1, deviceId: uuid, after: Number.MAX_SAFE_INTEGER + 1 },
  ];
  const control = invalidSubscribes.splice(6, 1)[0];
  for (const payload of invalidSubscribes) {
    const client = await connectClient(t, wsUrl);
    await expectRejectedSubscribe(client, payload, 'BAD_SUBSCRIBE');
  }
  // Контрольный валидный subscribe (даже с невалидным protocol ошибка была бы выше).
  const valid = await connectClient(t, wsUrl);
  valid.sendJson(control);
  const validDelivery = await collectDelivery(valid, { after: 0, finalId: 0 });
  assert.match(validDelivery.serverId, UUID_PATTERN);
  valid.ws.close(1000, 'test-finished');
  await valid.waitClosed(2000);

  // Три реальных события в журнале; after > latest — CURSOR_AHEAD без welcome.
  for (let index = 0; index < 3; index += 1) {
    const response = await ingest(baseUrl, syntheticEvent());
    assert.equal(response.status, 201, response.text);
  }
  for (const after of [4, 5, 1_000_000, Number.MAX_SAFE_INTEGER]) {
    const client = await connectClient(t, wsUrl);
    const error = await expectRejectedSubscribe(client, subscribeFrame(after), 'CURSOR_AHEAD');
    assert.equal(JSON.stringify(error).includes(String(after)), false, 'значение курсора не эхируется в ошибке');
  }
  // after == latest допустим и даёт пустой снимок без BAD_SUBSCRIBE.
  const atLatest = await connectClient(t, wsUrl);
  atLatest.sendJson(subscribeFrame(3));
  const tail = await collectDelivery(atLatest, { after: 3, finalId: 3 });
  assert.deepEqual(tail.events, []);
  assert.equal(tail.snapshot, 3);
  await atLatest.noMoreMessages(60);

  assert.equal(logs.text().includes(DEVICE_TOKEN), false);
  assert.equal(logs.text().includes(INGEST_TOKEN), false);
  assert.equal(logs.text().includes(uuid), false, 'deviceId не должен попадать в логи');
  assert.equal(logs.text().includes('before-subscribe'), false);
});

test('WS backfill: 250 событий, страницы до 100, after/limit-подобные границы, стабильный serverId, без дублей', { timeout: 25_000 }, async (t) => {
  const logs = captureLogger();
  const { baseUrl, wsUrl, hub } = await startHub(t, { options: { logger: logs.logger } });
  const total = 250;
  for (let index = 0; index < total; index += 1) {
    const response = await ingest(baseUrl, syntheticEvent());
    assert.equal(response.status, 201, response.text);
    assert.equal(response.json.id, index + 1);
  }
  const stored = await getEvents(baseUrl, '?after=0&limit=200');
  assert.equal(stored.events.length, 200);
  assert.equal(stored.latestEventId, total);

  const full = await connectClient(t, wsUrl);
  full.sendJson(subscribeFrame(0));
  const fullDelivery = await collectDelivery(full, { after: 0, finalId: total });
  assert.deepEqual(fullDelivery.frames.map((frame) => frame.type), ['welcome', 'events', 'events', 'events', 'synced']);
  assert.deepEqual(fullDelivery.frames.slice(1, -1).map((frame) => frame.events.length), [100, 100, 50]);
  assert.equal(fullDelivery.snapshot, total);
  assert.equal(fullDelivery.liveIds.length, 0);
  assert.equal(fullDelivery.serverId, hub.store.serverId);
  assert.deepEqual(fullDelivery.events.slice(0, 200), stored.events, 'WebSocket отдаёт те же Event, что HTTP-срез');
  await full.noMoreMessages(80);

  for (const [after, expectedPages, expectedIds] of [
    [100, [100, 50], inclusiveIds(101, 250)],
    [149, [100, 1], inclusiveIds(150, 250)],
    [150, [100], inclusiveIds(151, 250)],
    [151, [99], inclusiveIds(152, 250)],
    [249, [1], [250]],
    [250, [], []],
  ]) {
    const client = await connectClient(t, wsUrl);
    client.sendJson(subscribeFrame(after));
    const delivery = await collectDelivery(client, { after, finalId: total });
    assert.equal(delivery.snapshot, total);
    assert.equal(delivery.serverId, fullDelivery.serverId, 'serverId стабилен между соединениями');
    assert.deepEqual(delivery.frames.slice(1, -1).map((frame) => frame.events.length), expectedPages);
    assert.deepEqual(delivery.events.map((event) => event.id), expectedIds);
    assert.ok(delivery.frames.slice(1, -1).every((frame) => frame.latestId === total));
    await client.noMoreMessages(40);
    client.ws.close(1000, 'test-backfill-done');
    await client.waitClosed(2000);
  }
  // Всё это чтение не изменило журнал и не породило записей с содержимым.
  assert.equal(hub.latestEventId, total);
  assert.equal((await getEvents(baseUrl, '?after=0&limit=1')).latestEventId, total);
  assert.equal(logs.entries.some((entry) => entry.level === 'error'), false);
  assert.equal(logs.text().includes('Синтетический текст'), false);
});

test('WS live: несколько клиентов со своими курсорами, duplicate не вещается, reconnect догружает пропущенное', { timeout: 25_000 }, async (t) => {
  const logs = captureLogger();
  const { baseUrl, wsUrl } = await startHub(t, { options: { logger: logs.logger } });

  for (let index = 1; index <= 12; index += 1) {
    const response = await ingest(baseUrl, syntheticEvent());
    assert.equal(response.status, 201);
    assert.equal(response.json.id, index);
  }
  const initialEvents = (await getEvents(baseUrl, '?after=0&limit=200')).events;
  assert.equal(initialEvents.length, 12);

  // A — с нуля; B — с середины; C — уже на последнем id; D — после 8-го; A2 — второе соединение с курсором 8.
  const specs = [
    { name: 'A', after: 0 },
    { name: 'B', after: 5 },
    { name: 'C', after: 12 },
    { name: 'D', after: 7 },
    { name: 'A2', after: 8 },
  ];
  const clients = {};
  await Promise.all(specs.map(async ({ name }) => {
    clients[name] = await connectClient(t, wsUrl);
  }));
  for (const { name, after } of specs) clients[name].sendJson(subscribeFrame(after));
  const deliveries = await Promise.all(specs.map(({ name, after }) =>
    collectDelivery(clients[name], { after, finalId: 12 })));
  const observed = {};
  specs.forEach(({ name, after }, index) => {
    const delivery = deliveries[index];
    assert.equal(delivery.snapshot, 12);
    assert.deepEqual(delivery.events.map((event) => event.id), inclusiveIds(after + 1, 12), name);
    assert.deepEqual(delivery.liveIds, []);
    if (name === 'A') assert.deepEqual(delivery.events, initialEvents);
    observed[name] = delivery.events.map((event) => event.id);
  });
  assert.equal(new Set(deliveries.map((delivery) => delivery.serverId)).size, 1, 'serverId одинаков во всех соединениях');
  await Promise.all(Object.values(clients).map((client) => client.noMoreMessages(50)));

  // Новое событие 13 получают все активные клиенты ровно по одному разу.
  const payload13 = syntheticEvent();
  const first13 = await ingest(baseUrl, payload13);
  assert.equal(first13.status, 201, first13.text);
  assert.equal(first13.json.id, 13);
  const stored13 = (await getEvents(baseUrl, '?after=12&limit=200')).events[0];
  const live13 = await Promise.all(Object.values(clients).map((client) => readLive(client, [13])));
  for (const [event] of live13) {
    assert.deepEqual(event, stored13);
    assert.equal(event.id, 13);
    assert.equal(event.kind, 'personal_message');
  }
  for (const name of Object.keys(clients)) observed[name].push(13);

  // Повтор HTTP-с dedupeKey: 200 duplicate без нового события и без live-вещания.
  const duplicate13 = await ingest(baseUrl, {
    ...payload13,
    text: 'Другой синтетический текст повтора, который не должен заменить исходный',
    createdAt: '2026-12-22T00:00:00.000Z',
  });
  assert.equal(duplicate13.status, 200, duplicate13.text);
  assert.deepEqual(duplicate13.json, { ok: true, id: 13, duplicate: true });
  await Promise.all(Object.values(clients).map((client) => client.noMoreMessages(70)));
  assert.deepEqual((await getEvents(baseUrl, '?after=12&limit=1')).events[0], stored13);

  // Два подряд новых события: порядок сохраняется для каждого соединения.
  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 14);
  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 15);
  const live1415 = await Promise.all(Object.values(clients).map((client) => readLive(client, [14, 15])));
  for (const events of live1415) assert.deepEqual(events.map((event) => event.id), [14, 15]);
  for (const name of Object.keys(clients)) observed[name].push(14, 15);
  await Promise.all(Object.values(clients).map((client) => client.noMoreMessages(50)));

  // E переподключается с прежним курсором 10: снимок 11..15 включает пропущенные 14,15 один раз.
  const reconnectE = await connectClient(t, wsUrl);
  reconnectE.sendJson(subscribeFrame(10, { deviceId: randomUUID() }));
  const deliveryE = await collectDelivery(reconnectE, { after: 10, finalId: 15 });
  assert.equal(deliveryE.snapshot, 15);
  assert.deepEqual(deliveryE.events.map((event) => event.id), [11, 12, 13, 14, 15]);
  assert.equal(deliveryE.liveIds.length, 0);
  observed.E = deliveryE.events.map((event) => event.id);
  await reconnectE.noMoreMessages(50);
  const active = { ...clients, E: reconnectE };

  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 16);
  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 17);
  for (const [name, client] of Object.entries(active)) {
    const events = await readLive(client, [16, 17]);
    observed[name].push(...events.map((event) => event.id));
  }
  await Promise.all(Object.values(active).map((client) => client.noMoreMessages(50)));

  // B отключается; пропущенные 18,19 не должны ему приходить, остальные получают.
  clients.B.ws.close(1000, 'test-disconnect');
  const closedB = await clients.B.waitClosed(2000);
  assert.equal(closedB.code, 1000);
  const framesB = clients.B.messages.length;
  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 18);
  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 19);
  for (const name of ['A', 'A2', 'C', 'D', 'E']) {
    const events = await readLive(active[name], [18, 19]);
    observed[name].push(...events.map((event) => event.id));
  }
  await Promise.all(['A', 'A2', 'C', 'D', 'E'].map((name) => active[name].noMoreMessages(60)));
  assert.equal(clients.B.messages.length, framesB, 'закрытый сокет не получает новых кадров');

  // B2 с прежним курсором 15 получает ровно 16..19 из журнала, затем live 20.
  const reconnectB = await connectClient(t, wsUrl);
  reconnectB.sendJson(subscribeFrame(15, { deviceId: randomUUID() }));
  const deliveryB2 = await collectDelivery(reconnectB, { after: 15, finalId: 19 });
  assert.equal(deliveryB2.snapshot, 19);
  assert.deepEqual(deliveryB2.events.map((event) => event.id), [16, 17, 18, 19]);
  observed.B2 = deliveryB2.events.map((event) => event.id);
  await reconnectB.noMoreMessages(50);
  active.B2 = reconnectB;

  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 20);
  for (const name of ['A', 'A2', 'C', 'D', 'E', 'B2']) {
    const [event] = await readLive(active[name], [20]);
    observed[name].push(event.id);
  }
  await Promise.all(['A', 'A2', 'C', 'D', 'E', 'B2'].map((name) => active[name].noMoreMessages(70)));

  const expected = {
    A: inclusiveIds(1, 20),
    B: inclusiveIds(6, 17),
    C: inclusiveIds(13, 20),
    D: inclusiveIds(8, 20),
    A2: inclusiveIds(9, 20),
    E: inclusiveIds(11, 20),
    B2: inclusiveIds(16, 20),
  };
  for (const [name, ids] of Object.entries(expected)) {
    assert.deepEqual(observed[name], ids, `независимая последовательность ${name}`);
    assert.equal(new Set(observed[name]).size, ids.length);
  }
  assert.equal((await getEvents(baseUrl, '?after=19&limit=200')).latestEventId, 20);
  assert.equal(logs.entries.some((entry) => entry.level === 'error'), false);
  assert.equal(logs.text().includes(payload13.dedupeKey), false);
  assert.equal(logs.text().includes(payload13.text), false);
});

test('WS гонка подписки и вставок: 12 клиентов, 80 событий, разные курсоры, без пропусков и дублей', { timeout: 30_000 }, async (t) => {
  const logs = captureLogger();
  const { baseUrl, wsUrl, hub } = await startHub(t, { options: { logger: logs.logger } });
  const seedCount = 25;
  const liveCount = 80;
  const finalId = seedCount + liveCount;

  for (let index = 0; index < seedCount; index += 1) {
    const response = await ingest(baseUrl, syntheticEvent());
    assert.equal(response.status, 201, response.text);
  }
  assert.equal(hub.latestEventId, seedCount);

  const afters = [0, 0, 1, 7, 13, 24, 25, 24, 0, 12, 25, 5];
  const clients = await Promise.all(afters.map(() => connectClient(t, wsUrl)));
  let markIngestFinished;
  const ingestFinished = new Promise((resolve) => {
    markIngestFinished = resolve;
  });

  // Первые три подписки отправляются заранее (могут успеть до первых вставок),
  // остальные — с задержкой, пока идёт поток новых событий: снимок latestId
  // у разных клиентов обязан приходиться на разные моменты гонки. Последний
  // клиент подписывается уже после подтверждённого завершения всех вставок.
  const deliveriesPromise = clients.map(async (client, index) => {
    if (index >= 3) await delay((index - 2) * 35);
    if (index === clients.length - 1) await ingestFinished;
    client.sendJson(subscribeFrame(afters[index], { deviceId: randomUUID() }));
    return collectDelivery(client, { after: afters[index], finalId, timeout: 15_000 });
  });

  const ingestPromise = (async () => {
    try {
      await delay(20);
      const responses = [];
      const batchSize = 4;
      for (let offset = 0; offset < liveCount; offset += batchSize) {
        const batch = Array.from(
          { length: Math.min(batchSize, liveCount - offset) },
          () => ingest(baseUrl, syntheticEvent()),
        );
        const settled = await Promise.all(batch);
        for (const response of settled) {
          assert.equal(response.status, 201, response.text);
          assert.equal(response.json.ok, true);
          assert.equal(response.json.duplicate, false);
          responses.push(response.json.id);
        }
        await delay(4);
      }
      return responses;
    } finally {
      markIngestFinished();
    }
  })();

  const [deliveries, responseIds] = await Promise.all([Promise.all(deliveriesPromise), ingestPromise]);
  assert.deepEqual([...responseIds].sort((a, b) => a - b), inclusiveIds(seedCount + 1, finalId));
  assert.equal(hub.latestEventId, finalId);

  const snapshots = [];
  for (let index = 0; index < clients.length; index += 1) {
    const after = afters[index];
    const delivery = deliveries[index];
    snapshots.push(delivery.snapshot);
    assert.ok(delivery.snapshot >= after && delivery.snapshot <= finalId);
    assert.deepEqual(delivery.events.map((event) => event.id), inclusiveIds(after + 1, finalId), `клиент ${index}`);
    assert.equal(new Set(delivery.events.map((event) => event.id)).size, finalId - after);
    assert.deepEqual(delivery.liveIds, inclusiveIds(Math.max(after, delivery.snapshot) + 1, finalId));
    // Каждый Event — полноценный объект события, а не только идентификатор.
    for (const event of delivery.events) {
      assert.equal(event.kind, 'personal_message');
      assert.equal(typeof event.title, 'string');
      assert.equal(typeof event.data.dialogId, 'string');
    }
  }
  await Promise.all(clients.map((client) => client.noMoreMessages(90)));
  assert.equal(new Set(deliveries.map((delivery) => delivery.serverId)).size, 1);
  assert.ok(snapshots.includes(seedCount), `хотя бы один клиент подписался до вставок: ${snapshots}`);
  assert.ok(snapshots.some((value) => value > seedCount && value < finalId), `снимки должны попадать внутрь потока: ${snapshots}`);
  assert.ok(snapshots.includes(finalId), `часть клиентов подписывается уже после потока: ${snapshots}`);
  // Все 12 клиентов после гонки остаются живы и получают следующее live-событие.
  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, finalId + 1);
  await Promise.all(clients.map(async (client) => {
    const [event] = await readLive(client, [finalId + 1]);
    assert.equal(event.id, finalId + 1);
    await client.noMoreMessages(35);
  }));
  assert.equal(logs.entries.some((entry) => entry.level === 'error'), false);
});

test('WS heartbeat: сервер шлёт ping-кадры, мёртвый без pong закрывается, живой продолжает получать live', { timeout: 15_000 }, async (t) => {
  const logs = captureLogger();
  const { baseUrl, wsUrl, hub } = await startHub(t, {
    options: { logger: logs.logger, pingIntervalMs: 35, subscribeTimeoutMs: 1000 },
  });
  const healthy = await connectClient(t, wsUrl);
  // Клиент ws с autoPong:false не отвечает на WebSocket ping-кадры сервера.
  const dead = await connectClient(t, wsUrl, { autoPong: false });
  healthy.sendJson(subscribeFrame(0));
  dead.sendJson(subscribeFrame(0));
  const [healthyDelivery, deadDelivery] = await Promise.all([
    collectDelivery(healthy, { after: 0, finalId: 0 }),
    collectDelivery(dead, { after: 0, finalId: 0 }),
  ]);
  assert.equal(healthyDelivery.serverId, deadDelivery.serverId);

  await healthy.waitFor((client) => client.pingCount >= 2, { timeout: 2500, label: 'два ping-кадра живому' });
  await dead.waitFor((client) => client.pingCount >= 1, { timeout: 2500, label: 'ping-кадр мёртвому' });
  const deadClosed = await dead.waitClosed(3000);
  assert.equal(deadClosed.code, 1006, 'сервер принудительно закрывает неответивший сокет');
  assert.equal(dead.ws.readyState, WebSocket.CLOSED);
  assert.equal(healthy.ws.readyState, WebSocket.OPEN, 'живой клиент с pong не затронут');

  // Прикладной ping продолжает работать независимо от WebSocket-кадров.
  healthy.sendJson({ type: 'ping', id: 'app-after-heartbeat' });
  assert.deepEqual(await healthy.nextMessage(2000), { type: 'pong', id: 'app-after-heartbeat' });
  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 1);
  const [event] = await readLive(healthy, [1]);
  assert.equal(event.id, 1);
  await healthy.noMoreMessages(70);
  assert.ok(healthy.pingCount >= 2);
  healthy.ws.close(1000, 'test-heartbeat-done');
  assert.equal((await healthy.waitClosed(2000)).code, 1000);
  await delay(90);
  // Мёртвое соединение удалено из активного набора, живое закрылось само.
  assert.equal(hub.wsHub.clients.size, 0);
  assert.equal(hub.latestEventId, 1);
  assert.equal(logs.text().includes('test-heartbeat-done'), false);
});

test('WS: игнорирование лишних кадров после подписки и неизменность курсора при повторном subscribe', { timeout: 15_000 }, async (t) => {
  const { baseUrl, wsUrl } = await startHub(t);
  const client = await connectClient(t, wsUrl);
  client.sendJson(subscribeFrame(0));
  await collectDelivery(client, { after: 0, finalId: 0 });
  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 1);
  await readLive(client, [1]);
  const cursorAfterFirstLive = client.cursor;

  // Повторный subscribe с другим after/deviceId игнорируется; ping обрабатывается.
  client.sendJson(subscribeFrame(0, { deviceId: randomUUID() }));
  client.sendJson(subscribeFrame(1, { deviceId: randomUUID() }));
  client.sendRaw('{broken-json');
  client.sendRaw(Buffer.from('бинарный мусор', 'utf8'), { binary: true });
  client.sendJson({ type: 'not-supported', id: 99 });
  client.sendJson({ type: 'ping', id: 777 });
  assert.deepEqual(await client.nextMessage(2000), { type: 'pong', id: 777 });
  await client.noMoreMessages(80);

  assert.equal((await ingest(baseUrl, syntheticEvent())).json.id, 2);
  const [event2] = await readLive(client, [2]);
  assert.equal(event2.id, 2);
  // Соединение не получило ни нового welcome/backfill, ни повторного события 1.
  const types = client.messages.map((frame) => frame.type);
  assert.deepEqual(types, ['welcome', 'synced', 'event', 'pong', 'event']);
  assert.ok(client.cursor > cursorAfterFirstLive);
  await client.noMoreMessages(80);
});

test('WS graceful stop: закрытие 1001 SERVER_STOPPING, ожидание handshake, идемпотентность, HTTP недоступен', { timeout: 15_000 }, async (t) => {
  const dir = makeTempDir(t);
  const logs = captureLogger();
  const hub = new NotificationHub(makeConfig(dir), { listenPort: 0, logger: logs.logger });
  await hub.start();
  const baseUrl = `http://127.0.0.1:${hub.port}`;
  const wsUrl = `ws://127.0.0.1:${hub.port}/ws`;
  const clients = [];
  try {
    const subscribedA = await openWs(wsUrl);
    const subscribedB = await openWs(wsUrl);
    const idle = await openWs(wsUrl);
    clients.push(subscribedA, subscribedB, idle);
    for (const client of [subscribedA, subscribedB]) {
      client.sendJson(subscribeFrame(0));
      await collectDelivery(client, { after: 0, finalId: 0 });
    }
    const sensitive = 'СИНТЕТИЧЕСКИЙ-ТЕКСТ-ПЕРЕД-ОСТАНОВКОЙ-НЕ-ЛОГИРОВАТЬ';
    const payload = syntheticEvent({ text: sensitive });
    assert.equal((await ingest(baseUrl, payload)).status, 201);
    await readLive(subscribedA, [1]);
    await readLive(subscribedB, [1]);
    assert.equal(idle.messages.length, 0);

    const started = performance.now();
    const stopping = hub.stop();
    assert.equal(hub.stopping, true, 'новые запросы должны сразу получать отказ');
    assert.equal(hub.stop(), stopping, 'повторный stop возвращает то же обещание');
    // Пока сервер останавливается, новый HTTP-запрос не должен обслуживаться нормально:
    // либо соединение отклонено, либо получен 503 SHUTTING_DOWN.
    let duringStop = null;
    try {
      duringStop = await httpRequest(baseUrl, '/healthz');
      assert.equal(duringStop.status, 503);
      assert.equal(duringStop.json.error.code, 'SHUTTING_DOWN');
    } catch (error) {
      assert.ok(['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error.code), `неожиданная ошибка: ${error.code}`);
    }
    const closedStates = await Promise.all(clients.map((client) => client.waitClosed(3000)));
    for (const closed of closedStates) {
      assert.equal(closed.code, 1001);
      assert.equal(closed.reason, 'SERVER_STOPPING');
    }
    assert.equal(idle.messages.length, 0, 'неподписавшийся клиент не получает прикладных кадров');
    await stopping;
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1400, `ожидалось кооперативное закрытие, а не принудительный таймаут: ${elapsed}ms`);
    assert.equal(hub.stopped, true);
    assert.equal(hub.server.listening, false);
    assert.equal(hub.wsHub.clients.size, 0);
    assert.equal(hub.poller.running, false);
    const repeated = hub.stop();
    assert.equal(repeated, stopping, 'повторный stop после завершения возвращает тот же промис');
    assert.equal(await repeated, undefined);
    await assert.rejects(hub.start(), /уже остановлен/);
    await assert.rejects(httpRequest(baseUrl, '/healthz'), (error) => typeof error.code === 'string');
    await assert.rejects(openWs(wsUrl, { timeout: 1000 }));

    const logText = logs.text();
    for (const forbidden of [DEVICE_TOKEN, INGEST_TOKEN, sensitive, payload.dedupeKey]) {
      assert.equal(logText.includes(forbidden), false);
    }
  } finally {
    for (const client of clients) client.terminate();
    await hub.stop();
  }
});
