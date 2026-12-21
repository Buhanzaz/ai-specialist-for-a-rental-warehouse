import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openQueue, QueueError } from '../../src/queue/queue.js';

const T0 = '2026-02-01T10:00:00.000Z';
const T1 = '2026-02-01T10:01:00.000Z';
const T2 = '2026-02-01T10:02:00.000Z';
const T3 = '2026-02-01T10:03:00.000Z';
const T4 = '2026-02-01T10:04:00.000Z';
const T5 = '2026-02-01T10:05:00.000Z';
const T6 = '2026-02-01T10:06:00.000Z';
const T7 = '2026-02-01T10:07:00.000Z';
const T8 = '2026-02-01T10:08:00.000Z';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function manualClock(initial = T0) {
  const state = { value: initial };
  return {
    now: () => state.value,
    set(value) {
      state.value = value;
    },
  };
}

function openMemory(t, options = {}) {
  const queue = openQueue(':memory:', options);
  t.after(() => queue.close());
  return queue;
}

function tempDbPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-intake-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, dbPath: join(dir, 'nested', 'queue.sqlite') };
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function idempotencyKey(dialogId, triggerMessageIds) {
  return sha256Hex(`bitrix24_chat\0${dialogId}\0${triggerMessageIds.join('\0')}`);
}

function throwsCode(code, inspect) {
  return (error) => {
    assert.ok(error instanceof QueueError, `ожидалась QueueError, получено: ${error}`);
    assert.equal(error.code, code);
    if (inspect) inspect(error);
    return true;
  };
}

function batchInput(id = 'batch-1', dialogId = 'dialog-1', overrides = {}) {
  return {
    id,
    dialogId,
    dialogName: 'Тестовый диалог',
    triggerMessageIds: ['m-101', 'm-102'],
    lastTriggerMessageId: 'm-102',
    lastTriggerAt: '2026-02-01T09:00:00.000Z',
    messages: [
      { id: 'm-101', text: 'Здравствуйте, интересует аренда коттеджа.' },
      { id: 'm-102', text: 'Свободны ли выходные? Нас пять человек.' },
    ],
    ...overrides,
  };
}

function validDraft(overrides = {}) {
  return {
    title: '  Аренда коттеджа на выходные  ',
    brief: '  Подобрать коттедж для семьи из пяти человек на два дня.  ',
    requirements: {
      guests: 5,
      dates: 'выходные',
      amenities: ['баня', 'парковка'],
    },
    uncertainties: ['Точные даты заезда', 'Нужна ли баня'],
    ...overrides,
  };
}

function clarificationInput(batchId = 'batch-1', overrides = {}) {
  const text = 'Уточните, пожалуйста, точные даты заезда и количество гостей.';
  return {
    batchId,
    fields: ['check_in_date', 'guests_count'],
    text,
    textHash: sha256Hex(text),
    ...overrides,
  };
}

function snapshot(q, { batchId, dialogId, clarificationId } = {}) {
  const tasks = q.listTasks();
  return {
    batch: batchId ? q.getBatch(batchId) : undefined,
    dialog: dialogId ? q.getDialogState(dialogId) : undefined,
    tasks,
    events: tasks.flatMap((task) => q.getTaskEvents(task.id)),
    active: batchId ? q.getActiveClarificationForBatch(batchId) : undefined,
    clarification: clarificationId ? q.getClarification(clarificationId) : undefined,
  };
}

test('openQueue создаёт файл с каталогом, схему v1 и WAL; повторное открытие сохраняет данные', (t) => {
  const { dbPath } = tempDbPath(t);
  const clock = manualClock(T0);

  const first = openQueue(dbPath, { now: clock.now });
  t.after(() => first.close());
  assert.equal(existsSync(dbPath), true);

  first.setDialogBaseline({ dialogId: 'dialog-1', dialogName: 'Тестовый диалог', lastMessageId: 'm-10' });
  const { batch } = first.createPendingBatch(batchInput('batch-1'));
  first.close();

  const second = openQueue(dbPath, { now: clock.now });
  t.after(() => second.close());
  assert.deepEqual(second.getBatch('batch-1'), batch);
  assert.equal(second.getDialogState('dialog-1').lastProcessedMessageId, 'm-10');
  assert.deepEqual(second.listTasks(), []);
  second.close();

  const raw = new DatabaseSync(dbPath);
  try {
    assert.equal(Number(raw.prepare('PRAGMA user_version').get().user_version), 1);
    assert.equal(String(raw.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
    assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.deepEqual(tables, ['clarifications', 'dialog_state', 'intake_batches', 'task_events', 'tasks']);

    const indexes = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name);
    for (const expectedIndex of [
      'idx_tasks_status_created_at',
      'idx_intake_batches_one_open_per_dialog',
      'idx_clarifications_one_active_per_batch',
    ]) {
      assert.ok(indexes.includes(expectedIndex), `нет индекса ${expectedIndex}`);
    }
  } finally {
    raw.close();
  }

  const memory = openQueue(':memory:', { now: clock.now });
  t.after(() => memory.close());
  assert.deepEqual(memory.listPendingBatches(), []);
});

test('setDialogBaseline фиксирует курсор, не создаёт задач и не откатывает существующее состояние', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });

  const first = q.setDialogBaseline({
    dialogId: 'dialog-1',
    dialogName: 'Тестовый диалог',
    lastMessageId: 'm-20',
  });
  assert.deepEqual(first, {
    dialogId: 'dialog-1',
    dialogName: 'Тестовый диалог',
    lastProcessedMessageId: 'm-20',
    lastProcessedAt: T0,
    awaitingReply: false,
    lastClarificationId: null,
    updatedAt: T0,
  });
  assert.deepEqual(q.getDialogState('dialog-1'), first);
  assert.deepEqual(q.listTasks(), []);

  clock.set(T1);
  const repeated = q.setDialogBaseline({
    dialogId: 'dialog-1',
    dialogName: 'Тестовый диалог',
    lastMessageId: 'm-10',
  });
  assert.deepEqual(repeated, first);
  assert.deepEqual(q.listTasks(), []);

  const withOtherName = q.setDialogBaseline({
    dialogId: 'dialog-1',
    dialogName: 'Другое имя',
    lastMessageId: 'm-30',
  });
  assert.deepEqual(withOtherName, first);
  assert.equal(withOtherName.lastProcessedMessageId, 'm-20');

  const unnamed = q.setDialogBaseline({ dialogId: 'dialog-2', lastMessageId: 'm-5' });
  assert.equal(unnamed.dialogName, null);
  assert.equal(unnamed.lastProcessedMessageId, 'm-5');
  assert.equal(unnamed.lastProcessedAt, T1);

  assert.throws(
    () => q.setDialogBaseline({ dialogId: 'dialog-3', lastMessageId: '   ' }),
    throwsCode('INVALID_INPUT'),
  );
  assert.equal(q.getDialogState('dialog-3'), null);
  assert.throws(() => q.getDialogState(''), throwsCode('INVALID_INPUT'));
  assert.equal(q.getDialogState('missing-dialog'), null);
});

test('createPendingBatch создаёт пакет, идемпотентен по id и не допускает второй открытый пакет диалога', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });
  const input = batchInput('batch-1');

  const first = q.createPendingBatch(input);
  assert.equal(first.created, true);
  assert.deepEqual(first.batch, {
    id: 'batch-1',
    dialogId: 'dialog-1',
    dialogName: 'Тестовый диалог',
    triggerMessageIds: ['m-101', 'm-102'],
    lastTriggerMessageId: 'm-102',
    lastTriggerAt: '2026-02-01T09:00:00.000Z',
    messages: input.messages,
    status: 'pending',
    outcome: null,
    createdAt: T0,
    updatedAt: T0,
  });
  assert.deepEqual(q.getBatch('batch-1'), first.batch);
  assert.deepEqual(q.getOpenBatchForDialog('dialog-1'), first.batch);
  assert.equal(q.getOpenBatchForDialog('missing-dialog'), null);
  assert.equal(q.getBatch('missing-batch'), null);

  clock.set(T1);
  const duplicateId = q.createPendingBatch(
    batchInput('batch-1', 'dialog-1', {
      dialogName: 'Изменённое имя',
      triggerMessageIds: ['m-999'],
      lastTriggerMessageId: 'm-999',
      messages: [{ id: 'm-999', text: 'Не должно перезаписать пакет.' }],
    }),
  );
  assert.equal(duplicateId.created, false);
  assert.deepEqual(duplicateId.batch, first.batch);
  assert.throws(
    () => q.createPendingBatch(batchInput('batch-1', 'dialog-2')),
    throwsCode('BATCH_CONFLICT'),
  );

  assert.throws(
    () => q.createPendingBatch(batchInput('batch-2', 'dialog-1')),
    throwsCode('BATCH_CONFLICT', (error) => {
      assert.equal(error.details.existingBatchId, 'batch-1');
    }),
  );
  assert.equal(q.getBatch('batch-2'), null);

  const secondDialog = q.createPendingBatch(batchInput('batch-b', 'dialog-2'));
  const thirdDialog = q.createPendingBatch(batchInput('batch-c', 'dialog-3'));
  assert.equal(secondDialog.created, true);
  assert.equal(thirdDialog.created, true);
  assert.deepEqual(
    q.listPendingBatches().map((batch) => batch.id),
    ['batch-1', 'batch-b', 'batch-c'],
  );

  const invalidInputs = [
    batchInput(' ', 'dialog-4'),
    batchInput('batch-4', '   '),
    batchInput('batch-4', 'dialog-4', { triggerMessageIds: [] }),
    batchInput('batch-4', 'dialog-4', { triggerMessageIds: ['m-1', 'm-1'], lastTriggerMessageId: 'm-1' }),
    batchInput('batch-4', 'dialog-4', { triggerMessageIds: ['m-1', ' '], lastTriggerMessageId: 'm-1' }),
    batchInput('batch-4', 'dialog-4', { triggerMessageIds: ['m-1'], lastTriggerMessageId: 'm-2' }),
    batchInput('batch-4', 'dialog-4', { triggerMessageIds: 'm-1' }),
    batchInput('batch-4', 'dialog-4', { messages: { id: 'm-1' } }),
    batchInput('batch-4', 'dialog-4', { lastTriggerAt: '   ' }),
    batchInput('batch-4', 'dialog-4', { dialogName: '   ' }),
  ];
  for (const invalid of invalidInputs) {
    assert.throws(() => q.createPendingBatch(invalid), throwsCode('INVALID_INPUT'));
  }
  assert.equal(q.getBatch('batch-4'), null);
  assert.equal(q.getDialogState('dialog-4'), null);
  assert.deepEqual(
    q.listPendingBatches().map((batch) => batch.id),
    ['batch-1', 'batch-b', 'batch-c'],
  );
});

test('markBatchSkipped завершает pending, двигает курсор и идемпотентен только с тем же reason', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });
  q.createPendingBatch(batchInput('batch-1'));

  const before = snapshot(q, { batchId: 'batch-1', dialogId: 'dialog-1' });
  assert.throws(() => q.markBatchSkipped('batch-1', { reason: '   ' }), throwsCode('INVALID_INPUT'));
  assert.throws(() => q.markBatchSkipped('batch-1'), throwsCode('INVALID_INPUT'));
  assert.deepEqual(snapshot(q, { batchId: 'batch-1', dialogId: 'dialog-1' }), before);

  clock.set(T1);
  const skipped = q.markBatchSkipped('batch-1', { reason: 'no_rental_intent' });
  assert.equal(skipped.status, 'skipped');
  assert.deepEqual(skipped.outcome, { reason: 'no_rental_intent' });
  assert.equal(skipped.updatedAt, T1);
  assert.equal(skipped.createdAt, T0);
  assert.deepEqual(q.getDialogState('dialog-1'), {
    dialogId: 'dialog-1',
    dialogName: 'Тестовый диалог',
    lastProcessedMessageId: 'm-102',
    lastProcessedAt: '2026-02-01T09:00:00.000Z',
    awaitingReply: false,
    lastClarificationId: null,
    updatedAt: T1,
  });
  assert.deepEqual(q.listTasks(), []);
  assert.equal(q.getOpenBatchForDialog('dialog-1'), null);
  assert.deepEqual(q.listPendingBatches(), []);

  clock.set(T2);
  const skippedAgain = q.markBatchSkipped('batch-1', { reason: 'no_rental_intent' });
  assert.deepEqual(skippedAgain, skipped);
  assert.deepEqual(q.getDialogState('dialog-1').updatedAt, T1);

  const beforeConflict = snapshot(q, { batchId: 'batch-1', dialogId: 'dialog-1' });
  assert.throws(
    () => q.markBatchSkipped('batch-1', { reason: 'other_reason' }),
    throwsCode('INVALID_STATE'),
  );
  assert.deepEqual(snapshot(q, { batchId: 'batch-1', dialogId: 'dialog-1' }), beforeConflict);

  q.createPendingBatch(
    batchInput('batch-2', 'dialog-2', {
      triggerMessageIds: ['m-201'],
      lastTriggerMessageId: 'm-201',
      lastTriggerAt: null,
    }),
  );
  clock.set(T2);
  q.markBatchSkipped('batch-2', { reason: 'spam' });
  assert.equal(q.getDialogState('dialog-2').lastProcessedAt, T2);
  assert.equal(q.getDialogState('dialog-2').lastProcessedMessageId, 'm-201');

  q.createPendingBatch(
    batchInput('batch-3', 'dialog-3', {
      triggerMessageIds: ['m-301'],
      lastTriggerMessageId: 'm-301',
    }),
  );
  const enqueued = q.enqueueTaskFromBatch('batch-3', validDraft());
  assert.equal(enqueued.created, true);
  const enqueuedBefore = snapshot(q, { batchId: 'batch-3', dialogId: 'dialog-3' });
  const skippedFromEnqueued = q.markBatchSkipped('batch-3', { reason: 'late_reason' });
  assert.deepEqual(skippedFromEnqueued, enqueuedBefore.batch);
  assert.deepEqual(snapshot(q, { batchId: 'batch-3', dialogId: 'dialog-3' }), enqueuedBefore);

  q.createPendingBatch(
    batchInput('batch-4', 'dialog-4', {
      triggerMessageIds: ['m-401'],
      lastTriggerMessageId: 'm-401',
    }),
  );
  const intent = q.createClarificationIntent(clarificationInput('batch-4'));
  assert.equal(intent.created, true);
  const clarifyingBefore = snapshot(q, {
    batchId: 'batch-4',
    dialogId: 'dialog-4',
    clarificationId: intent.clarification.id,
  });
  assert.throws(
    () => q.markBatchSkipped('batch-4', { reason: 'spam' }),
    throwsCode('INVALID_STATE'),
  );
  assert.deepEqual(
    snapshot(q, { batchId: 'batch-4', dialogId: 'dialog-4', clarificationId: intent.clarification.id }),
    clarifyingBefore,
  );

  assert.throws(() => q.markBatchSkipped('missing-batch', { reason: 'x' }), throwsCode('NOT_FOUND'));
});

test('enqueueTaskFromBatch атомарно создаёт pending_approval задачу, событие и курсор', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });
  const input = batchInput('batch-1');
  q.createPendingBatch(input);
  const originalDraft = validDraft();
  let validatorCalls = 0;
  let receivedRequirements;
  const validator = (requirements) => {
    validatorCalls += 1;
    receivedRequirements = requirements;
    return [];
  };

  clock.set(T1);
  const { task, created } = q.enqueueTaskFromBatch('batch-1', originalDraft, { validator });

  assert.equal(created, true);
  assert.match(task.id, UUID_RE);
  assert.equal(validatorCalls, 1);
  assert.deepEqual(receivedRequirements, originalDraft.requirements);
  assert.equal(originalDraft.title, '  Аренда коттеджа на выходные  ');

  const expectedKey = idempotencyKey('dialog-1', ['m-101', 'm-102']);
  assert.deepEqual(
    { ...task, id: '<uuid>' },
    {
      id: '<uuid>',
      idempotencyKey: expectedKey,
      schemaVersion: 1,
      kind: 'cabin_rental_request',
      title: 'Аренда коттеджа на выходные',
      brief: 'Подобрать коттедж для семьи из пяти человек на два дня.',
      requirements: originalDraft.requirements,
      uncertainties: ['Точные даты заезда', 'Нужна ли баня'],
      evidence: {
        dialogId: 'dialog-1',
        dialogName: 'Тестовый диалог',
        triggerMessageIds: ['m-101', 'm-102'],
        messages: input.messages,
      },
      sourceChannel: 'bitrix24_chat',
      sourceDialogId: 'dialog-1',
      sourceDialogName: 'Тестовый диалог',
      sourceMessageIds: ['m-101', 'm-102'],
      createdBy: 'chat-intake-v1',
      status: 'pending_approval',
      createdAt: T1,
      updatedAt: T1,
    },
  );

  assert.deepEqual(q.getTask(task.id), task);
  assert.deepEqual(q.listTasks(), [task]);
  assert.deepEqual(q.listTasks({ status: 'pending_approval' }), [task]);
  for (const status of ['approved', 'rejected', 'in_progress', 'completed', 'failed', 'cancelled']) {
    assert.deepEqual(q.listTasks({ status }), []);
  }
  assert.throws(() => q.listTasks({ status: 'unknown' }), throwsCode('INVALID_INPUT'));
  assert.throws(() => q.getTask(''), throwsCode('INVALID_INPUT'));
  assert.equal(q.getTask('missing-task'), null);

  const events = q.getTaskEvents(task.id);
  assert.equal(events.length, 1);
  assert.equal(typeof events[0].id, 'number');
  assert.deepEqual(
    { ...events[0], id: '<event-id>' },
    {
      id: '<event-id>',
      taskId: task.id,
      eventType: 'task_created',
      actor: 'chat-intake-v1',
      occurredAt: T1,
      data: { batchId: 'batch-1', sourceDialogId: 'dialog-1' },
    },
  );
  assert.deepEqual(q.getTaskEvents('missing-task'), []);

  assert.deepEqual(q.getBatch('batch-1'), {
    ...input,
    status: 'enqueued',
    outcome: { taskId: task.id },
    createdAt: T0,
    updatedAt: T1,
  });
  assert.equal(q.getOpenBatchForDialog('dialog-1'), null);
  assert.deepEqual(q.getDialogState('dialog-1'), {
    dialogId: 'dialog-1',
    dialogName: 'Тестовый диалог',
    lastProcessedMessageId: 'm-102',
    lastProcessedAt: input.lastTriggerAt,
    awaitingReply: false,
    lastClarificationId: null,
    updatedAt: T1,
  });

  const beforeReplay = {
    task: q.getTask(task.id),
    batch: q.getBatch('batch-1'),
    events: q.getTaskEvents(task.id),
    dialog: q.getDialogState('dialog-1'),
    tasks: q.listTasks(),
  };
  clock.set(T2);
  const replay = q.enqueueTaskFromBatch('batch-1', validDraft({ title: 'Другой черновик' }), {
    validator: () => {
      throw new Error('валидатор не должен вызываться для уже поставленного пакета');
    },
  });
  assert.equal(replay.created, false);
  assert.deepEqual(replay.task, beforeReplay.task);
  assert.deepEqual(q.getTask(task.id), beforeReplay.task);
  assert.deepEqual(q.getBatch('batch-1'), beforeReplay.batch);
  assert.deepEqual(q.getTaskEvents(task.id), beforeReplay.events);
  assert.deepEqual(q.getDialogState('dialog-1'), beforeReplay.dialog);
  assert.deepEqual(q.listTasks(), beforeReplay.tasks);
  assert.equal(q.getTask(task.id).status, 'pending_approval');

  for (const forbidden of ['approve', 'confirm', 'setStatus', 'approveTask', 'rejectTask']) {
    assert.equal(typeof q[forbidden], 'undefined', `не должно быть метода ${forbidden}`);
  }
  assert.equal(q.getTask(task.id).status, 'pending_approval');
});

test('ошибки черновика и валидатора откатывают enqueue без частичных изменений', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });
  q.createPendingBatch(batchInput('batch-1'));
  const target = { batchId: 'batch-1', dialogId: 'dialog-1' };
  const before = snapshot(q, target);

  const circular = {};
  circular.self = circular;
  const invalidDrafts = [
    null,
    [],
    'draft',
    {},
    validDraft({ title: '   ' }),
    validDraft({ title: 'x'.repeat(121) }),
    validDraft({ title: 42 }),
    validDraft({ brief: '   ' }),
    validDraft({ brief: 'x'.repeat(4001) }),
    validDraft({ requirements: [] }),
    validDraft({ requirements: {} }),
    validDraft({ requirements: new Date('2026-02-01T00:00:00.000Z') }),
    validDraft({ requirements: { blob: 'x'.repeat(33000) } }),
    validDraft({ requirements: { count: 1n } }),
    validDraft({ requirements: circular }),
    validDraft({ uncertainties: 'Точные даты' }),
    validDraft({ uncertainties: Array.from({ length: 21 }, (_, index) => `Вопрос ${index + 1}`) }),
    validDraft({ uncertainties: ['нормально', '   '] }),
    validDraft({ uncertainties: ['x'.repeat(501)] }),
    validDraft({ uncertainties: ['нормально', 5] }),
    { ...validDraft(), extra: true },
    { title: 'Есть заголовок', brief: 'Есть описание', requirements: { guests: 5 } },
  ];

  let validatorCalls = 0;
  for (const draft of invalidDrafts) {
    assert.throws(
      () =>
        q.enqueueTaskFromBatch('batch-1', draft, {
          validator: () => {
            validatorCalls += 1;
            return [];
          },
        }),
      throwsCode('INVALID_DRAFT', (error) => {
        assert.ok(Array.isArray(error.details.errors));
        assert.ok(error.details.errors.length > 0);
      }),
    );
    assert.deepEqual(snapshot(q, target), before);
  }
  assert.equal(validatorCalls, 0);

  clock.set(T1);
  assert.throws(
    () => q.enqueueTaskFromBatch('batch-1', validDraft(), { validator: () => ['даты не согласованы', 'нет бюджета'] }),
    throwsCode('INVALID_DRAFT', (error) => {
      assert.deepEqual(error.details.errors, ['даты не согласованы', 'нет бюджета']);
    }),
  );
  assert.deepEqual(snapshot(q, target), before);

  assert.throws(
    () => q.enqueueTaskFromBatch('batch-1', validDraft(), { validator: () => 'не массив' }),
    throwsCode('INVALID_DRAFT'),
  );
  assert.deepEqual(snapshot(q, target), before);

  assert.throws(
    () =>
      q.enqueueTaskFromBatch('batch-1', validDraft(), {
        validator: () => {
          throw new Error('внутренняя ошибка валидатора');
        },
      }),
    throwsCode('INVALID_DRAFT', (error) => {
      assert.deepEqual(error.details.errors, ['внутренняя ошибка валидатора']);
    }),
  );
  assert.deepEqual(snapshot(q, target), before);

  assert.throws(
    () => q.enqueueTaskFromBatch('batch-1', validDraft(), { validator: 'not-a-function' }),
    throwsCode('INVALID_INPUT'),
  );
  assert.deepEqual(snapshot(q, target), before);

  assert.throws(
    () => q.enqueueTaskFromBatch('missing-batch', validDraft()),
    throwsCode('NOT_FOUND'),
  );

  clock.set(T2);
  const accepted = q.enqueueTaskFromBatch('batch-1', validDraft(), { validator: () => [] });
  assert.equal(accepted.created, true);
  assert.equal(accepted.task.status, 'pending_approval');
  assert.equal(q.getTaskEvents(accepted.task.id).length, 1);
  assert.equal(q.getDialogState('dialog-1').lastProcessedMessageId, 'm-102');
});

test('повторный enqueue после reopen не дублирует задачу, а совпавший idempotency key привязывает новый пакет', (t) => {
  const { dbPath } = tempDbPath(t);
  const clock = manualClock(T0);
  const draft = validDraft();

  const first = openQueue(dbPath, { now: clock.now });
  t.after(() => first.close());
  first.createPendingBatch(batchInput('batch-1'));
  const initial = first.enqueueTaskFromBatch('batch-1', draft);
  assert.equal(initial.created, true);
  first.close();

  const reopened = openQueue(dbPath, { now: clock.now });
  t.after(() => reopened.close());
  clock.set(T1);
  const afterReopen = reopened.enqueueTaskFromBatch('batch-1', draft);
  assert.equal(afterReopen.created, false);
  assert.deepEqual(afterReopen.task, initial.task);
  assert.equal(reopened.listTasks().length, 1);
  assert.equal(reopened.getTaskEvents(initial.task.id).length, 1);

  const secondBatch = reopened.createPendingBatch(
    batchInput('batch-2', 'dialog-1', {
      dialogName: 'Тестовый диалог',
      triggerMessageIds: ['m-101', 'm-102'],
      lastTriggerMessageId: 'm-102',
      lastTriggerAt: '2026-02-01T09:30:00.000Z',
      messages: [{ id: 'm-101', text: 'Повторная заявка с теми же сообщениями.' }],
    }),
  );
  assert.equal(secondBatch.created, true);

  const linked = reopened.enqueueTaskFromBatch('batch-2', validDraft({ title: 'Другой заголовок' }));
  assert.equal(linked.created, false);
  assert.deepEqual(linked.task, initial.task);
  assert.equal(linked.task.title, 'Аренда коттеджа на выходные');
  assert.equal(linked.task.idempotencyKey, idempotencyKey('dialog-1', ['m-101', 'm-102']));
  assert.equal(reopened.listTasks().length, 1);
  assert.equal(reopened.getTaskEvents(initial.task.id).length, 1);

  const linkedBatch = reopened.getBatch('batch-2');
  assert.equal(linkedBatch.status, 'enqueued');
  assert.deepEqual(linkedBatch.outcome, { taskId: initial.task.id });
  assert.equal(linkedBatch.updatedAt, T1);
  assert.equal(reopened.getDialogState('dialog-1').lastProcessedMessageId, 'm-102');
  assert.equal(reopened.getDialogState('dialog-1').lastProcessedAt, '2026-02-01T09:30:00.000Z');
  reopened.close();
});

test('createClarificationIntent сохраняет намерение до отправки; активно только одно намерение пакета', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });
  q.createPendingBatch(batchInput('batch-1'));
  const target = { batchId: 'batch-1', dialogId: 'dialog-1' };

  const base = clarificationInput('batch-1');
  const invalidInputs = [
    { ...base, batchId: '   ' },
    { ...base, fields: [] },
    { ...base, fields: ['guests_count', 'guests_count'] },
    { ...base, fields: ['guests_count', '   '] },
    { ...base, fields: ['guests_count', 1] },
    { ...base, fields: 'guests_count' },
    { ...base, text: '' },
    { ...base, text: '   ' },
    { ...base, text: 'x'.repeat(2001) },
    { ...base, text: 123 },
    { ...base, textHash: 'a'.repeat(63) },
    { ...base, textHash: 'g'.repeat(64) },
    { ...base, textHash: null },
  ];
  const before = snapshot(q, target);
  for (const invalid of invalidInputs) {
    assert.throws(() => q.createClarificationIntent(invalid), throwsCode('INVALID_INPUT'));
    assert.deepEqual(snapshot(q, target), before);
  }
  assert.throws(() => q.createClarificationIntent({ ...base, batchId: 'missing-batch' }), throwsCode('NOT_FOUND'));

  clock.set(T1);
  const created = q.createClarificationIntent(base);
  assert.equal(created.created, true);
  const c = created.clarification;
  assert.match(c.id, UUID_RE);
  assert.deepEqual(
    { ...c, id: '<uuid>' },
    {
      id: '<uuid>',
      batchId: 'batch-1',
      dialogId: 'dialog-1',
      triggerMessageIds: ['m-101', 'm-102'],
      lastTriggerMessageId: 'm-102',
      fields: ['check_in_date', 'guests_count'],
      text: base.text,
      textHash: base.textHash,
      status: 'sending',
      sentMessageId: null,
      createdAt: T1,
      updatedAt: T1,
    },
  );
  assert.deepEqual(q.getClarification(c.id), c);
  assert.deepEqual(q.getActiveClarificationForBatch('batch-1'), c);
  assert.equal(q.getBatch('batch-1').status, 'clarifying');
  assert.equal(q.getBatch('batch-1').updatedAt, T1);
  assert.equal(q.getBatch('batch-1').outcome, null);
  assert.equal(q.getOpenBatchForDialog('dialog-1').id, 'batch-1');

  const afterCreate = snapshot(q, { ...target, clarificationId: c.id });
  clock.set(T2);
  const repeated = q.createClarificationIntent({ ...base, text: 'Другой текст с тем же хешем.' });
  assert.equal(repeated.created, false);
  assert.deepEqual(repeated.clarification, c);
  assert.deepEqual(snapshot(q, { ...target, clarificationId: c.id }), afterCreate);

  assert.throws(
    () => q.createClarificationIntent({ ...base, fields: ['guests_count', 'check_in_date'] }),
    throwsCode('CLARIFY_EXISTS'),
  );
  assert.deepEqual(snapshot(q, { ...target, clarificationId: c.id }), afterCreate);
  assert.throws(
    () => q.createClarificationIntent({ ...base, textHash: 'b'.repeat(64) }),
    throwsCode('CLARIFY_EXISTS'),
  );
  assert.deepEqual(snapshot(q, { ...target, clarificationId: c.id }), afterCreate);

  q.createPendingBatch(
    batchInput('batch-2', 'dialog-2', {
      triggerMessageIds: ['m-201'],
      lastTriggerMessageId: 'm-201',
    }),
  );
  q.markBatchSkipped('batch-2', { reason: 'spam' });
  const skippedBefore = snapshot(q, { batchId: 'batch-2', dialogId: 'dialog-2' });
  assert.throws(
    () => q.createClarificationIntent(clarificationInput('batch-2')),
    throwsCode('INVALID_STATE'),
  );
  assert.deepEqual(snapshot(q, { batchId: 'batch-2', dialogId: 'dialog-2' }), skippedBefore);

  q.createPendingBatch(
    batchInput('batch-3', 'dialog-3', {
      triggerMessageIds: ['m-301'],
      lastTriggerMessageId: 'm-301',
    }),
  );
  const enqueuedTask = q.enqueueTaskFromBatch('batch-3', validDraft());
  assert.equal(enqueuedTask.created, true);
  const enqueuedBefore = snapshot(q, { batchId: 'batch-3', dialogId: 'dialog-3' });
  assert.throws(
    () => q.createClarificationIntent(clarificationInput('batch-3')),
    throwsCode('INVALID_STATE'),
  );
  assert.deepEqual(snapshot(q, { batchId: 'batch-3', dialogId: 'dialog-3' }), enqueuedBefore);

  assert.equal(q.getClarification('missing-clarification'), null);
  assert.equal(q.getActiveClarificationForBatch('missing-batch'), null);
  assert.throws(() => q.getClarification(''), throwsCode('INVALID_INPUT'));
  assert.throws(() => q.getActiveClarificationForBatch(''), throwsCode('INVALID_INPUT'));
});

test('markClarificationUnknown идемпотентен для sending/unknown и запрещён для sent/aborted', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });
  q.createPendingBatch(batchInput('batch-1'));
  const { clarification: c1 } = q.createClarificationIntent(clarificationInput('batch-1'));

  clock.set(T1);
  const unknown = q.markClarificationUnknown(c1.id);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.updatedAt, T1);
  assert.equal(unknown.sentMessageId, null);
  assert.equal(q.getBatch('batch-1').status, 'clarifying');
  assert.equal(q.getBatch('batch-1').updatedAt, T0);
  assert.deepEqual(q.getActiveClarificationForBatch('batch-1'), unknown);

  const target1 = { batchId: 'batch-1', dialogId: 'dialog-1', clarificationId: c1.id };
  const beforeRepeat = snapshot(q, target1);
  clock.set(T2);
  const repeated = q.markClarificationUnknown(c1.id);
  assert.deepEqual(repeated, unknown);
  assert.deepEqual(snapshot(q, target1), beforeRepeat);

  const repeatedIntent = q.createClarificationIntent(clarificationInput('batch-1'));
  assert.equal(repeatedIntent.created, false);
  assert.deepEqual(repeatedIntent.clarification, unknown);
  assert.throws(
    () => q.createClarificationIntent(clarificationInput('batch-1', { fields: ['guests_count'] })),
    throwsCode('CLARIFY_EXISTS'),
  );
  assert.deepEqual(snapshot(q, target1), beforeRepeat);

  assert.throws(() => q.abortClarification(c1.id), throwsCode('INVALID_STATE'));
  assert.deepEqual(snapshot(q, target1), beforeRepeat);
  assert.throws(() => q.markClarificationUnknown('missing-clarification'), throwsCode('NOT_FOUND'));

  q.createPendingBatch(
    batchInput('batch-2', 'dialog-2', {
      triggerMessageIds: ['m-201'],
      lastTriggerMessageId: 'm-201',
    }),
  );
  const { clarification: c2 } = q.createClarificationIntent(clarificationInput('batch-2'));
  q.completeClarification(c2.id, { sentMessageId: 'out-201' });
  const sentBefore = snapshot(q, { batchId: 'batch-2', dialogId: 'dialog-2', clarificationId: c2.id });
  assert.throws(() => q.markClarificationUnknown(c2.id), throwsCode('INVALID_STATE'));
  assert.deepEqual(
    snapshot(q, { batchId: 'batch-2', dialogId: 'dialog-2', clarificationId: c2.id }),
    sentBefore,
  );

  q.createPendingBatch(
    batchInput('batch-3', 'dialog-3', {
      triggerMessageIds: ['m-301'],
      lastTriggerMessageId: 'm-301',
    }),
  );
  const { clarification: c3 } = q.createClarificationIntent(clarificationInput('batch-3'));
  q.abortClarification(c3.id);
  const abortedBefore = snapshot(q, { batchId: 'batch-3', dialogId: 'dialog-3', clarificationId: c3.id });
  assert.throws(() => q.markClarificationUnknown(c3.id), throwsCode('INVALID_STATE'));
  assert.deepEqual(
    snapshot(q, { batchId: 'batch-3', dialogId: 'dialog-3', clarificationId: c3.id }),
    abortedBefore,
  );
});

test('abortClarification разрешён только для sending, возвращает пакет в pending и не двигает курсор', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });
  q.setDialogBaseline({ dialogId: 'dialog-1', dialogName: 'Тестовый диалог', lastMessageId: 'm-100' });
  q.createPendingBatch(batchInput('batch-1'));
  const { clarification: c1 } = q.createClarificationIntent(clarificationInput('batch-1'));

  const dialogBefore = q.getDialogState('dialog-1');
  clock.set(T3);
  const aborted = q.abortClarification(c1.id);
  assert.equal(aborted.status, 'aborted');
  assert.equal(aborted.updatedAt, T3);
  assert.equal(aborted.sentMessageId, null);
  assert.equal(q.getClarification(c1.id).status, 'aborted');
  assert.equal(q.getActiveClarificationForBatch('batch-1'), null);
  assert.equal(q.getBatch('batch-1').status, 'pending');
  assert.equal(q.getBatch('batch-1').updatedAt, T3);
  assert.equal(q.getBatch('batch-1').outcome, null);
  assert.deepEqual(q.getDialogState('dialog-1'), dialogBefore);
  assert.deepEqual(q.listTasks(), []);

  const target = { batchId: 'batch-1', dialogId: 'dialog-1', clarificationId: c1.id };
  const afterAbort = snapshot(q, target);
  clock.set(T4);
  assert.throws(() => q.abortClarification(c1.id), throwsCode('INVALID_STATE'));
  assert.throws(
    () => q.completeClarification(c1.id, { sentMessageId: 'out-late' }),
    throwsCode('INVALID_STATE'),
  );
  assert.throws(() => q.markClarificationUnknown(c1.id), throwsCode('INVALID_STATE'));
  assert.deepEqual(snapshot(q, target), afterAbort);

  const newIntent = clarificationInput('batch-1', {
    fields: ['guests_count'],
    text: 'Сколько гостей планируется?',
    textHash: 'c'.repeat(64),
  });
  const retried = q.createClarificationIntent(newIntent);
  assert.equal(retried.created, true);
  assert.notEqual(retried.clarification.id, c1.id);
  assert.equal(retried.clarification.status, 'sending');
  assert.equal(q.getBatch('batch-1').status, 'clarifying');
  assert.equal(q.getBatch('batch-1').updatedAt, T4);
  assert.deepEqual(q.getClarification(c1.id).status, 'aborted');
  assert.deepEqual(q.getActiveClarificationForBatch('batch-1'), retried.clarification);

  assert.throws(
    () => q.createClarificationIntent(clarificationInput('batch-1')),
    throwsCode('CLARIFY_EXISTS'),
  );
  assert.equal(q.getActiveClarificationForBatch('batch-1').id, retried.clarification.id);
  assert.throws(() => q.abortClarification('missing-clarification'), throwsCode('NOT_FOUND'));
});

test('completeClarification переводит sending в sent, завершает пакет и ставит awaitingReply=true', (t) => {
  const clock = manualClock(T0);
  const q = openMemory(t, { now: clock.now });
  q.setDialogBaseline({ dialogId: 'dialog-1', dialogName: 'Тестовый диалог', lastMessageId: 'm-100' });
  const lastTriggerAt = '2026-02-05T08:00:00.000Z';
  q.createPendingBatch(
    batchInput('batch-1', 'dialog-1', {
      triggerMessageIds: ['m-111', 'm-112'],
      lastTriggerMessageId: 'm-112',
      lastTriggerAt,
    }),
  );
  const intent = clarificationInput('batch-1');
  const { clarification: c1 } = q.createClarificationIntent(intent);
  const batchBefore = q.getBatch('batch-1');

  clock.set(T3);
  const completed = q.completeClarification(c1.id, { sentMessageId: 'out-101' });
  assert.deepEqual(completed.clarification, {
    ...c1,
    status: 'sent',
    sentMessageId: 'out-101',
    updatedAt: T3,
  });
  assert.deepEqual(completed.batch, {
    ...batchBefore,
    status: 'clarification_sent',
    outcome: {
      clarificationId: c1.id,
      fields: ['check_in_date', 'guests_count'],
      sentMessageId: 'out-101',
      textHash: intent.textHash,
    },
    updatedAt: T3,
  });
  assert.equal(q.getActiveClarificationForBatch('batch-1'), null);
  assert.equal(q.getOpenBatchForDialog('dialog-1'), null);
  assert.deepEqual(q.getDialogState('dialog-1'), {
    dialogId: 'dialog-1',
    dialogName: 'Тестовый диалог',
    lastProcessedMessageId: 'm-112',
    lastProcessedAt: lastTriggerAt,
    awaitingReply: true,
    lastClarificationId: c1.id,
    updatedAt: T3,
  });
  assert.deepEqual(q.listTasks(), []);

  const target = { batchId: 'batch-1', dialogId: 'dialog-1', clarificationId: c1.id };
  const afterComplete = snapshot(q, target);
  clock.set(T4);
  const repeated = q.completeClarification(c1.id, { sentMessageId: 'out-101' });
  assert.deepEqual(repeated, completed);
  assert.deepEqual(snapshot(q, target), afterComplete);

  assert.throws(
    () => q.completeClarification(c1.id, { sentMessageId: 'out-999' }),
    throwsCode('INVALID_STATE'),
  );
  assert.throws(
    () => q.completeClarification(c1.id, { sentMessageId: '   ' }),
    throwsCode('INVALID_INPUT'),
  );
  assert.throws(() => q.markClarificationUnknown(c1.id), throwsCode('INVALID_STATE'));
  assert.throws(() => q.abortClarification(c1.id), throwsCode('INVALID_STATE'));
  assert.deepEqual(snapshot(q, target), afterComplete);

  assert.throws(
    () => q.createClarificationIntent(clarificationInput('batch-1')),
    throwsCode('INVALID_STATE'),
  );
  assert.deepEqual(snapshot(q, target), afterComplete);

  assert.throws(
    () => q.completeClarification('missing-clarification', { sentMessageId: 'out-1' }),
    throwsCode('NOT_FOUND'),
  );
  assert.throws(
    () => q.completeClarification(c1.id, {}),
    throwsCode('INVALID_INPUT'),
  );
  assert.throws(
    () => q.completeClarification(c1.id, { sentMessageId: '' }),
    throwsCode('INVALID_INPUT'),
  );
  assert.deepEqual(snapshot(q, target), afterComplete);
});

test('completeClarification разрешён из unknown, использует now при отсутствии lastTriggerAt; новый enqueue сбрасывает awaitingReply', (t) => {
  const clock = manualClock(T5);
  const q = openMemory(t, { now: clock.now });
  q.createPendingBatch(
    batchInput('batch-1', 'dialog-1', {
      dialogName: 'Тестовый диалог',
      triggerMessageIds: ['m-201'],
      lastTriggerMessageId: 'm-201',
      lastTriggerAt: null,
    }),
  );
  const intent = clarificationInput('batch-1');
  const { clarification: c1 } = q.createClarificationIntent(intent);
  clock.set(T6);
  q.markClarificationUnknown(c1.id);

  clock.set(T7);
  const completed = q.completeClarification(c1.id, { sentMessageId: 'out-201' });
  assert.equal(completed.clarification.status, 'sent');
  assert.equal(completed.clarification.sentMessageId, 'out-201');
  assert.equal(completed.clarification.updatedAt, T7);
  assert.equal(completed.batch.status, 'clarification_sent');
  assert.deepEqual(completed.batch.outcome, {
    clarificationId: c1.id,
    fields: intent.fields,
    sentMessageId: 'out-201',
    textHash: intent.textHash,
  });
  assert.equal(completed.batch.updatedAt, T7);
  assert.deepEqual(q.getDialogState('dialog-1'), {
    dialogId: 'dialog-1',
    dialogName: 'Тестовый диалог',
    lastProcessedMessageId: 'm-201',
    lastProcessedAt: T7,
    awaitingReply: true,
    lastClarificationId: c1.id,
    updatedAt: T7,
  });

  clock.set(T8);
  q.createPendingBatch(
    batchInput('batch-2', 'dialog-1', {
      triggerMessageIds: ['m-210'],
      lastTriggerMessageId: 'm-210',
      lastTriggerAt: '2026-02-01T10:07:30.000Z',
    }),
  );
  const { task } = q.enqueueTaskFromBatch('batch-2', validDraft());
  assert.equal(q.getDialogState('dialog-1').awaitingReply, false);
  assert.equal(q.getDialogState('dialog-1').lastProcessedMessageId, 'm-210');
  assert.equal(q.getDialogState('dialog-1').lastProcessedAt, '2026-02-01T10:07:30.000Z');
  assert.equal(q.getDialogState('dialog-1').lastClarificationId, c1.id);
  assert.equal(q.getDialogState('dialog-1').updatedAt, T8);
  assert.equal(task.status, 'pending_approval');
});

test('close идемпотентен, а после закрытия публичные методы возвращают QUEUE_CLOSED', () => {
  const q = openQueue(':memory:');
  q.close();
  q.close();
  for (const call of [
    () => q.getDialogState('dialog-1'),
    () => q.setDialogBaseline({ dialogId: 'dialog-1', lastMessageId: 'm-1' }),
    () => q.getBatch('batch-1'),
    () => q.getOpenBatchForDialog('dialog-1'),
    () => q.listPendingBatches(),
    () => q.createPendingBatch(batchInput()),
    () => q.markBatchSkipped('batch-1', { reason: 'x' }),
    () => q.enqueueTaskFromBatch('batch-1', validDraft()),
    () => q.getTask('task-1'),
    () => q.listTasks(),
    () => q.getTaskEvents('task-1'),
    () => q.createClarificationIntent(clarificationInput()),
    () => q.getClarification('clar-1'),
    () => q.getActiveClarificationForBatch('batch-1'),
    () => q.markClarificationUnknown('clar-1'),
    () => q.abortClarification('clar-1'),
    () => q.completeClarification('clar-1', { sentMessageId: 'out-1' }),
  ]) {
    assert.throws(call, throwsCode('QUEUE_CLOSED'));
  }
});

test('журнал task_events защищён от изменения и удаления на уровне схемы', (t) => {
  const { dbPath } = tempDbPath(t);
  const q = openQueue(dbPath, { now: () => T0 });
  t.after(() => q.close());
  q.createPendingBatch(batchInput('batch-1'));
  const { task } = q.enqueueTaskFromBatch('batch-1', validDraft());
  assert.equal(q.getTaskEvents(task.id).length, 1);
  q.close();

  const raw = new DatabaseSync(dbPath);
  try {
    assert.throws(
      () => raw.prepare("UPDATE task_events SET actor = 'other'").run(),
      /append-only/,
    );
    assert.throws(() => raw.prepare('DELETE FROM task_events').run(), /append-only/);
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM task_events').get().count, 1);
    assert.equal(raw.prepare('SELECT actor FROM task_events').get().actor, 'chat-intake-v1');
  } finally {
    raw.close();
  }
});

test('граничные допустимые размеры черновика принимаются и сохраняются без обрезки сверх trim', (t) => {
  const q = openMemory(t, { now: () => T0 });
  q.createPendingBatch(batchInput('batch-1'));
  const requirements = { blob: '' };
  requirements.blob = 'x'.repeat(32768 - JSON.stringify(requirements).length);
  assert.equal(JSON.stringify(requirements).length, 32768);
  const uncertainties = Array.from({ length: 20 }, (_, index) => {
    const prefix = `${index}:`;
    return `${prefix}${'u'.repeat(500 - prefix.length)}`;
  });
  assert.equal(uncertainties.every((item) => item.length === 500), true);
  const draft = {
    title: `  ${'т'.repeat(120)}  `,
    brief: `  ${'о'.repeat(4000)}  `,
    requirements,
    uncertainties,
  };

  const { task, created } = q.enqueueTaskFromBatch('batch-1', draft);
  assert.equal(created, true);
  assert.equal(task.title, 'т'.repeat(120));
  assert.equal(task.brief, 'о'.repeat(4000));
  assert.equal(JSON.stringify(task.requirements).length, 32768);
  assert.deepEqual(task.uncertainties, uncertainties);
  assert.equal(task.status, 'pending_approval');
});

test('два соединения с файловой БД согласованно видят конфликты и идемпотентные повторы', (t) => {
  const { dbPath } = tempDbPath(t);
  const clock = manualClock(T0);
  const q1 = openQueue(dbPath, { now: clock.now });
  t.after(() => q1.close());
  const q2 = openQueue(dbPath, { now: clock.now });
  t.after(() => q2.close());

  const created = q1.createPendingBatch(batchInput('batch-1'));
  assert.deepEqual(q2.getOpenBatchForDialog('dialog-1'), created.batch);
  assert.throws(() => q2.createPendingBatch(batchInput('batch-2')), throwsCode('BATCH_CONFLICT'));
  const duplicate = q2.createPendingBatch(batchInput('batch-1'));
  assert.equal(duplicate.created, false);
  assert.deepEqual(duplicate.batch, created.batch);
  assert.deepEqual(q2.listPendingBatches(), [created.batch]);

  clock.set(T1);
  const { clarification } = q1.createClarificationIntent(clarificationInput('batch-1'));
  assert.deepEqual(q2.getActiveClarificationForBatch('batch-1'), clarification);
  assert.equal(q2.getBatch('batch-1').status, 'clarifying');
  assert.throws(
    () => q2.createClarificationIntent(clarificationInput('batch-1', { fields: ['other_field'] })),
    throwsCode('CLARIFY_EXISTS'),
  );

  clock.set(T2);
  const completed = q1.completeClarification(clarification.id, { sentMessageId: 'out-1' });
  assert.equal(completed.batch.status, 'clarification_sent');
  clock.set(T3);
  const replayFromSecond = q2.completeClarification(clarification.id, { sentMessageId: 'out-1' });
  assert.deepEqual(replayFromSecond, completed);
  assert.deepEqual(q2.getDialogState('dialog-1'), q1.getDialogState('dialog-1'));
  assert.equal(q2.getDialogState('dialog-1').awaitingReply, true);
  assert.equal(q2.listTasks().length, 0);
  q2.close();
  q1.close();
});
