import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildRentalEvent } from '../src/events.js';
import { QueuePoller } from '../src/queue-poller.js';
import { EventStore } from '../src/store.js';
import { captureLogger, delay, makeTempDir } from './helpers.js';

// Минимальная копия структуры tasks из queue-contract.md: только синтетические
// строки, тесты не импортируют и тем более не изменяют chat-intake.
const CREATE_TASKS = `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    schema_version INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL DEFAULT 'cabin_rental_request'
      CHECK (kind = 'cabin_rental_request'),
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    requirements_json TEXT NOT NULL,
    uncertainties_json TEXT NOT NULL DEFAULT '[]',
    evidence_json TEXT NOT NULL DEFAULT '{}',
    source_channel TEXT NOT NULL DEFAULT 'bitrix24_chat'
      CHECK (source_channel = 'bitrix24_chat'),
    source_dialog_id TEXT,
    source_dialog_name TEXT,
    source_message_ids_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL DEFAULT 'chat-intake-v1',
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_tasks_status_created ON tasks(status, created_at, id);
`;

function taskId(sequence) {
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

function taskRow(sequence, overrides = {}) {
  return {
    id: taskId(sequence),
    idempotency_key: `synthetic-task-key-${sequence}`,
    title: `Синтетическая заявка ${sequence}`,
    brief: `Синтетическое описание аренды ${sequence}`,
    requirements_json: JSON.stringify({ cabins: sequence, synthetic: true }),
    status: 'pending_approval',
    source_dialog_id: `synthetic-dialog-${sequence}`,
    source_dialog_name: `Синтетический диалог ${sequence}`,
    created_at: `2026-12-21T10:00:${String(sequence).padStart(2, '0')}.000Z`,
    ...overrides,
  };
}

function createQueueDb(path, { wal = false } = {}) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (wal) db.exec('PRAGMA journal_mode = WAL;');
    db.exec(CREATE_TASKS);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function addTask(db, row) {
  db.prepare(`
    INSERT INTO tasks (
      id, idempotency_key, schema_version, kind, title, brief,
      requirements_json, uncertainties_json, evidence_json, source_channel,
      source_dialog_id, source_dialog_name, source_message_ids_json,
      created_by, status, created_at, updated_at
    ) VALUES (?, ?, 1, 'cabin_rental_request', ?, ?, ?, '[]', '{}', 'bitrix24_chat',
      ?, ?, '[]', 'chat-intake-v1', ?, ?, ?)
  `).run(
    row.id,
    row.idempotency_key,
    row.title,
    row.brief,
    row.requirements_json,
    row.source_dialog_id,
    row.source_dialog_name,
    row.status,
    row.created_at,
    row.created_at,
  );
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function tablesOf(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  } finally {
    db.close();
  }
}

function makeRig(t, { queuePath, intervalMs = 20, logger = null } = {}) {
  const dir = makeTempDir(t);
  const store = new EventStore(join(dir, 'events.sqlite3'));
  const ingestCalls = [];
  const poller = new QueuePoller({
    queueDb: queuePath ?? join(dir, 'queue.sqlite3'),
    intervalMs,
    logger,
    ingest: (record) => {
      ingestCalls.push(record);
      return store.insertEvent(record);
    },
  });
  t.after(() => {
    poller.stop();
    store.close();
  });
  return { dir, store, poller, ingestCalls };
}

test('QueuePoller: проверка конструктора и отсутствие создания очереди', () => {
  const good = { queueDb: 'synthetic.sqlite3', intervalMs: 10, ingest: () => {} };
  assert.throws(() => new QueuePoller({ ...good, queueDb: '' }), TypeError);
  assert.throws(() => new QueuePoller({ ...good, queueDb: null }), TypeError);
  assert.throws(() => new QueuePoller({ ...good, queueDb: 42 }), TypeError);
  assert.throws(() => new QueuePoller({ ...good, intervalMs: 0 }), TypeError);
  assert.throws(() => new QueuePoller({ ...good, intervalMs: -1 }), TypeError);
  assert.throws(() => new QueuePoller({ ...good, intervalMs: 1.5 }), TypeError);
  assert.throws(() => new QueuePoller({ ...good, intervalMs: '10' }), TypeError);
  assert.throws(() => new QueuePoller({ ...good, ingest: null }), TypeError);
  assert.throws(() => new QueuePoller({ ...good, ingest: {} }), TypeError);
  const minimal = new QueuePoller(good);
  assert.equal(minimal.intervalMs, 10);
  minimal.stop();
});

test('QueuePoller: отсутствующая или временно недоступная очередь не роняет мост, не создаёт БД и восстанавливается', (t) => {
  const dir = makeTempDir(t);
  const missingPath = join(dir, 'synthetic-missing-queue.sqlite3');
  const logs = captureLogger();
  const { poller, store, ingestCalls } = makeRig(t, { queuePath: missingPath, logger: logs.logger });

  assert.deepEqual(poller.pollOnce(), { ok: false, scanned: 0, inserted: 0 });
  assert.equal(existsSync(missingPath), false);
  assert.equal(existsSync(`${missingPath}-wal`), false);
  assert.equal(existsSync(`${missingPath}-shm`), false);
  assert.equal(store.getLatestEventId(), 0);
  assert.equal(poller.consecutiveFailures, 1);
  assert.equal(logs.entries.length, 1);
  assert.equal(logs.entries[0].level, 'warn');
  assert.match(logs.entries[0].message, /QUEUE_MISSING/);
  assert.equal(logs.text().includes(missingPath), false);
  assert.equal(logs.text().includes(dir), false);

  // Пока очередь недоступна, повторные проходы не спамят журнал и не бросают.
  poller.pollOnce();
  poller.pollOnce();
  assert.equal(logs.entries.length, 1);
  assert.equal(poller.consecutiveFailures, 3);
  assert.equal(existsSync(missingPath), false);

  // Появился файл с другой схемой: ошибка чтения не раскрывает SQL/путь.
  const invalidPath = join(dir, 'synthetic-not-queue.sqlite3');
  const emptyDb = new DatabaseSync(invalidPath);
  emptyDb.exec('CREATE TABLE unrelated(id INTEGER PRIMARY KEY);');
  emptyDb.close();
  const invalidLogs = captureLogger();
  const invalidRig = makeRig(t, { queuePath: invalidPath, logger: invalidLogs.logger });
  assert.deepEqual(invalidRig.poller.pollOnce(), { ok: false, scanned: 0, inserted: 0 });
  assert.deepEqual(tablesOf(invalidPath), ['unrelated']);
  assert.equal(invalidLogs.entries.length, 1);
  assert.equal(invalidLogs.entries[0].level, 'warn');
  assert.equal(
    invalidLogs.entries[0].message,
    'Очередь задач недоступна (ERR_SQLITE_ERROR); мост продолжает работу и повторит опрос',
  );
  assert.equal(invalidLogs.text().includes('SELECT'), false);
  assert.equal(invalidLogs.text().includes('tasks'), false);
  assert.equal(invalidLogs.text().includes(invalidPath), false);
  assert.equal(invalidRig.store.getLatestEventId(), 0);

  // После появления корректной таблицы тот же poller восстанавливается.
  const queue = createQueueDb(missingPath);
  try {
    assert.deepEqual(poller.pollOnce(), { ok: true, scanned: 0, inserted: 0 });
    assert.equal(poller.consecutiveFailures, 0);
    assert.equal(logs.entries.length, 2);
    assert.equal(logs.entries[1].level, 'info');
    assert.match(logs.entries[1].message, /восстановлен/);
    addTask(queue, taskRow(1));
  } finally {
    queue.close();
  }
  const restored = poller.pollOnce();
  assert.equal(restored.ok, true);
  assert.equal(store.getLatestEventId(), 1);
  assert.equal(ingestCalls.length, 1);
  assert.equal(logs.entries.length, 2, 'успешные проходы не должны логироваться');
  assert.equal(logs.text().includes('Синтетическая заявка'), false);
  assert.equal(logs.text().includes('synthetic-dialog'), false);
});

test('QueuePoller: повреждённый файл очереди не изменяется, ошибка логируется только кодом', (t) => {
  const dir = makeTempDir(t);
  const queuePath = join(dir, 'corrupt-synthetic.sqlite3');
  const original = Buffer.from('SYNTHETIC-NOT-A-SQLITE-DATABASE-СЕКРЕТ-НЕ-ЛОГИРОВАТЬ', 'utf8');
  writeFileSync(queuePath, original);
  const beforeHash = sha256File(queuePath);
  const logs = captureLogger();
  const { poller, store } = makeRig(t, { queuePath, logger: logs.logger });

  assert.deepEqual(poller.pollOnce(), { ok: false, scanned: 0, inserted: 0 });
  assert.deepEqual(readFileSync(queuePath), original);
  assert.equal(sha256File(queuePath), beforeHash);
  assert.equal(existsSync(`${queuePath}-wal`), false);
  assert.equal(store.getLatestEventId(), 0);
  assert.equal(logs.entries.length, 1);
  assert.match(logs.entries[0].message, /^Очередь задач недоступна \([A-Z0-9_]+\); мост продолжает работу/);
  assert.equal(logs.text().includes('СЕКРЕТ'), false);
  assert.equal(logs.text().includes('SYNTHETIC'), false);
  assert.equal(logs.text().includes(queuePath), false);
  // Повтор не меняет файл и не добавляет записей в журнал.
  poller.pollOnce();
  assert.equal(logs.entries.length, 1);
  assert.equal(sha256File(queuePath), beforeHash);
});

test('QueuePoller: первый проход читает только pending_approval, порядок created_at/id, поля rental_task, не пишет в очередь', (t) => {
  const dir = makeTempDir(t);
  const queuePath = join(dir, 'synthetic-queue.sqlite3');
  const queue = createQueueDb(queuePath);
  const eventsDbPath = join(dir, 'synthetic-events.sqlite3');
  const logs = captureLogger();

  const early = taskRow(1, {
    title: '  Заголовок с краями и\nпереносом  ',
    brief: '  Описание заявки №1: домик у озера, синтетика.  ',
    requirements_json: JSON.stringify({ cabinType: 'Синтетическая бытовка', quantity: 2, nested: [true, null] }),
    created_at: '2026-12-21T09:00:00.000Z',
    source_dialog_id: 'dialog-alpha',
    source_dialog_name: 'Синтетический Диалог Альфа',
  });
  const late = taskRow(2, {
    title: 'Заявка №2 без имени диалога',
    brief: 'Описание №2',
    requirements_json: '{невалидный json',
    created_at: '2026-12-21T09:30:00+03:00',
    source_dialog_id: null,
    source_dialog_name: null,
  });
  const sameTimeA = taskRow(3, {
    title: 'Заявка №3-А',
    brief: 'Описание №3-А',
    requirements_json: JSON.stringify(['массив', 42, { ok: true }]),
    created_at: '2026-12-21T08:00:00.000Z',
    source_dialog_id: 'dialog-gamma',
    source_dialog_name: null,
  });
  const sameTimeB = taskRow(4, {
    title: 'Заявка №3-Б',
    brief: 'Описание №3-Б',
    requirements_json: JSON.stringify({ order: 'fourth' }),
    created_at: '2026-12-21T08:00:00.000Z',
    source_dialog_id: null,
    source_dialog_name: 'Диалог только с именем',
  });
  // Вставляем в порядке, отличном от сортировки SELECT, и добавляем все прочие статусы.
  addTask(queue, taskRow(50, { title: 'Утверждённая', status: 'approved', created_at: '2026-12-21T07:00:00.000Z', source_dialog_id: null }));
  addTask(queue, sameTimeB);
  addTask(queue, late);
  addTask(queue, taskRow(51, { title: 'Отклонённая', status: 'rejected', created_at: '2026-12-21T07:00:01.000Z', source_dialog_id: null }));
  addTask(queue, early);
  addTask(queue, sameTimeA);
  for (const status of ['in_progress', 'completed', 'failed', 'cancelled']) {
    addTask(queue, taskRow(60, {
      id: `synthetic-other-${status}`,
      idempotency_key: `synthetic-other-key-${status}`,
      title: `Статус ${status}`,
      status,
    }));
  }
  queue.close();

  const hashBefore = sha256File(queuePath);
  const store = new EventStore(eventsDbPath);
  t.after(() => store.close());
  const ingestCalls = [];
  const poller = new QueuePoller({
    queueDb: queuePath,
    intervalMs: 1000,
    logger: logs.logger,
    ingest: (record) => {
      ingestCalls.push(record);
      return store.insertEvent(record);
    },
  });
  t.after(() => poller.stop());

  const before = Date.now();
  const result = poller.pollOnce();
  const after = Date.now();
  assert.deepEqual(result, { ok: true, scanned: 8, inserted: 8 });
  assert.equal(ingestCalls.length, 8);
  assert.equal(store.getLatestEventId(), 8);
  assert.equal(sha256File(queuePath), hashBefore, 'опрос обязан быть строго read-only');
  assert.equal(existsSync(`${queuePath}-wal`), false, 'poller не переключает журнал очереди в WAL');
  assert.equal(logs.entries.length, 0);

  const events = store.getEventsAfter(0, 200);
  assert.deepEqual(events.map((event) => event.id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(events.map((event) => event.data.taskId), [
    taskId(3), taskId(4), taskId(1), taskId(2),
    'synthetic-other-cancelled', 'synthetic-other-completed',
    'synthetic-other-failed', 'synthetic-other-in_progress',
  ]);
  assert.deepEqual(ingestCalls.map((record) => record.dedupeKey), [
    `rental_task:${taskId(3)}:created`,
    `rental_task:${taskId(4)}:created`,
    `rental_task:${taskId(1)}:created`,
    `rental_task:${taskId(2)}:created`,
    ...['cancelled', 'completed', 'failed', 'in_progress'].map((status) =>
      `rental_task:synthetic-other-${status}:revision:${status}:2026-12-21T10:00:60.000Z::none:`),
  ]);
  for (const [index, event] of events.entries()) {
    assert.deepEqual(Object.keys(event), ['id', 'kind', 'createdAt', 'receivedAt', 'title', 'body', 'sender', 'chatTitle', 'chatUrl', 'data']);
    assert.equal(event.id, index + 1);
    assert.equal(event.kind, 'rental_task');
    assert.equal(event.sender, null);
    assert.equal(event.chatTitle, null);
    assert.equal(event.chatUrl, null);
    assert.equal(new Date(event.receivedAt).toISOString(), event.receivedAt);
    assert.ok(Date.parse(event.receivedAt) >= before - 1000 && Date.parse(event.receivedAt) <= after + 1000);
    assert.equal(event.title, ingestCalls[index].title);
    assert.equal(event.body, ingestCalls[index].body);
  }
  assert.deepEqual(ingestCalls[0], {
    dedupeKey: `rental_task:${taskId(3)}:created`,
    kind: 'rental_task',
    createdAt: '2026-12-21T08:00:00.000Z',
    receivedAt: ingestCalls[0].receivedAt,
    title: 'Заявка №3-А',
    body: 'Описание №3-А',
    sender: null,
    chatTitle: null,
    chatUrl: null,
    data: {
      taskId: taskId(3),
      status: 'pending_approval',
      requirements: ['массив', 42, { ok: true }],
      sourceDialogId: 'dialog-gamma',
    },
  });
  assert.deepEqual(ingestCalls[1].data, {
    taskId: taskId(4),
    status: 'pending_approval',
    requirements: { order: 'fourth' },
    sourceDialogName: 'Диалог только с именем',
  });
  // Очередь уже нормализует title/brief, поэтому мост не обрезает строки задач.
  assert.equal(ingestCalls[2].title, early.title);
  assert.equal(ingestCalls[2].body, early.brief);
  assert.equal(ingestCalls[2].createdAt, '2026-12-21T09:00:00.000Z');
  assert.deepEqual(ingestCalls[2].data, {
    taskId: taskId(1),
    status: 'pending_approval',
    requirements: { cabinType: 'Синтетическая бытовка', quantity: 2, nested: [true, null] },
    sourceDialogId: 'dialog-alpha',
    sourceDialogName: 'Синтетический Диалог Альфа',
  });
  assert.equal(ingestCalls[3].createdAt, '2026-12-21T06:30:00.000Z');
  assert.deepEqual(ingestCalls[3].data, {
    taskId: taskId(2),
    status: 'pending_approval',
    requirements: '{невалидный json',
  });

  // Повторный проход: задачи уже в журнале, события и id не меняются.
  assert.deepEqual(poller.pollOnce(), { ok: true, scanned: 8, inserted: 0 });
  assert.equal(store.getLatestEventId(), 8);
  assert.equal(store.getEventsAfter(0, 200).length, 8);
  assert.equal(sha256File(queuePath), hashBefore);
});

test('QueuePoller: start сразу опрашивает, новые задачи приходят по таймеру, смена статуса/удаление не отзывают событие', async (t) => {
  const dir = makeTempDir(t);
  const queuePath = join(dir, 'synthetic-live-queue.sqlite3');
  const writer = createQueueDb(queuePath, { wal: true });
  t.after(() => {
    try {
      writer.close();
    } catch {
      // уже закрыт тестом
    }
  });
  addTask(writer, taskRow(1));

  const { store, poller, ingestCalls } = makeRig(t, { queuePath, intervalMs: 15 });
  poller.start();

  // EventStore синхронный, первый проход выполняется прямо внутри start().
  assert.equal(store.getLatestEventId(), 1);
  assert.equal(poller.running, true);
  assert.notEqual(poller.timer, null);
  poller.start(); // идемпотентно: второй таймер не создаётся и событие не дублируется
  assert.equal(store.getEventsAfter(0, 200).length, 1);

  addTask(writer, taskRow(2, { created_at: '2026-12-21T10:10:00.000Z' }));
  await pollerWaitFor(() => store.getLatestEventId() >= 2, 'первая новая задача из WAL');
  assert.deepEqual(store.getEventsAfter(0, 200).map((event) => event.data.taskId), [taskId(1), taskId(2)]);

  // Уже созданное уведомление не переписывается: изменение статуса приходит
  // отдельной ревизией, а удаление строки не отзывает прежнюю карточку.
  const beforeUpdate = store.getEventsAfter(0, 200)[1];
  writer.prepare("UPDATE tasks SET status = 'approved', title = 'Изменённый заголовок' WHERE id = ?").run(taskId(2));
  await delay(55);
  assert.equal(store.getLatestEventId(), 3);
  assert.deepEqual(store.getEventsAfter(0, 200)[1], beforeUpdate);
  assert.equal(store.getEventsAfter(0, 200)[2].data.taskId, taskId(2));
  assert.equal(store.getEventsAfter(0, 200)[2].data.status, 'approved');
  assert.equal(store.getEventsAfter(0, 200)[2].title, 'Изменённый заголовок');
  writer.prepare('DELETE FROM tasks WHERE id = ?').run(taskId(1));
  await delay(55);
  assert.equal(store.getLatestEventId(), 3);

  addTask(writer, taskRow(3, { created_at: '2026-12-21T10:20:00.000Z' }));
  await pollerWaitFor(() => store.getLatestEventId() >= 4, 'вторая новая задача');
  assert.equal(store.getEventsAfter(0, 200)[3].data.taskId, taskId(3));
  // Повторные опросы снова предлагают уже известные pending-задачи ingest-хуку,
  // но журнал и live-рассылка дедуплицируют их: новых Event нет.
  assert.ok(ingestCalls.length > 3);

  poller.stop();
  poller.stop();
  assert.equal(poller.running, false);
  assert.equal(poller.timer, null);
  const countAfterStop = store.getEventsAfter(0, 200).length;
  addTask(writer, taskRow(4, { created_at: '2026-12-21T10:30:00.000Z' }));
  await delay(70);
  assert.equal(store.getEventsAfter(0, 200).length, countAfterStop);
  assert.equal(store.getLatestEventId(), 4);

  // Явный pollOnce после stop продолжает работать как обычный синхронный вызов.
  assert.deepEqual(poller.pollOnce(), { ok: true, scanned: 3, inserted: 1 });
  assert.equal(store.getLatestEventId(), 5);
});

test('buildRentalEvent: терпимость к необязательным полям и времени', () => {
  const receivedAt = '2026-12-21T12:00:00.000Z';
  const minimal = buildRentalEvent(
    {
      id: 'synthetic-minimal',
      title: 'Заявка',
      brief: 'Кратко',
      requirements_json: null,
      status: 'pending_approval',
      created_at: 'не-дата',
    },
    { receivedAt },
  );
  assert.equal(minimal.createdAt, receivedAt);
  assert.equal(minimal.receivedAt, receivedAt);
  assert.deepEqual(minimal.data, { taskId: 'synthetic-minimal', status: 'pending_approval', requirements: null });
  assert.equal(minimal.dedupeKey, 'rental_task:synthetic-minimal:created');

  const fallback = buildRentalEvent(
    { id: 'synthetic-fallback', title: undefined, brief: null, requirements_json: 42, status: 'pending_approval', created_at: null },
    { receivedAt: '2026-12-21T12:34:56.000Z' },
  );
  assert.equal(fallback.title, '');
  assert.equal(fallback.body, '');
  assert.equal(fallback.createdAt, '2026-12-21T12:34:56.000Z');
  assert.equal(fallback.data.requirements, 42);
  assert.equal('sourceDialogId' in fallback.data, false);
  assert.equal('sourceDialogName' in fallback.data, false);
});

async function pollerWaitFor(predicate, label, timeout = 2500) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Таймаут ожидания: ${label}`);
    await delay(10);
  }
}
