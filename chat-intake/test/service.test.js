import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildClarification } from '../src/domain/clarification.js';
import { openQueue } from '../src/queue/queue.js';
import { clarifyBatch, enqueueDraft, skipBatch } from '../src/app/service.js';

function tempQueue(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-intake-service-'));
  const queue = openQueue(path.join(dir, 'queue.sqlite3'), {
    now: () => '2026-12-21T10:00:00.000Z',
  });
  t.after(() => {
    queue.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return queue;
}

function seedBatch(queue, overrides = {}) {
  const id = overrides.id || 'batch_1';
  queue.createPendingBatch({
    id,
    dialogId: '101',
    dialogName: 'Менеджер',
    triggerMessageIds: ['803'],
    lastTriggerMessageId: '803',
    lastTriggerAt: '2026-12-21T10:00:00.000Z',
    messages: [
      { id: '802', direction: 'outgoing', text: 'Какая отделка?' },
      { id: '803', direction: 'incoming', text: 'Не знаю, подберите сами' },
    ],
    ...overrides,
  });
  return queue.getBatch(id);
}

function validDraft(overrides = {}) {
  return {
    title: 'Бытовка БК-2 для бригады',
    brief: 'Аренда одной бытовки БК-2 для строительной бригады; отделка и категория не указаны.',
    requirements: {
      items: [
        {
          type: 'БК-2',
          quantity: 1,
          finish: 'любая',
          category: 'любая',
          dimensions: null,
        },
      ],
    },
    uncertainties: ['Менеджер не уточнил отделку и категорию.'],
    ...overrides,
  };
}

function fakeAdapter({ findResult = null, sendError = null } = {}) {
  const calls = { open: [], find: [], send: [] };
  return {
    calls,
    findResult,
    sendError,
    async openDialog(dialogId) {
      calls.open.push(dialogId);
    },
    async findSentClarification(options) {
      calls.find.push(options);
      return typeof this.findResult === 'function' ? this.findResult(options) : this.findResult;
    },
    async sendClarification(options) {
      calls.send.push(options);
      if (this.sendError) throw this.sendError;
      return { sentMessageId: String(900 + calls.send.length), text: options.text };
    },
  };
}

test('skipBatch фиксирует причину и сдвигает курсор диалога', (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  queue.setDialogBaseline({ dialogId: '101', dialogName: 'Менеджер', lastMessageId: '802' });
  const batch = skipBatch(queue, 'batch_1', 'not_a_request');
  assert.equal(batch.status, 'skipped');
  assert.deepEqual(batch.outcome, { reason: 'not_a_request' });
  assert.equal(queue.getDialogState('101').lastProcessedMessageId, '803');
  assert.throws(() => skipBatch(queue, 'batch_1', 'other_reason'), { code: 'INVALID_STATE' });
});

test('enqueueDraft валидирует доменные требования и создаёт только pending_approval', (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const first = enqueueDraft(queue, 'batch_1', validDraft());
  assert.equal(first.created, true);
  assert.equal(first.task.status, 'pending_approval');
  assert.equal(first.task.kind, 'cabin_rental_request');
  assert.equal(first.task.requirements.items[0].type, 'БК-2');
  assert.deepEqual(first.task.sourceMessageIds, ['803']);
  assert.equal(queue.getBatch('batch_1').status, 'enqueued');
  assert.equal(queue.getDialogState('101').lastProcessedMessageId, '803');
  assert.equal(queue.getDialogState('101').awaitingReply, false);

  const second = enqueueDraft(queue, 'batch_1', validDraft());
  assert.equal(second.created, false);
  assert.equal(second.task.id, first.task.id);
  assert.equal(queue.listTasks().length, 1);
  assert.deepEqual(queue.getTaskEvents(first.task.id).map((event) => event.eventType), ['task_created']);
});

test('enqueueDraft отклоняет неполный или неизвестный тип без изменения пакета', (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const bad = validDraft({
    requirements: { items: [{ type: 'БК-99', quantity: 0, finish: 'золото', category: 'Элит' }] },
  });
  assert.throws(() => enqueueDraft(queue, 'batch_1', bad), (error) => {
    assert.equal(error.code, 'INVALID_DRAFT');
    assert.ok(error.details.errors.some((message) => message.includes('type')));
    return true;
  });
  assert.equal(queue.getBatch('batch_1').status, 'pending');
  assert.equal(queue.listTasks().length, 0);
});

test('clarifyBatch сохраняет намерение до отправки и подтверждает sentMessageId', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const adapter = fakeAdapter();
  const result = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['finish', 'type'],
    context: {},
  });
  const built = buildClarification(['finish', 'type'], {});
  assert.equal(result.recovered, false);
  assert.equal(result.clarification.status, 'sent');
  assert.equal(result.clarification.sentMessageId, '901');
  assert.deepEqual(result.clarification.fields, built.fields);
  assert.equal(adapter.calls.open[0], '101');
  assert.equal(adapter.calls.send.length, 1);
  assert.equal(adapter.calls.send[0].dialogId, '101');
  assert.equal(adapter.calls.send[0].expectedLastIncomingId, '803');
  assert.equal(adapter.calls.send[0].text, built.text);
  assert.equal(queue.getBatch('batch_1').status, 'clarification_sent');
  const state = queue.getDialogState('101');
  assert.equal(state.awaitingReply, true);
  assert.equal(state.lastProcessedMessageId, '803');
  assert.equal(state.lastClarificationId, result.clarification.id);
  assert.equal(queue.listTasks().length, 0);
});

test('clarifyBatch до клика отменяет намерение при занятом черновике', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const adapter = fakeAdapter({
    sendError: Object.assign(new Error('Черновик занят'), {
      code: 'COMPOSER_NOT_EMPTY',
      details: { phase: 'before_click' },
    }),
  });
  await assert.rejects(
    () => clarifyBatch({ queue, adapter, batchId: 'batch_1', fields: ['finish'] }),
    { code: 'COMPOSER_NOT_EMPTY' },
  );
  assert.equal(queue.getBatch('batch_1').status, 'pending');
  assert.equal(queue.getActiveClarificationForBatch('batch_1'), null);
  assert.equal(queue.getDialogState('101'), null);
});

test('неопределённый результат остаётся unknown и не приводит к повторной отправке', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const adapter = fakeAdapter({
    sendError: Object.assign(new Error('нет подтверждения'), {
      code: 'CLARIFY_UNKNOWN',
      details: { phase: 'verification_timeout' },
    }),
  });
  await assert.rejects(
    () => clarifyBatch({ queue, adapter, batchId: 'batch_1', fields: ['finish'] }),
    (error) => error.code === 'CLARIFY_UNKNOWN' && Boolean(error.details.clarificationId),
  );
  const active = queue.getActiveClarificationForBatch('batch_1');
  assert.equal(active.status, 'unknown');
  assert.equal(queue.getBatch('batch_1').status, 'clarifying');
  assert.equal(adapter.calls.send.length, 1);

  await assert.rejects(
    () => clarifyBatch({ queue, adapter, batchId: 'batch_1', fields: ['finish'] }),
    { code: 'CLARIFY_UNKNOWN' },
  );
  assert.equal(adapter.calls.send.length, 1, 'повторный вызов не должен отправлять снова');
  assert.equal(queue.getActiveClarificationForBatch('batch_1').status, 'unknown');
});

test('после сбоя уже отправленное уточнение находится в DOM и фиксируется без отправки', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const built = buildClarification(['finish'], {});
  const textHash = crypto.createHash('sha256').update(built.text, 'utf8').digest('hex');
  const { clarification } = queue.createClarificationIntent({
    batchId: 'batch_1',
    fields: built.fields,
    text: built.text,
    textHash,
  });
  queue.markClarificationUnknown(clarification.id);
  const adapter = fakeAdapter({ findResult: { sentMessageId: '902', text: built.text } });
  const result = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['finish'],
  });
  assert.equal(result.recovered, true);
  assert.equal(result.clarification.id, clarification.id);
  assert.equal(result.clarification.sentMessageId, '902');
  assert.equal(adapter.calls.send.length, 0);
  assert.equal(adapter.calls.find.length, 1);
  assert.equal(adapter.calls.find[0].expectedLastIncomingId, '803');
  assert.equal(queue.getDialogState('101').awaitingReply, true);
  assert.equal(queue.getBatch('batch_1').status, 'clarification_sent');
});

test('нельзя запросить dimensions без известного типа ПО', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const adapter = fakeAdapter();
  await assert.rejects(
    () => clarifyBatch({ queue, adapter, batchId: 'batch_1', fields: ['dimensions'], context: {} }),
    { code: 'INVALID_CLARIFICATION' },
  );
  assert.equal(adapter.calls.open.length, 0);
  assert.equal(queue.getActiveClarificationForBatch('batch_1'), null);
  assert.equal(queue.getBatch('batch_1').status, 'pending');
});

test('повтор clarifyBatch без replaceDeleted не трогает уже отправленное уточнение', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const adapter = fakeAdapter();
  const first = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['type', 'finish', 'category'],
  });

  const repeated = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['type', 'category'],
  });

  assert.equal(repeated.recovered, true);
  assert.equal(repeated.clarification.id, first.clarification.id);
  assert.equal(adapter.calls.open.length, 1);
  assert.equal(adapter.calls.find.length, 0);
  assert.equal(adapter.calls.send.length, 1);
});

test('replaceDeleted сохраняет прежнее уточнение, если старый текст ещё есть в диалоге', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const adapter = fakeAdapter();
  const oldBuilt = buildClarification(['type', 'finish', 'category'], {});
  const first = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['type', 'finish', 'category'],
  });
  adapter.findResult = { sentMessageId: '901', text: oldBuilt.text };

  const repeated = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['type', 'category'],
    replaceDeleted: true,
  });

  assert.equal(repeated.recovered, true);
  assert.equal(repeated.clarification.id, first.clarification.id);
  assert.equal(adapter.calls.open.length, 2);
  assert.equal(adapter.calls.find.length, 1);
  assert.equal(adapter.calls.find[0].text, oldBuilt.text);
  assert.equal(adapter.calls.send.length, 1, 'дубль не отправляется, пока старый текст виден');
  assert.equal(queue.getBatch('batch_1').outcome.clarificationId, first.clarification.id);
});

test('replaceDeleted переоткрывает пакет и отправляет новое уточнение только после исчезновения старого', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const adapter = fakeAdapter();
  const oldBuilt = buildClarification(['type', 'finish', 'category'], {});
  const newBuilt = buildClarification(['type', 'category'], {});
  const first = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['type', 'finish', 'category'],
  });

  const repeated = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['type', 'category'],
    replaceDeleted: true,
  });

  assert.equal(repeated.recovered, false);
  assert.notEqual(repeated.clarification.id, first.clarification.id);
  assert.equal(repeated.clarification.status, 'sent');
  assert.equal(repeated.clarification.sentMessageId, '902');
  assert.deepEqual(repeated.clarification.fields, newBuilt.fields);
  assert.equal(repeated.clarification.text, newBuilt.text);
  assert.equal(repeated.batch.status, 'clarification_sent');
  assert.deepEqual(repeated.batch.outcome, {
    clarificationId: repeated.clarification.id,
    fields: newBuilt.fields,
    sentMessageId: '902',
    textHash: crypto.createHash('sha256').update(newBuilt.text, 'utf8').digest('hex'),
  });

  const old = queue.getClarification(first.clarification.id);
  assert.equal(old.status, 'sent');
  assert.equal(old.sentMessageId, '901');
  assert.equal(old.text, oldBuilt.text);
  assert.equal(queue.getActiveClarificationForBatch('batch_1'), null);
  assert.equal(adapter.calls.open.length, 2);
  assert.equal(adapter.calls.find.length, 1);
  assert.equal(adapter.calls.find[0].text, oldBuilt.text);
  assert.equal(adapter.calls.send.length, 2);
  assert.equal(adapter.calls.send[1].text, newBuilt.text);
  const state = queue.getDialogState('101');
  assert.equal(state.lastProcessedMessageId, '803');
  assert.equal(state.awaitingReply, true);
  assert.equal(state.lastClarificationId, repeated.clarification.id);
});

test('replaceDeleted с некорректными полями не открывает диалог и не меняет пакет', async (t) => {
  const queue = tempQueue(t);
  seedBatch(queue);
  const adapter = fakeAdapter();
  const first = await clarifyBatch({
    queue,
    adapter,
    batchId: 'batch_1',
    fields: ['type', 'finish', 'category'],
  });

  await assert.rejects(
    () =>
      clarifyBatch({
        queue,
        adapter,
        batchId: 'batch_1',
        fields: ['dimensions'],
        replaceDeleted: true,
      }),
    { code: 'INVALID_CLARIFICATION' },
  );

  assert.equal(adapter.calls.open.length, 1);
  assert.equal(adapter.calls.find.length, 0);
  assert.equal(adapter.calls.send.length, 1);
  const batch = queue.getBatch('batch_1');
  assert.equal(batch.status, 'clarification_sent');
  assert.equal(batch.outcome.clarificationId, first.clarification.id);
});
