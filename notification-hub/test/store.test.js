import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeChatEvent, buildRentalEvent } from '../src/events.js';
import {
  BUSY_TIMEOUT_MS,
  EventStore,
  SCHEMA_VERSION,
  StoreError,
} from '../src/store.js';
import { makeTempDir, syntheticEvent } from './helpers.js';

const RECEIVED_AT = '2026-12-21T10:00:02.000Z';

function recordFrom(overrides = {}, receivedAt = RECEIVED_AT) {
  return normalizeChatEvent(syntheticEvent(overrides), { receivedAt });
}

function assertStoreError(code) {
  return (error) => {
    assert.ok(error instanceof StoreError, `ожидалась StoreError, получено ${error}`);
    assert.equal(error.code, code);
    return true;
  };
}

test('EventStore включает WAL, busy_timeout, foreign_keys и схему user_version=1', (t) => {
  const dir = makeTempDir(t);
  const dbPath = join(dir, 'nested', 'events.sqlite3');
  const store = new EventStore(dbPath);
  try {
    assert.equal(existsSync(dbPath), true);
    assert.equal(Number(store.db.prepare('PRAGMA busy_timeout').get().timeout), BUSY_TIMEOUT_MS);
    assert.equal(Number(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys), 1);
    assert.equal(String(store.db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
    assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.deepEqual(tables, ['events', 'meta']);
    const columns = store.db.prepare('PRAGMA table_info(events)').all().map((row) => row.name);
    for (const column of [
      'id',
      'dedupe_key',
      'kind',
      'created_at',
      'received_at',
      'title',
      'body',
      'sender',
      'chat_title',
      'chat_url',
      'data_json',
    ]) {
      assert.ok(columns.includes(column), `нет колонки ${column}`);
    }
    assert.match(store.serverId, /^[0-9a-f-]{36}$/i);
    const metaRows = store.db.prepare('SELECT key, value FROM meta').all().map((row) => ({ ...row }));
    assert.deepEqual(metaRows, [{ key: 'server_id', value: store.serverId }]);
  } finally {
    store.close();
  }
  store.close();
  assert.equal(existsSync(dbPath), true);
  assert.ok(readFileSync(dbPath).length > 0);
});

test('EventStore: вставка, дедупликация без изменения события и AUTOINCREMENT без повторного id', (t) => {
  const dir = makeTempDir(t);
  const store = new EventStore(join(dir, 'events.sqlite3'));
  t.after(() => store.close());

  const firstRecord = recordFrom(
    {
      dedupeKey: '  synthetic:dedupe:first  ',
      text: '  Первая строка\nвторая строка  ',
      extraField: { nested: ['значение', 7] },
    },
    '2026-12-21T10:00:02.000Z',
  );
  const first = store.insertEvent(firstRecord);
  assert.equal(first.duplicate, false);
  assert.equal(first.event.id, 1);
  assert.deepEqual(Object.keys(first.event), [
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
  assert.equal(first.event.body, 'Первая строка\nвторая строка');
  assert.equal(first.event.data.dialogId, firstRecord.data.dialogId);
  assert.deepEqual(first.event.data.extraField, { nested: ['значение', 7] });
  assert.equal('dedupeKey' in first.event, false);

  // Повтор с тем же ключом и другими полями не меняет журнал и не расходует id.
  const repeatedRecord = recordFrom(
    {
      dedupeKey: firstRecord.dedupeKey,
      sender: 'Другой Отправитель',
      text: 'Другой синтетический текст',
      chatUrl: 'https://example.invalid/other',
    },
    '2026-12-21T10:05:00.000Z',
  );
  const repeated = store.insertEvent(repeatedRecord);
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(repeated.event, first.event);
  assert.equal(store.getLatestEventId(), 1);
  assert.deepEqual(store.findByDedupeKey(firstRecord.dedupeKey), first.event);
  assert.equal(store.findByDedupeKey('synthetic:missing'), null);

  const second = store.insertEvent(recordFrom({ dedupeKey: 'synthetic:dedupe:second' }));
  assert.equal(second.duplicate, false);
  assert.equal(second.event.id, 2);
  const group = store.insertEvent(
    recordFrom({
      dedupeKey: 'synthetic:dedupe:group',
      kind: 'group_message',
      chatTitle: ' Синтетическая Группа ',
      text: 'Текст без имени автора',
      sender: 'Автор В Группе',
    }),
  );
  assert.equal(group.event.id, 3);
  assert.equal(group.event.kind, 'group_message');
  assert.equal(group.event.title, 'Синтетическая Группа');
  assert.equal(group.event.chatTitle, 'Синтетическая Группа');
  assert.equal(group.event.body, 'Текст без имени автора');
  assert.equal(group.event.sender, 'Автор В Группе');

  // Групповое событие другого вида с прежним dedupeKey тоже дедуплицируется.
  const crossKind = store.insertEvent(
    recordFrom({ dedupeKey: 'synthetic:dedupe:second', kind: 'group_message', chatTitle: 'Другая Группа' }),
  );
  assert.equal(crossKind.duplicate, true);
  assert.equal(crossKind.event.id, 2);
  assert.equal(crossKind.event.kind, 'personal_message');
  assert.equal(store.getLatestEventId(), 3);
  assert.equal(store.findByDedupeKey('synthetic:dedupe:second').body, second.event.body);
});

test('EventStore: rental_task сохраняет requirements как JSON или исходную строку и source-поля', (t) => {
  const dir = makeTempDir(t);
  const store = new EventStore(join(dir, 'events.sqlite3'));
  t.after(() => store.close());

  const valid = store.insertEvent(
    buildRentalEvent(
      {
        id: 'task-valid',
        title: 'Синтетическая задача аренды',
        brief: 'Описание потребности в аренде',
        requirements_json: '{"quantity":2,"options":["доставка","монтаж"]}',
        status: 'pending_approval',
        created_at: '2026-12-21T09:59:59.000Z',
        source_dialog_id: 'dialog-source-1',
        source_dialog_name: 'Синтетический Диалог',
      },
      { receivedAt: RECEIVED_AT },
    ),
  );
  assert.deepEqual(valid.event.data, {
    taskId: 'task-valid',
    status: 'pending_approval',
    requirements: { quantity: 2, options: ['доставка', 'монтаж'] },
    sourceDialogId: 'dialog-source-1',
    sourceDialogName: 'Синтетический Диалог',
  });
  assert.equal(valid.event.sender, null);
  assert.equal(valid.event.chatTitle, null);
  assert.equal(valid.event.chatUrl, null);
  assert.equal(valid.event.createdAt, '2026-12-21T09:59:59.000Z');

  const malformed = store.insertEvent(
    buildRentalEvent(
      {
        id: 'task-malformed-json',
        title: 'Другая Синтетическая Задача',
        brief: 'Другой синтетический запрос',
        requirements_json: '{not-json',
        status: 'pending_approval',
        created_at: 'не дата',
        source_dialog_id: null,
        source_dialog_name: null,
      },
      { receivedAt: RECEIVED_AT },
    ),
  );
  assert.deepEqual(malformed.event.data, {
    taskId: 'task-malformed-json',
    status: 'pending_approval',
    requirements: '{not-json',
  });
  assert.equal(malformed.event.createdAt, RECEIVED_AT);
  assert.equal('sourceDialogId' in malformed.event.data, false);
  assert.equal('sourceDialogName' in malformed.event.data, false);
});

test('EventStore: постраничное чтение по возрастанию id и валидация аргументов', (t) => {
  const dir = makeTempDir(t);
  const store = new EventStore(join(dir, 'events.sqlite3'));
  t.after(() => store.close());
  for (let index = 1; index <= 5; index += 1) {
    const inserted = store.insertEvent(
      recordFrom({ dedupeKey: `synthetic:page:${index}`, text: `Синтетическое сообщение ${index}` }),
    );
    assert.equal(inserted.event.id, index);
  }
  assert.deepEqual(store.getEventsAfter(0, 2).map((event) => event.id), [1, 2]);
  assert.deepEqual(store.getEventsAfter(2, 2).map((event) => event.id), [3, 4]);
  assert.deepEqual(store.getEventsAfter(4, 2).map((event) => event.id), [5]);
  assert.deepEqual(store.getEventsAfter(5, 100), []);
  assert.deepEqual(store.getEventsAfter(0).map((event) => event.id), [1, 2, 3, 4, 5]);
  assert.equal(store.getLatestEventId(), 5);

  for (const badAfter of [-1, 1.5, '1', null, undefined, NaN]) {
    assert.throws(() => store.getEventsAfter(badAfter, 1), assertStoreError('INVALID_ARGUMENT'));
  }
  for (const badLimit of [0, -1, 1.5, 1001, '1', null]) {
    assert.throws(() => store.getEventsAfter(0, badLimit), assertStoreError('INVALID_ARGUMENT'));
  }
});

test('EventStore: перезапуск сохраняет serverId, события, id продолжает расти; закрытый журнал недоступен', (t) => {
  const dir = makeTempDir(t);
  const dbPath = join(dir, 'events.sqlite3');
  const store = new EventStore(dbPath);
  const serverId = store.serverId;
  const first = store.insertEvent(recordFrom({ dedupeKey: 'synthetic:restart:1' }));
  const second = store.insertEvent(recordFrom({ dedupeKey: 'synthetic:restart:2' }));
  store.close();
  store.close();

  assert.throws(() => store.getLatestEventId(), assertStoreError('STORE_CLOSED'));
  assert.throws(
    () => store.insertEvent(recordFrom({ dedupeKey: 'synthetic:restart:closed' })),
    assertStoreError('STORE_CLOSED'),
  );

  const reopened = new EventStore(dbPath);
  t.after(() => reopened.close());
  assert.equal(reopened.serverId, serverId);
  assert.equal(reopened.getLatestEventId(), 2);
  assert.deepEqual(reopened.findByDedupeKey('synthetic:restart:1'), first.event);
  assert.deepEqual(reopened.findByDedupeKey('synthetic:restart:2'), second.event);
  assert.equal(reopened.insertEvent(recordFrom({ dedupeKey: 'synthetic:restart:1' })).duplicate, true);
  const third = reopened.insertEvent(recordFrom({ dedupeKey: 'synthetic:restart:3' }));
  assert.equal(third.event.id, 3);

  // Даже после удаления последней строки AUTOINCREMENT не переиспользует id.
  reopened.db.prepare('DELETE FROM events WHERE id = ?').run(3);
  const fourth = reopened.insertEvent(recordFrom({ dedupeKey: 'synthetic:restart:4' }));
  assert.equal(fourth.event.id, 4);
  assert.deepEqual(reopened.getEventsAfter(0).map((event) => event.id), [1, 2, 4]);
  assert.equal(reopened.getLatestEventId(), 4);
});

test('EventStore: несовместимые, будущие и повреждённые БД отклоняются без частичной миграции', (t) => {
  const dir = makeTempDir(t);

  const foreignPath = join(dir, 'foreign.sqlite3');
  let raw = new DatabaseSync(foreignPath);
  raw.exec('CREATE TABLE foreign_table (value TEXT); INSERT INTO foreign_table VALUES (\'private-marker\');');
  raw.close();
  assert.throws(() => new EventStore(foreignPath), assertStoreError('INVALID_SCHEMA'));
  raw = new DatabaseSync(foreignPath, { readOnly: true });
  assert.equal(Number(raw.prepare('PRAGMA user_version').get().user_version), 0);
  const tables = raw
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
  assert.deepEqual(tables, ['foreign_table']);
  assert.equal(raw.prepare('SELECT count(*) AS count FROM foreign_table').get().count, 1);
  raw.close();

  const futurePath = join(dir, 'future.sqlite3');
  raw = new DatabaseSync(futurePath);
  raw.exec('PRAGMA user_version = 2');
  raw.close();
  assert.throws(() => new EventStore(futurePath), assertStoreError('UNSUPPORTED_SCHEMA_VERSION'));

  const incompletePath = join(dir, 'incomplete.sqlite3');
  raw = new DatabaseSync(incompletePath);
  raw.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version = 1;');
  raw.close();
  assert.throws(() => new EventStore(incompletePath), assertStoreError('INVALID_SCHEMA'));

  const missingServerPath = join(dir, 'missing-server.sqlite3');
  const initialized = new EventStore(missingServerPath);
  initialized.close();
  raw = new DatabaseSync(missingServerPath);
  raw.exec('DELETE FROM meta');
  raw.close();
  assert.throws(() => new EventStore(missingServerPath), assertStoreError('INVALID_SCHEMA'));

  const corruptPath = join(dir, 'corrupt.sqlite3');
  writeFileSync(corruptPath, 'это не база данных: синтетический мусор', 'utf8');
  assert.throws(
    () => new EventStore(corruptPath),
    (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.code, 'STORE_OPEN_FAILED');
      assert.equal(error.message.includes('синтетический мусор'), false);
      return true;
    },
  );
  assert.throws(() => new EventStore(''), assertStoreError('INVALID_ARGUMENT'));
  assert.throws(() => new EventStore(null), assertStoreError('INVALID_ARGUMENT'));
});

test('EventStore: некорректная запись отклоняется до SQL и не расходует id', (t) => {
  const dir = makeTempDir(t);
  const store = new EventStore(join(dir, 'events.sqlite3'));
  t.after(() => store.close());
  const good = recordFrom({ dedupeKey: 'synthetic:invalid-record:ok' });
  const circular = {};
  circular.self = circular;
  const badRecords = [
    null,
    {},
    { ...good, dedupeKey: '' },
    { ...good, kind: 'unknown_kind' },
    { ...good, data: null },
    { ...good, data: [] },
    { ...good, data: circular },
    { ...good, sender: 42 },
    { ...good, title: null },
  ];
  for (const bad of badRecords) {
    assert.throws(() => store.insertEvent(bad), assertStoreError('INVALID_EVENT'));
  }
  assert.equal(store.getLatestEventId(), 0);
  assert.equal(store.insertEvent(good).event.id, 1);
});
