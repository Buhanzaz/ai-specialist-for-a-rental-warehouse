import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { IntakeError } from '../../src/errors.js';
import {
  advanceCursorToMessageId,
  digestRecent,
  runMonitorTick,
  selectNewIncomingMessages,
} from '../../src/monitor/monitor.js';
import { MonitorStateStore } from '../../src/monitor/state-store.js';
import {
  FakeBitrix,
  groupRow,
  groupView,
  message,
  notifyConfig,
  personalRow,
  personalView,
  respondJson,
  startIngestServer,
  tempDir,
} from './helpers.js';

const T0 = Date.parse('2026-12-21T10:00:00.000Z');

function clock(ms) {
  return () => new Date(ms);
}

async function tick(context, overrides = {}) {
  const config = context.config(overrides);
  const store = context.store();
  const result = await runMonitorTick({
    adapter: context.adapter,
    client: context.client,
    store,
    config,
    now: clock(context.nowMs),
  });
  return { ...result, config, store };
}

function setup(t, { bitrix, config: overrides = {}, withServer = true, serverHandler } = {}) {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'state.json');
  let server;
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  const context = {
    dir,
    statePath,
    bitrix: bitrix || new FakeBitrix(),
    nowMs: T0,
    server: null,
    config(extra = {}) {
      return notifyConfig({
        statePath,
        ...(server ? { ingestUrl: server.url } : {}),
        ...overrides,
        ...extra,
      });
    },
    store() {
      return new MonitorStateStore(statePath);
    },
    adapter: null,
    client: null,
    tick: (overrides = {}) => tick(context, overrides),
    advance(ms = 15_000) {
      context.nowMs += ms;
    },
  };
  context.adapter = context.bitrix.adapter;
  t.after(() => undefined);
  if (withServer) {
    // startIngestServer регистрирует закрытие через t.after; создаём его после
    // синхронной подготовки каталога, чтобы клиент знал точный URL.
    return startIngestServer(t, serverHandler).then((started) => {
      server = started;
      context.server = started;
      context.client = undefined;
      resolveReady(context);
      return context;
    });
  }
  resolveReady(context);
  return Promise.resolve(context).then((readyContext) => {
    readyContext.client = {
      async send() {
        throw new Error('client must not be called without server');
      },
    };
    return readyContext;
  });
}

function makeClient(context, overrides = {}) {
  const { IngestClient } = context;
  return new IngestClient({
    url: context.config().ingestUrl,
    token: context.config().ingestToken,
    timeoutMs: context.config().httpTimeoutMs,
    ...overrides,
  });
}

async function attachClient(context) {
  const mod = await import('../../src/monitor/ingest-client.js');
  context.IngestClient = mod.IngestClient;
  context.client = makeClient(context);
  return context;
}

function stateText(context) {
  return fs.readFileSync(context.statePath, 'utf8');
}

test('baseline: существующие личные и групповые чаты не уведомляют, состояние переносится и не содержит имён/текстов', async (t) => {
  const bitrix = new FakeBitrix({
    rows: [
      personalRow('501', 'Иван', { preview: 'Старое личное', unread: true, unreadCount: 1, selected: true }),
      groupRow('chat101596', 'Бригада', { preview: 'Старое группы', unread: true, unreadCount: 2 }),
    ],
    views: {
      501: personalView('501', 'Иван', [
        message('100', 'outgoing', 'Мой старый ответ'),
        message('101', 'incoming', 'Старое входящее'),
      ]),
      chat101596: groupView('chat101596', 'Бригада', [
        message('700', 'incoming', 'Старое сообщение группы', { author: 'Пётр' }),
        message('701', 'outgoing', 'Хорошо'),
      ]),
    },
  });
  const context = await attachClient(await setup(t, { bitrix }));
  const first = await context.tick();
  assert.equal(first.retry, false);
  assert.deepEqual(first.summary, {
    recentCount: 2,
    eligibleCount: 2,
    baselined: 2,
    inspected: 0,
    urgentCandidates: 0,
    auditCandidates: 0,
    eventsCreated: 0,
    eventsSent: 0,
    duplicates: 0,
    pendingRemaining: 0,
    errors: 0,
    errorCodes: {},
    authorFallbacks: 0,
    ignoredBots: 0,
  });
  assert.deepEqual(bitrix.openLog, ['501', 'chat101596']);
  assert.equal(context.server.requests.length, 0);

  const persisted = context.store().load();
  assert.equal(persisted.dialogs['501'].initialized, true);
  assert.equal(persisted.dialogs['501'].isBot, false);
  assert.equal(persisted.dialogs['501'].cursorMessageId, '101');
  assert.equal(persisted.dialogs['501'].cursorNumeric, '101');
  assert.deepEqual(persisted.dialogs['501'].deliveredIds, ['100', '101']);
  assert.equal(persisted.dialogs['501'].recentDigest, digestRecent(bitrix.row('501')));
  assert.equal(persisted.dialogs['501'].selectedHandled, true);
  assert.equal(persisted.dialogs['chat101596'].cursorMessageId, '701');
  assert.equal(persisted.dialogs['chat101596'].isGroup, true);
  assert.equal(persisted.dialogs['chat101596'].lastAuditAt, new Date(T0).toISOString());
  const file = stateText(context);
  for (const secret of ['Иван', 'Бригада', 'Старое', 'Хорошо', 'Пётр']) {
    assert.equal(file.includes(secret), false, secret);
  }

  // Пользователь открыл чаты: непрочитанность сброшена. Первый тик после
  // этого один раз обновляет digest, новых событий нет.
  bitrix.setRow('501', { unread: false, unreadCount: 0, selected: false });
  bitrix.setRow('chat101596', { unread: false, unreadCount: 0, selected: false });
  bitrix.resetLogs();
  context.advance(15_001);
  const second = await context.tick();
  assert.equal(second.retry, false);
  assert.equal(second.summary.inspected, 2);
  assert.equal(second.summary.eventsCreated, 0);
  assert.equal(second.summary.eventsSent, 0);
  assert.deepEqual(bitrix.openLog, ['501', 'chat101596']);
  assert.equal(context.server.requests.length, 0);
  const afterRead = context.store().load();
  assert.equal(afterRead.dialogs['501'].recentDigest, digestRecent(bitrix.row('501')));
  // Обе строки были обработаны на этом тике; фактически выбранной осталась
  // только последняя открытая. Флаг первой снимется на следующем чтении списка.
  assert.equal(afterRead.dialogs['501'].selectedHandled, true);
  assert.equal(afterRead.dialogs['chat101596'].recentDigest, digestRecent(bitrix.row('chat101596')));

  // «Перезапуск»: новый адаптер и новый store читают тот же файл. Без изменений
  // в «Недавних» и без наступления аудита не открываем ни одного диалога.
  bitrix.resetLogs();
  const restartedAdapter = new FakeBitrix({ rows: bitrix.rows, views: bitrix.views });
  context.adapter = restartedAdapter.adapter;
  context.advance(15_001);
  const third = await context.tick();
  assert.equal(third.summary.baselined, 0);
  assert.equal(third.summary.inspected, 0);
  assert.equal(third.summary.errors, 0);
  assert.equal(context.store().load().dialogs['501'].selectedHandled, false);
  assert.deepEqual(restartedAdapter.openLog, []);
  assert.deepEqual(restartedAdapter.readLog, []);
});

test('новые сообщения: личные и групповые, автор группы, вложения, цитата не попадает в payload; фильтры исходящих/ботов/служебных', async (t) => {
  const bitrix = new FakeBitrix({
    rows: [
      personalRow('501', 'Иван', { preview: 'Старое личное' }),
      groupRow('chat101596', 'Бригада', { preview: 'Старое группы' }),
    ],
    views: {
      501: personalView('501', 'Иван', [
        message('100', 'outgoing', 'Мой старый ответ'),
        message('101', 'incoming', 'Старое входящее'),
      ]),
      chat101596: groupView('chat101596', 'Бригада', [
        message('700', 'incoming', 'Старое сообщение группы', { author: 'Пётр' }),
      ]),
    },
  });
  const context = await attachClient(await setup(t, { bitrix }));
  const baseline = await context.tick();
  assert.equal(baseline.summary.baselined, 2);
  assert.equal(context.server.requests.length, 0);

  bitrix.addMessage('501', message('102', 'incoming', '  Привет,\nэто   новый текст  ', {
    author: 'Чужое имя не для лички',
    quote: { author: 'Цитата', text: 'Не отправлять' },
  }));
  bitrix.addMessage('501', message('103', 'outgoing', 'Мой ответ'));
  bitrix.addMessage('501', message('104', 'incoming', 'Реклама бота', { bot: true }));
  bitrix.addMessage('501', message('105', 'incoming', '   ', { kind: 'other' }));
  bitrix.addMessage('501', message('106', 'incoming', '', {
    kind: 'attachment', attachment: true, quote: { text: 'скрытая цитата' },
  }));
  bitrix.addMessage('501', message('107', 'incoming', 'Удалённое сообщение', { kind: 'deleted' }));
  bitrix.addMessage('501', message('108', 'system', 'Служебное уведомление'));
  bitrix.setRow('501', { unread: true, unreadCount: 1, preview: 'Привет, это новый текст' });

  bitrix.addMessage('chat101596', message('201', 'incoming', 'Сообщение Анны', { author: 'Анна' }));
  bitrix.addMessage('chat101596', message('202', 'outgoing', 'Ответ сотрудника'));
  bitrix.addMessage('chat101596', message('203', 'incoming', 'Сообщение бота', { author: 'Бот', bot: true }));
  bitrix.addMessage('chat101596', message('204', 'incoming', '', {
    kind: 'attachment', attachment: true, author: 'Анна',
  }));
  bitrix.addMessage('chat101596', message('205', 'system', 'Анна добавила участника'));
  bitrix.addMessage('chat101596', message('206', 'incoming', 'Без подписи автора', { author: '   ' }));
  bitrix.addMessage('chat101596', message('207', 'incoming', 'Удалённое', { kind: 'deleted', author: 'Анна' }));
  bitrix.setRow('chat101596', { unread: true, unreadCount: 2, preview: 'Последнее в группе' });
  bitrix.resetLogs();
  context.advance(15_000);

  const result = await context.tick();
  assert.equal(result.retry, false);
  assert.equal(result.summary.baselined, 0);
  assert.equal(result.summary.inspected, 2);
  assert.equal(result.summary.eventsCreated, 5);
  assert.equal(result.summary.eventsSent, 5);
  assert.equal(result.summary.pendingRemaining, 0);
  assert.equal(result.summary.authorFallbacks, 1);
  assert.equal(result.summary.errors, 0);
  assert.deepEqual(bitrix.openLog, ['501', 'chat101596']);

  const events = context.server.requests.map((request) => request.body);
  assert.deepEqual(events.map((event) => [event.dialogId, event.messageId]), [
    ['501', '102'],
    ['501', '106'],
    ['chat101596', '201'],
    ['chat101596', '204'],
    ['chat101596', '206'],
  ]);
  assert.deepEqual(events[0], {
    kind: 'personal_message',
    dedupeKey: 'bitrix24:message:501:102',
    dialogId: '501',
    messageId: '102',
    sender: 'Иван',
    chatTitle: 'Иван',
    text: 'Привет,\nэто новый текст',
    chatUrl: 'https://portal.bitrix24.ru/online/?IM_DIALOG=501',
  });
  assert.deepEqual(events[1], {
    kind: 'personal_message',
    dedupeKey: 'bitrix24:message:501:106',
    dialogId: '501',
    messageId: '106',
    sender: 'Иван',
    chatTitle: 'Иван',
    text: 'Вложение',
    chatUrl: 'https://portal.bitrix24.ru/online/?IM_DIALOG=501',
  });
  assert.deepEqual(events[2], {
    kind: 'group_message',
    dedupeKey: 'bitrix24:message:chat101596:201',
    dialogId: 'chat101596',
    messageId: '201',
    sender: 'Анна',
    chatTitle: 'Бригада',
    text: 'Сообщение Анны',
    chatUrl: 'https://portal.bitrix24.ru/online/?IM_DIALOG=chat101596',
  });
  assert.deepEqual(events[3], {
    kind: 'group_message',
    dedupeKey: 'bitrix24:message:chat101596:204',
    dialogId: 'chat101596',
    messageId: '204',
    sender: 'Анна',
    chatTitle: 'Бригада',
    text: 'Вложение',
    chatUrl: 'https://portal.bitrix24.ru/online/?IM_DIALOG=chat101596',
  });
  assert.deepEqual(events[4], {
    kind: 'group_message',
    dedupeKey: 'bitrix24:message:chat101596:206',
    dialogId: 'chat101596',
    messageId: '206',
    sender: 'Участник чата',
    chatTitle: 'Бригада',
    text: 'Без подписи автора',
    chatUrl: 'https://portal.bitrix24.ru/online/?IM_DIALOG=chat101596',
  });
  assert.equal(JSON.stringify(events).includes('Цитата'), false);
  assert.equal(JSON.stringify(events).includes('скрытая цитата'), false);
  assert.equal(JSON.stringify(events).includes('Реклама бота'), false);
  assert.equal(JSON.stringify(events).includes('Удалённое'), false);
  assert.equal(JSON.stringify(events).includes('Служебное'), false);
  for (const request of context.server.requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/internal/events');
    assert.equal(request.headers.authorization, `Bearer ${context.config().ingestToken}`);
    assert.equal(request.headers['content-type'], 'application/json');
  }

  const state = context.store().load();
  assert.equal(state.pending.length, 0);
  assert.equal(state.dialogs['501'].cursorMessageId, '108');
  assert.equal(state.dialogs['chat101596'].cursorMessageId, '207');
  // Первые подтверждённые сообщения попадают в журнал в порядке фактической
  // доставки, остальные — при фиксации снимка диалога. Это множество без дублей.
  assert.deepEqual(
    [...state.dialogs['chat101596'].deliveredIds].sort(),
    ['201', '202', '203', '204', '205', '206', '207', '700'],
  );

  // Принудительная повторная инспекция без новых сообщений ничего не шлёт:
  // все id уже в deliveredIds, исходящие в курсоре.
  bitrix.setRow('501', { unread: true, unreadCount: 1 });
  bitrix.setRow('chat101596', { unread: false, unreadCount: 0 });
  bitrix.resetLogs();
  context.advance(15_001);
  const repeat = await context.tick();
  // 501 инспектируется из-за unread; у группы изменилась непрочитанность
  // в снимке списка, поэтому она один раз обновляет digest. Событий нет.
  assert.equal(repeat.summary.inspected, 2);
  assert.equal(repeat.summary.eventsCreated, 0);
  assert.equal(repeat.summary.eventsSent, 0);
  assert.equal(context.server.requests.length, 5);

  // Перезапуск: новый store и новый адаптер; приходит только следующее новое.
  const restartedRows = structuredClone(bitrix.rows).map((row) => ({
    ...row, unread: false, unreadCount: 0, selected: false,
  }));
  const restartedViews = structuredClone(bitrix.views);
  restartedViews.chat101596.messages.push(
    message('210', 'incoming', 'Ещё одно сообщение Ольги', { author: 'Ольга' }),
  );
  restartedRows.find((row) => row.id === 'chat101596').preview = 'Ещё одно сообщение Ольги';
  restartedRows.find((row) => row.id === 'chat101596').unread = true;
  const restarted = new FakeBitrix({ rows: restartedRows, views: restartedViews });
  context.adapter = restarted.adapter;
  context.advance(15_000);
  const afterRestart = await context.tick();
  assert.equal(afterRestart.summary.eventsCreated, 1);
  assert.equal(afterRestart.summary.eventsSent, 1);
  assert.deepEqual(context.server.requests.at(-1).body, {
    kind: 'group_message',
    dedupeKey: 'bitrix24:message:chat101596:210',
    dialogId: 'chat101596',
    messageId: '210',
    sender: 'Ольга',
    chatTitle: 'Бригада',
    text: 'Ещё одно сообщение Ольги',
    chatUrl: 'https://portal.bitrix24.ru/online/?IM_DIALOG=chat101596',
  });
});

test('сбой ingest: 503 сохраняет pending и курсор; после перезапуска тот же dedupeKey уходит и получает 201', async (t) => {
  let calls = 0;
  const serverHandler = (req, res) => {
    calls += 1;
    if (calls === 1) return respondJson(503, { error: 'temporarily unavailable, do not leak' })(req, res);
    return respondJson(201, { ok: true })(req, res);
  };
  const bitrix = new FakeBitrix({
    rows: [personalRow('501', 'Иван', { preview: 'Старое' })],
    views: {
      501: personalView('501', 'Иван', [message('100', 'incoming', 'Старое входящее')]),
    },
  });
  const context = await attachClient(await setup(t, { bitrix, serverHandler }));
  await context.tick();
  assert.equal(calls, 0);
  bitrix.addMessage('501', message('101', 'incoming', 'Новое после сбоя'));
  bitrix.setRow('501', { unread: true, unreadCount: 1, preview: 'Новое после сбоя' });
  const baselineDigest = context.store().load().dialogs['501'].recentDigest;
  context.advance(15_000);

  const failed = await context.tick();
  assert.equal(failed.retry, true);
  assert.equal(failed.retryCode, 'INGEST_HTTP_RETRYABLE');
  assert.equal(failed.summary.eventsCreated, 1);
  assert.equal(failed.summary.eventsSent, 0);
  assert.equal(failed.summary.pendingRemaining, 1);
  assert.equal(failed.summary.errors, 1);
  assert.deepEqual(failed.summary.errorCodes, { INGEST_HTTP_RETRYABLE: 1 });
  assert.equal(calls, 1);
  const firstBody = context.server.requests[0].body;
  assert.equal(firstBody.messageId, '101');
  const afterFailure = context.store().load();
  assert.equal(afterFailure.dialogs['501'].cursorMessageId, '100');
  assert.equal(afterFailure.dialogs['501'].recentDigest, baselineDigest);
  assert.deepEqual(afterFailure.dialogs['501'].deliveredIds, ['100']);
  assert.equal(afterFailure.pending.length, 1);
  assert.equal(afterFailure.pending[0].event.dedupeKey, 'bitrix24:message:501:101');
  assert.equal(afterFailure.pending[0].attempts, 1);
  assert.equal(afterFailure.pending[0].lastErrorCode, 'INGEST_HTTP_RETRYABLE');
  assert.equal(afterFailure.pending[0].lastAttemptAt, new Date(T0 + 15_000).toISOString());
  // Durable outbox обязан хранить текст недоставленного события: иначе после
  // перезапуска его нечем дослать. В безопасной сводке тика текста нет.
  assert.equal(stateText(context).includes('Новое после сбоя'), true);
  assert.equal(JSON.stringify({ summary: failed.summary, retry: failed.retry, retryCode: failed.retryCode }).includes('Новое после сбоя'), false);
  assert.equal(stateText(context).includes('do not leak'), false);
  assert.equal(stateText(context).includes(context.config().ingestToken), false);

  // Перезапуск: новый адаптер и новый экземпляр store; на первом месте pending.
  context.advance(5_000);
  const restartedAdapter = new FakeBitrix({ rows: bitrix.rows, views: bitrix.views });
  context.adapter = restartedAdapter.adapter;
  const delivered = await context.tick();
  assert.equal(delivered.retry, false);
  assert.equal(delivered.summary.eventsSent, 1);
  assert.equal(delivered.summary.pendingRemaining, 0);
  assert.equal(delivered.summary.errors, 0);
  assert.equal(calls, 2);
  assert.equal(context.server.requests.length, 2);
  assert.deepEqual(context.server.requests[1].body, firstBody);
  const afterDelivery = context.store().load();
  assert.equal(afterDelivery.pending.length, 0);
  assert.equal(afterDelivery.dialogs['501'].cursorMessageId, '101');
  assert.deepEqual(afterDelivery.dialogs['501'].deliveredIds, ['100', '101']);
  // После досылки outbox тик дочитал «Недавние»: digest обновлён без повторного события.
  assert.equal(delivered.summary.eventsCreated, 0);
  assert.equal(delivered.summary.inspected, 1);
  assert.equal(afterDelivery.dialogs['501'].recentDigest, digestRecent(bitrix.row('501')));
  assert.deepEqual(restartedAdapter.openLog, ['501']);
});

test('недоступный мост и ответ 200 (дубль): сеть/сбой не теряет событие, 200 подтверждает и сдвигает курсор один раз', async (t) => {
  let calls = 0;
  const serverHandler = (req, res) => {
    calls += 1;
    if (calls === 1) {
      req.socket.destroy();
      return;
    }
    return respondJson(200, { ok: true, deduplicated: true, secret: 'body must not leak' })(req, res);
  };
  const bitrix = new FakeBitrix({
    rows: [personalRow('501', 'Иван', { preview: 'Старое' })],
    views: {
      501: personalView('501', 'Иван', [message('100', 'incoming', 'Старое входящее')]),
    },
  });
  const context = await attachClient(await setup(t, { bitrix, serverHandler }));
  await context.tick();
  bitrix.setView('501', {
    messages: [
      message('100', 'incoming', 'Старое входящее'),
      message('101', 'incoming', 'Сообщение при обрыве сети'),
    ],
  });
  bitrix.setRow('501', { unread: true, unreadCount: 1, preview: 'Сообщение при обрыве сети' });
  context.advance(15_000);

  const lost = await context.tick();
  assert.equal(lost.retry, true);
  assert.equal(lost.retryCode, 'INGEST_UNAVAILABLE');
  assert.equal(lost.summary.eventsCreated, 1);
  assert.equal(lost.summary.eventsSent, 0);
  assert.equal(lost.summary.pendingRemaining, 1);
  assert.equal(lost.summary.errors, 1);
  assert.deepEqual(lost.summary.errorCodes, { INGEST_UNAVAILABLE: 1 });
  const retained = context.store().load();
  assert.equal(retained.dialogs['501'].cursorMessageId, '100');
  assert.equal(retained.pending.length, 1);
  assert.equal(retained.pending[0].lastErrorCode, 'INGEST_UNAVAILABLE');
  assert.equal(JSON.stringify(lost).includes('body must not leak'), false);

  context.advance(5_000);
  const duplicate = await context.tick();
  assert.equal(duplicate.retry, false);
  assert.equal(duplicate.summary.eventsSent, 0);
  assert.equal(duplicate.summary.eventsCreated, 0);
  assert.equal(duplicate.summary.duplicates, 1);
  assert.equal(duplicate.summary.pendingRemaining, 0);
  assert.equal(duplicate.summary.errors, 0);
  assert.equal(calls, 2);
  assert.equal(context.server.requests.length, 2);
  assert.equal(
    context.server.requests[0].body.dedupeKey,
    context.server.requests[1].body.dedupeKey,
  );
  const state = context.store().load();
  assert.equal(state.pending.length, 0);
  assert.equal(state.dialogs['501'].cursorMessageId, '101');
  assert.deepEqual(state.dialogs['501'].deliveredIds, ['100', '101']);
  assert.equal(state.dialogs['501'].recentDigest, digestRecent(bitrix.row('501')));
  assert.equal(JSON.stringify(duplicate).includes('secret'), false);
});

test('FIFO outbox: 201 для первого, 503 для второго; первый подтверждён и не дублируется, третий ждёт', async (t) => {
  let calls = 0;
  const serverHandler = (req, res) => {
    calls += 1;
    if (calls === 2) return respondJson(503, { error: 'retry later' })(req, res);
    return respondJson(201, { ok: true })(req, res);
  };
  const bitrix = new FakeBitrix({
    rows: [personalRow('501', 'Иван', { preview: 'Старое' })],
    views: {
      501: personalView('501', 'Иван', [message('900', 'incoming', 'Старое входящее')]),
    },
  });
  const context = await attachClient(await setup(t, { bitrix, serverHandler }));
  await context.tick();
  bitrix.setView('501', {
    messages: [
      message('900', 'incoming', 'Старое входящее'),
      message('901', 'incoming', 'Первое новое'),
      message('902', 'incoming', 'Второе новое'),
      message('903', 'incoming', 'Третье новое'),
    ],
  });
  bitrix.setRow('501', { unread: true, unreadCount: 3, preview: 'Третье новое' });
  context.advance(15_000);

  const partial = await context.tick();
  assert.equal(partial.retry, true);
  assert.equal(partial.summary.eventsCreated, 3);
  assert.equal(partial.summary.eventsSent, 1);
  assert.equal(partial.summary.pendingRemaining, 2);
  assert.equal(partial.summary.errors, 1);
  assert.equal(calls, 2);
  assert.deepEqual(context.server.requests.map((request) => request.body.messageId), ['901', '902']);
  const state = context.store().load();
  assert.deepEqual(state.pending.map((entry) => entry.event.messageId), ['902', '903']);
  assert.equal(state.pending[0].attempts, 1);
  assert.equal(state.pending[0].lastErrorCode, 'INGEST_HTTP_RETRYABLE');
  assert.equal(state.pending[1].attempts, 0);
  assert.equal(state.pending[1].lastErrorCode, null);
  assert.equal(state.dialogs['501'].cursorMessageId, '901');
  assert.deepEqual(state.dialogs['501'].deliveredIds, ['900', '901']);
  assert.notEqual(state.dialogs['501'].recentDigest, digestRecent(bitrix.row('501')));

  context.advance(5_000);
  const resumed = await context.tick();
  assert.equal(resumed.retry, false);
  assert.equal(resumed.summary.eventsCreated, 0);
  assert.equal(resumed.summary.eventsSent, 2);
  assert.equal(resumed.summary.pendingRemaining, 0);
  assert.equal(resumed.summary.errors, 0);
  assert.equal(context.server.requests.length, 4);
  assert.deepEqual(
    context.server.requests.map((request) => request.body.messageId),
    ['901', '902', '902', '903'],
  );
  assert.equal(
    context.server.requests[1].body.dedupeKey,
    context.server.requests[2].body.dedupeKey,
  );
  assert.equal(new Set(context.server.requests.map((request) => request.body.dedupeKey)).size, 3);
  const finalState = context.store().load();
  assert.equal(finalState.pending.length, 0);
  assert.equal(finalState.dialogs['501'].cursorMessageId, '903');
  assert.deepEqual(finalState.dialogs['501'].deliveredIds, ['900', '901', '902', '903']);
  assert.equal(finalState.dialogs['501'].recentDigest, digestRecent(bitrix.row('501')));
  assert.equal(resumed.summary.inspected, 1);
});

test('401/422: постоянная ошибка не теряет pending и не двигает курсор', async (t) => {
  let status = 401;
  const serverHandler = (req, res) => respondJson(status, { error: 'denied' })(req, res);
  const bitrix = new FakeBitrix({
    rows: [personalRow('501', 'Иван', { preview: 'Старое' })],
    views: {
      501: personalView('501', 'Иван', [message('100', 'incoming', 'Старое входящее')]),
    },
  });
  const context = await attachClient(await setup(t, { bitrix, serverHandler }));
  await context.tick();
  bitrix.setView('501', {
    messages: [
      message('100', 'incoming', 'Старое входящее'),
      message('101', 'incoming', 'Ждёт исправления токена'),
    ],
  });
  bitrix.setRow('501', { unread: true, unreadCount: 1, preview: 'Ждёт исправления токена' });
  context.advance(15_000);

  const denied = await context.tick();
  assert.equal(denied.retry, true);
  assert.equal(denied.retryCode, 'INGEST_UNAUTHORIZED');
  assert.equal(denied.summary.eventsCreated, 1);
  assert.equal(denied.summary.eventsSent, 0);
  assert.equal(denied.summary.pendingRemaining, 1);
  assert.equal(denied.summary.errors, 1);
  let state = context.store().load();
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].lastErrorCode, 'INGEST_UNAUTHORIZED');
  assert.equal(state.pending[0].attempts, 1);
  assert.equal(state.dialogs['501'].cursorMessageId, '100');

  status = 422;
  context.advance(5_000);
  const rejected = await context.tick();
  assert.equal(rejected.retry, true);
  assert.equal(rejected.retryCode, 'INGEST_REJECTED');
  assert.equal(rejected.summary.eventsCreated, 0);
  assert.equal(rejected.summary.eventsSent, 0);
  assert.equal(rejected.summary.pendingRemaining, 1);
  state = context.store().load();
  assert.equal(state.pending[0].lastErrorCode, 'INGEST_REJECTED');
  assert.equal(state.pending[0].attempts, 2);
  assert.equal(state.dialogs['501'].cursorMessageId, '100');
  assert.equal(context.server.requests.length, 2);
  assert.equal(context.server.requests[0].body.dedupeKey, context.server.requests[1].body.dedupeKey);
});

test('плановый аудит: ограниченная порция, честная ротация по lastAuditAt и выключение при auditBatchSize=0', async (t) => {
  const rows = [
    personalRow('501', 'Первый', { preview: 'один' }),
    personalRow('502', 'Второй', { preview: 'два' }),
    personalRow('503', 'Третий', { preview: 'три' }),
  ];
  const views = {
    501: personalView('501', 'Первый', [message('100', 'incoming', 'один')]),
    502: personalView('502', 'Второй', [message('200', 'incoming', 'два')]),
    503: personalView('503', 'Третий', [message('300', 'incoming', 'три')]),
  };
  const bitrix = new FakeBitrix({ rows, views });
  const context = await attachClient(
    await setup(t, { bitrix, config: { auditIntervalMs: 1_000, auditBatchSize: 1 } }),
  );
  const baseline = await context.tick();
  assert.equal(baseline.summary.baselined, 3);
  bitrix.resetLogs();
  const opened = [];
  for (let i = 0; i < 4; i += 1) {
    context.advance(15_001);
    const result = await context.tick();
    assert.equal(result.summary.urgentCandidates, 0);
    assert.equal(result.summary.auditCandidates, 1);
    assert.equal(result.summary.inspected, 1);
    assert.equal(result.summary.eventsCreated, 0);
    opened.push(...bitrix.openLog.splice(0));
  }
  assert.deepEqual(opened, ['501', '502', '503', '501']);
  assert.equal(context.server.requests.length, 0);

  const state = context.store().load();
  assert.equal(state.dialogs['501'].lastAuditAt, new Date(T0 + 4 * 15_001).toISOString());
  assert.equal(state.dialogs['502'].lastAuditAt, new Date(T0 + 2 * 15_001).toISOString());
  assert.equal(state.dialogs['503'].lastAuditAt, new Date(T0 + 3 * 15_001).toISOString());

  // Порция 0 отключает плановое открытие; быстрые триггеры продолжат работать.
  context.advance(15_001);
  const disabled = await context.tick({ auditBatchSize: 0 });
  assert.equal(disabled.retry, false);
  assert.equal(disabled.summary.auditCandidates, 0);
  assert.equal(disabled.summary.inspected, 0);
  assert.deepEqual(bitrix.openLog, []);
});

test('выбор пользователя: одноразовый триггер на переключение, без повторного открытия на каждом тике', async (t) => {
  const bitrix = new FakeBitrix({
    rows: [personalRow('501', 'Иван', { preview: 'Старое' })],
    views: {
      501: personalView('501', 'Иван', [message('100', 'incoming', 'Старое входящее')]),
    },
  });
  const context = await attachClient(
    await setup(t, { bitrix, config: { auditIntervalMs: 900_000 } }),
  );
  const baseline = await context.tick();
  assert.equal(baseline.summary.baselined, 1);
  // Baseline открыл диалог, поэтому в Fake-списке строка стала выбранной.
  // Пользователь переключился на другую строку — снимаем выбор.
  bitrix.setRow('501', { selected: false });
  bitrix.resetLogs();

  context.advance(1_000);
  const reset = await context.tick();
  assert.equal(reset.summary.inspected, 0);
  assert.equal(context.store().load().dialogs['501'].selectedHandled, false);

  bitrix.setRow('501', { selected: true });
  context.advance(1_000);
  const selected = await context.tick();
  assert.equal(selected.summary.urgentCandidates, 1);
  assert.equal(selected.summary.inspected, 1);
  assert.deepEqual(bitrix.openLog, ['501']);
  assert.equal(context.store().load().dialogs['501'].selectedHandled, true);
  bitrix.resetLogs();

  context.advance(1_000);
  const sameStillSelected = await context.tick();
  assert.equal(sameStillSelected.summary.urgentCandidates, 0);
  assert.equal(sameStillSelected.summary.inspected, 0);

  bitrix.setRow('501', { selected: false });
  context.advance(1_000);
  await context.tick();
  assert.equal(context.store().load().dialogs['501'].selectedHandled, false);

  bitrix.setRow('501', { selected: true });
  context.advance(1_000);
  const selectedAgain = await context.tick();
  assert.equal(selectedAgain.summary.inspected, 1);
  assert.deepEqual(bitrix.openLog, ['501']);
  assert.equal(context.server.requests.length, 0);
});

test('AI-боты и свой диалог: игнор по списку, по флагу после открытия и по selfDialogId; обычная группа не страдает', async (t) => {
  const bitrix = new FakeBitrix({
    rows: [
      personalRow('67302', 'Я', { preview: 'свой профиль', selected: true }),
      personalRow('900', 'Бот-помощник', { isBot: true, preview: 'ответ бота', unread: true, unreadCount: 1 }),
      groupRow('chat999', 'Бот-группа', { isBot: true, preview: 'групповой бот' }),
      groupRow('chat101596', 'Бригада', { preview: 'Старое группы' }),
      { ...personalRow('555', 'Не диалог', { preview: 'мусор' }), isPrivate: false },
      personalRow('800', 'AI-помощник', { preview: 'Старый ответ ИИ' }),
      personalRow('801', 'Новый AI', { preview: 'Старое' }),
    ],
    views: {
      67302: personalView('67302', 'Я', [message('10', 'incoming', 'Мне самому')]),
      900: personalView('900', 'Бот-помощник', [message('20', 'incoming', 'Старый ответ бота')]),
      chat999: groupView('chat999', 'Бот-группа', [message('30', 'incoming', 'Старое', { author: 'Бот' })]),
      555: personalView('555', 'Не диалог', [message('40', 'incoming', 'Не должно открываться')]),
      chat101596: groupView('chat101596', 'Бригада', [
        message('500', 'incoming', 'Старое группы', { author: 'Пётр' }),
      ]),
      800: personalView('800', 'AI-помощник', [message('600', 'incoming', 'Старый ответ ИИ')], {
        isBot: true,
      }),
      801: personalView('801', 'Новый AI', [message('700', 'incoming', 'Старое')]),
    },
  });
  const context = await attachClient(
    await setup(t, { bitrix, config: { selfDialogId: '67302', auditIntervalMs: 900_000 } }),
  );
  const baseline = await context.tick();
  assert.equal(baseline.retry, false);
  assert.equal(baseline.summary.recentCount, 7);
  assert.equal(baseline.summary.eligibleCount, 3);
  assert.equal(baseline.summary.baselined, 3);
  assert.equal(baseline.summary.ignoredBots, 3);
  assert.deepEqual(bitrix.openLog, ['chat101596', '800', '801']);
  assert.equal(context.store().load().dialogs['67302'], undefined);
  assert.equal(context.store().load().dialogs['555'], undefined);
  assert.equal(context.store().load().dialogs['900'], undefined);
  assert.equal(context.store().load().dialogs['800'].isBot, true);
  assert.equal(context.store().load().dialogs['801'].isBot, false);
  assert.equal(context.server.requests.length, 0);

  bitrix.addMessage('chat101596', message('501', 'incoming', 'Групповое сообщение', { author: 'Анна' }));
  bitrix.setRow('chat101596', { unread: true, unreadCount: 1, preview: 'Групповое сообщение' });
  bitrix.addMessage('800', message('601', 'incoming', 'Новый ответ ИИ'));
  bitrix.setRow('800', { unread: true, unreadCount: 1, preview: 'Новый ответ ИИ' });
  bitrix.setView('801', {
    isBot: true,
    title: 'Новый AI',
    messages: [
      message('700', 'incoming', 'Старое'),
      message('701', 'incoming', 'Сообщение, но это AI'),
    ],
  });
  bitrix.setRow('801', { unread: true, unreadCount: 1, preview: 'Сообщение, но это AI' });
  bitrix.resetLogs();
  context.advance(15_000);

  const result = await context.tick();
  assert.equal(result.retry, false);
  assert.equal(result.summary.eligibleCount, 3);
  assert.equal(result.summary.inspected, 2);
  assert.equal(result.summary.eventsCreated, 1);
  assert.equal(result.summary.eventsSent, 1);
  assert.equal(result.summary.ignoredBots, 4);
  assert.deepEqual(bitrix.openLog, ['chat101596', '801']);
  assert.equal(context.server.requests.length, 1);
  assert.equal(context.server.requests[0].body.kind, 'group_message');
  assert.equal(context.server.requests[0].body.messageId, '501');
  assert.equal(context.server.requests[0].body.sender, 'Анна');
  const state = context.store().load();
  assert.equal(state.dialogs['801'].isBot, true);
  assert.equal(state.dialogs['801'].cursorMessageId, '701');
  assert.equal(state.dialogs['chat101596'].cursorMessageId, '501');
  assert.equal(state.dialogs['800'].cursorMessageId, '600');

  // На следующем тике включённый ранее AI-диалог больше не открывается.
  bitrix.resetLogs();
  context.advance(15_000);
  const next = await context.tick();
  assert.equal(next.summary.inspected, 1);
  assert.equal(next.summary.eventsCreated, 0);
  assert.deepEqual(bitrix.openLog, ['chat101596']);
  assert.equal(context.server.requests.length, 1);
});

test('ошибка чтения/открытия при инспекции и baseline: без потери, без сдвига курсора, повтор на следующем тике', async (t) => {
  const bitrix = new FakeBitrix({
    rows: [
      personalRow('501', 'Иван', { preview: 'Старое' }),
      personalRow('502', 'Пётр', { preview: 'Ещё не открывался' }),
    ],
    views: {
      501: personalView('501', 'Иван', [message('100', 'incoming', 'Старое входящее')]),
      502: personalView('502', 'Пётр', [message('200', 'incoming', 'Старое у Петра')]),
    },
  });
  const context = await attachClient(await setup(t, { bitrix }));
  bitrix.openErrors.set('502', new IntakeError('DIALOG_NOT_FOUND', 'Диалог не найден в списке недавних'));
  context.advance(0);
  // Адаптер для портала: первая строка открывается, вторая падает на baseline.
  // Подменяем только порядок: 502 первым, чтобы ошибка baseline не смешивалась
  // с инспекцией 501 на том же тике.
  assert.equal(context.adapter.openDialog instanceof Function, true);
  const openOriginal = context.adapter.openDialog;
  context.adapter.openDialog = async (id) => {
    if (id === '502' && bitrix.openErrors.has('502')) {
      bitrix.openLog.push(id);
      throw bitrix.openErrors.get('502');
    }
    return openOriginal(id);
  };
  const rows = bitrix.rows.splice(1, 1);
  bitrix.rows.unshift(rows[0]);
  const first = await context.tick();
  assert.equal(first.retry, true);
  assert.equal(first.retryCode, 'DIALOG_NOT_FOUND');
  assert.equal(first.summary.baselined, 1);
  assert.equal(first.summary.inspected, 0);
  assert.equal(first.summary.errors, 1);
  assert.deepEqual(first.summary.errorCodes, { DIALOG_NOT_FOUND: 1 });
  let state = context.store().load();
  assert.equal(state.dialogs['502'], undefined);
  assert.equal(state.dialogs['501'].initialized, true);
  assert.equal(state.dialogs['501'].cursorMessageId, '100');
  assert.equal(state.pending.length, 0);

  // Ошибка baseline исправлена — следующий тик инициализирует 502, уже без событий.
  bitrix.openErrors.delete('502');
  bitrix.resetLogs();
  context.advance(15_000);
  const recovered = await context.tick();
  assert.equal(recovered.retry, false);
  assert.equal(recovered.summary.baselined, 1);
  assert.equal(recovered.summary.eventsCreated, 0);
  assert.deepEqual(bitrix.openLog, ['502']);
  state = context.store().load();
  assert.equal(state.dialogs['502'].cursorMessageId, '200');
  assert.equal(context.server.requests.length, 0);

  // Новая входящая в 501, но чтение падает: курсор/digest/deliveredIds не меняются.
  bitrix.addMessage('501', message('101', 'incoming', 'Новое, но чтение сломалось'));
  bitrix.setRow('501', { unread: true, unreadCount: 1, preview: 'Новое, но чтение сломалось' });
  bitrix.readErrors.set('501', new IntakeError('DIALOG_READ_INVALID', 'Не удалось прочитать открытый диалог'));
  bitrix.resetLogs();
  context.advance(15_000);
  const readFailed = await context.tick();
  assert.equal(readFailed.retry, true);
  assert.equal(readFailed.retryCode, 'DIALOG_READ_INVALID');
  assert.equal(readFailed.summary.inspected, 1);
  assert.equal(readFailed.summary.eventsCreated, 0);
  assert.equal(readFailed.summary.pendingRemaining, 0);
  assert.equal(context.server.requests.length, 0);
  state = context.store().load();
  assert.equal(state.dialogs['501'].cursorMessageId, '100');
  assert.deepEqual(state.dialogs['501'].deliveredIds, ['100']);
  assert.notEqual(state.dialogs['501'].recentDigest, digestRecent(bitrix.row('501')));
  assert.equal(state.pending.length, 0);

  bitrix.readErrors.delete('501');
  // После неудачного openDialog строку 501 мог выбрать пользователь; снимаем
  // флаг выбора, чтобы триггер был только по unread/digest.
  bitrix.setRow('501', { selected: false });
  context.advance(15_000);
  const readRecovered = await context.tick();
  assert.equal(readRecovered.retry, false);
  assert.equal(readRecovered.summary.eventsCreated, 1);
  assert.equal(readRecovered.summary.eventsSent, 1);
  assert.equal(context.server.requests.length, 1);
  assert.equal(context.server.requests[0].body.messageId, '101');
  state = context.store().load();
  assert.equal(state.dialogs['501'].cursorMessageId, '101');
  assert.equal(state.dialogs['501'].recentDigest, digestRecent(bitrix.row('501')));
});

test('несовпадение открытого диалога (DIALOG_MISMATCH) отклоняется до уведомлений и курсора', async (t) => {
  const bitrix = new FakeBitrix({
    rows: [personalRow('501', 'Иван', { preview: 'Старое' })],
    views: {
      501: personalView('999', 'Чужой диалог', [message('900', 'incoming', 'Чужое сообщение')]),
    },
  });
  const context = await attachClient(await setup(t, { bitrix }));
  context.advance(0);
  const result = await context.tick();
  assert.equal(result.retry, true);
  assert.equal(result.retryCode, 'DIALOG_MISMATCH');
  assert.equal(result.summary.baselined, 0);
  assert.equal(result.summary.errors, 1);
  assert.equal(context.server.requests.length, 0);
  const state = context.store().load();
  assert.equal(state.dialogs['501'], undefined);
  assert.equal(state.pending.length, 0);
});

test('курсоры и выбор кандидатов: якорь, числовой fallback, deliveredIds и digest', () => {
  const incoming = (id, text = id) => message(id, 'incoming', text);
  const outgoing = (id) => message(id, 'outgoing', id);
  const dialog = { cursorMessageId: 'm2', cursorNumeric: '2', deliveredIds: ['m1', 'm2', 'm4'] };
  const list = [
    incoming('m1'), incoming('m2'), outgoing('m3'), incoming('m4'), incoming('m5'), incoming('m6'),
  ];
  assert.deepEqual(selectNewIncomingMessages(list, dialog).map((item) => item.id), ['m5', 'm6']);

  // Якорь вытеснен из виртуального списка, но есть numeric max: только id > 20.
  const virtualized = [
    incoming('10'), incoming('15'),
    { ...incoming('21'), text: '' }, // пустое тоже кандидат: фильтр текста ниже по конвейеру
    outgoing('22'), incoming('23'),
  ];
  assert.deepEqual(
    selectNewIncomingMessages(virtualized, {
      cursorMessageId: 'm2', cursorNumeric: '20', deliveredIds: ['15', '23'],
    }).map((item) => item.id),
    ['21'],
  );

  // Ни якоря, ни numeric: только ещё не виденные входящие.
  assert.deepEqual(
    selectNewIncomingMessages(
      [incoming('a'), outgoing('b'), incoming('c'), incoming('d')],
      { cursorMessageId: null, cursorNumeric: null, deliveredIds: ['c'] },
    ).map((item) => item.id),
    ['a', 'd'],
  );
  // Нет курсора вовсе (вызывающий обычно делает baseline, но чистая функция безопасна).
  assert.deepEqual(
    selectNewIncomingMessages(list, { deliveredIds: ['m1'] }).map((item) => item.id),
    ['m2', 'm4', 'm5', 'm6'],
  );
  assert.deepEqual(selectNewIncomingMessages(null, dialog), []);
  assert.deepEqual(selectNewIncomingMessages(list, null).map((item) => item.id), [
    'm1', 'm2', 'm4', 'm5', 'm6',
  ]);

  const cursor = { cursorMessageId: 'm2', cursorNumeric: '2' };
  advanceCursorToMessageId(cursor, '017');
  assert.deepEqual(cursor, { cursorMessageId: '017', cursorNumeric: '17' });
  advanceCursorToMessageId(cursor, 'm-next');
  assert.deepEqual(cursor, { cursorMessageId: 'm-next', cursorNumeric: '17' });
  advanceCursorToMessageId(cursor, null);
  advanceCursorToMessageId(cursor, '');
  assert.deepEqual(cursor, { cursorMessageId: 'm-next', cursorNumeric: '17' });

  const base = personalRow('501', 'Иван', { preview: 'Привет', unread: false, unreadCount: 0, lastActivity: '10:00' });
  const digest = digestRecent(base);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, digestRecent({ ...base }));
  for (const [patch, expectedDifferent] of [
    [{ name: 'Иван2' }, true],
    [{ preview: 'Привет!' }, true],
    [{ unread: true }, true],
    [{ unreadCount: 2 }, true],
    [{ lastActivity: '10:01' }, true],
    [{ selected: true }, false],
    [{ muted: true }, false],
    [{ pinned: true }, false],
    [{ isGroup: true }, false],
  ]) {
    assert.equal(digestRecent({ ...base, ...patch }) !== digest, expectedDifferent, JSON.stringify(patch));
  }
  assert.match(digestRecent({}), /^[0-9a-f]{64}$/);
});
