import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openQueue } from '../src/queue/queue.js';
import { makeBatchId, messagesAfterCursor, scanInbox } from '../src/app/scanner.js';

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-intake-scan-'));
  const queue = openQueue(path.join(dir, 'queue.sqlite3'));
  t.after(() => {
    queue.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return queue;
}

function message(id, direction, text, extra = {}) {
  return {
    id: String(id),
    direction,
    dateLabel: 'Сегодня',
    timeLabel: '10:00',
    text,
    kind: 'text',
    attachment: false,
    ...extra,
  };
}

function fakeAdapter(dialogs, initialRecent = null) {
  const opened = [];
  let current = null;
  return {
    opened,
    async listRecent() {
      return (
        initialRecent || [
          { id: '101', isPrivate: true, name: 'Менеджер', unread: false, muted: false, pinned: false, selected: false, lastActivity: '10:00' },
          { id: '67302', isPrivate: true, name: 'Заметки', unread: false, muted: false, pinned: false, selected: false, lastActivity: '09:00' },
          { id: 'chat5', isPrivate: false, name: 'Группа', unread: true, muted: false, pinned: false, selected: false, lastActivity: '10:05' },
        ]
      );
    },
    async openDialog(id) {
      opened.push(id);
      if (!(id in dialogs)) throw Object.assign(new Error('not found'), { code: 'DIALOG_NOT_FOUND' });
      current = dialogs[id];
      if (typeof current === 'function') current = current();
      if (current instanceof Error) throw current;
      return this.readOpenDialog();
    },
    async readOpenDialog() {
      return {
        title: 'Менеджер',
        profileUserId: null,
        ...current,
      };
    },
  };
}

test('messagesAfterCursor использует позицию курсора, а при вытеснении — числовой ID', () => {
  const list = [message(10, 'incoming', 'a'), message(11, 'outgoing', 'b'), message(12, 'incoming', 'c')];
  assert.deepEqual(messagesAfterCursor(list, '11').map((item) => item.id), ['12']);
  assert.deepEqual(messagesAfterCursor(list, '8').map((item) => item.id), ['10', '11', '12']);
  assert.deepEqual(messagesAfterCursor(list, '12').map((item) => item.id), []);
});

test('первый scan ставит только baseline и не создаёт задачу для старой истории', async (t) => {
  const queue = tempDb(t);
  const dialog = {
    profileUserId: '101',
    title: 'Менеджер',
    messages: [message(801, 'incoming', 'старое'), message(802, 'outgoing', 'наш ответ')],
  };
  const adapter = fakeAdapter({ '101': dialog });
  const result = await scanInbox({
    adapter,
    queue,
    config: { selfDialogId: '67302' },
    now: () => '2026-12-21T10:00:00.000Z',
  });
  assert.deepEqual(adapter.opened, ['101']);
  assert.equal(result.summary.dialogsScanned, 1);
  assert.equal(result.summary.baselined, 1);
  assert.equal(result.summary.batchesCreated, 0);
  assert.equal(queue.getDialogState('101').lastProcessedMessageId, '802');
  assert.equal(queue.listPendingBatches().length, 0);
  assert.equal(adapter.opened.includes('67302'), false);
  assert.equal(adapter.opened.includes('chat5'), false);
  assert.deepEqual(result.pending, []);
});

test('пустой диалог получает cursor 0, не переbaseline-ится и ловит первое новое сообщение', async (t) => {
  const queue = tempDb(t);
  const dialog = { profileUserId: '101', title: 'Менеджер', messages: [] };
  const adapter = fakeAdapter({ '101': dialog });
  const first = await scanInbox({ adapter, queue, config: { selfDialogId: '67302' } });
  assert.equal(first.summary.baselined, 1);
  assert.equal(first.summary.batchesCreated, 0);
  assert.equal(queue.getDialogState('101').lastProcessedMessageId, '0');

  const second = await scanInbox({ adapter, queue, config: { selfDialogId: '67302' } });
  assert.equal(second.summary.baselined, 0);
  assert.equal(second.summary.batchesCreated, 0);

  dialog.messages.push(message(900, 'incoming', 'Нужна бытовка БК-2'));
  const third = await scanInbox({ adapter, queue, config: { selfDialogId: '67302' } });
  assert.equal(third.summary.baselined, 0);
  assert.equal(third.summary.batchesCreated, 1);
  assert.deepEqual(third.pending[0].triggerMessageIds, ['900']);
});

test('новые входящие создают pending batch с контекстом переписки и новыми trigger ids', async (t) => {
  const queue = tempDb(t);
  const dialog = {
    profileUserId: '101',
    title: 'Менеджер Аренды',
    messages: [
      message(801, 'incoming', 'Нужна бытовка БК-2'),
      message(802, 'outgoing', 'Какая отделка?'),
      message(803, 'incoming', 'Не знаю'),
    ],
  };
  queue.setDialogBaseline({ dialogId: '101', dialogName: 'Менеджер', lastMessageId: '802' });
  const adapter = fakeAdapter({ '101': dialog });
  const result = await scanInbox({
    adapter,
    queue,
    config: { selfDialogId: '67302' },
    now: () => '2026-12-21T10:05:00.000Z',
  });
  assert.equal(result.summary.batchesCreated, 1);
  assert.equal(result.pending.length, 1);
  const batch = result.pending[0];
  assert.equal(batch.id, makeBatchId('101', ['803']));
  assert.equal(batch.dialogId, '101');
  assert.equal(batch.dialogName, 'Менеджер Аренды');
  assert.deepEqual(batch.triggerMessageIds, ['803']);
  assert.equal(batch.lastTriggerMessageId, '803');
  assert.equal(batch.messages.length, 3);
  assert.deepEqual(batch.messages.map((item) => item.id), ['801', '802', '803']);
  assert.equal(queue.listTasks().length, 0);
});

test('исходящее уточнение после курсора не создаёт пакет, а следующий ответ менеджера создаёт', async (t) => {
  const queue = tempDb(t);
  const dialog = {
    profileUserId: '14',
    title: 'Менеджер',
    messages: [
      message(18, 'system', 'Служебное'),
      message(22, 'incoming', 'Нужны 2 бытовки'),
      message('da0f4832-ed6e-4c71-9654-886c47740c6d', 'outgoing', 'Подскажите тип и отделку'),
    ],
  };
  queue.setDialogBaseline({ dialogId: '14', dialogName: 'Менеджер', lastMessageId: '22' });
  const adapter = fakeAdapter({ '14': dialog }, [
    { id: '14', isPrivate: true, name: 'Менеджер', unread: false, muted: false, pinned: false, selected: false, lastActivity: '11:25' },
  ]);
  const afterClarification = await scanInbox({ adapter, queue, config: {} });
  assert.equal(afterClarification.summary.batchesCreated, 0);
  assert.equal(queue.listPendingBatches().length, 0);

  dialog.messages.push(message(25, 'incoming', 'БК-2, ЛДСП, Обычная'));
  const afterReply = await scanInbox({ adapter, queue, config: {} });
  assert.equal(afterReply.summary.batchesCreated, 1);
  assert.deepEqual(afterReply.pending[0].triggerMessageIds, ['25']);
  assert.equal(afterReply.pending[0].lastTriggerMessageId, '25');
  assert.deepEqual(
    afterReply.pending[0].messages.map((item) => item.id),
    ['18', '22', 'da0f4832-ed6e-4c71-9654-886c47740c6d', '25'],
  );
});

test('заглушки «Сообщение удалено» не считаются входящими и не попадают в контекст как запросы', async (t) => {
  const queue = tempDb(t);
  const dialog = {
    profileUserId: '14',
    title: 'Менеджер',
    messages: [
      message(18, 'system', 'Служебное'),
      message(22, 'incoming', 'Нужны 2 бытовки'),
    ],
  };
  queue.setDialogBaseline({ dialogId: '14', dialogName: 'Менеджер', lastMessageId: '22' });
  const adapter = fakeAdapter({ '14': dialog }, [
    { id: '14', isPrivate: true, name: 'Менеджер', unread: false, muted: false, pinned: false, selected: false, lastActivity: '12:26' },
  ]);

  dialog.messages.push(message(34, 'incoming', '', { kind: 'deleted' }));
  const onlyDeleted = await scanInbox({ adapter, queue, config: {} });
  assert.equal(onlyDeleted.summary.batchesCreated, 0);
  assert.deepEqual(onlyDeleted.pending, []);
  assert.equal(queue.listPendingBatches().length, 0);

  dialog.messages.push(message(36, 'incoming', 'Нужны 2 бытовки в спб, лдсп или осб'));
  const withReal = await scanInbox({ adapter, queue, config: {} });
  assert.equal(withReal.summary.batchesCreated, 1);
  assert.deepEqual(withReal.pending[0].triggerMessageIds, ['36']);
  assert.equal(withReal.pending[0].lastTriggerMessageId, '36');
  assert.deepEqual(
    withReal.pending[0].messages.map((item) => item.id),
    ['18', '22', '36'],
  );
});

test('повторный scan не дублирует batch, а после skip следующий ответ даёт новый пакет', async (t) => {
  const queue = tempDb(t);
  const dialog = {
    profileUserId: '101',
    title: 'Менеджер',
    messages: [
      message(801, 'incoming', 'вопрос 1'),
      message(802, 'incoming', 'вопрос 2'),
    ],
  };
  queue.setDialogBaseline({ dialogId: '101', dialogName: 'Менеджер', lastMessageId: '800' });
  const adapter = fakeAdapter({ '101': dialog });
  const first = await scanInbox({ adapter, queue, config: { selfDialogId: '67302' } });
  assert.deepEqual(first.pending[0].triggerMessageIds, ['801', '802']);

  dialog.messages.push(message(803, 'incoming', 'вопрос 3'));
  const beforeDecision = await scanInbox({ adapter, queue, config: { selfDialogId: '67302' } });
  assert.equal(beforeDecision.summary.batchesExisting, 1);
  assert.equal(beforeDecision.summary.batchesCreated, 0);
  assert.equal(queue.listPendingBatches().length, 1);
  assert.equal(queue.getBatch(first.pending[0].id).lastTriggerMessageId, '802');

  queue.markBatchSkipped(first.pending[0].id, { reason: 'not_a_request' });
  const afterDecision = await scanInbox({ adapter, queue, config: { selfDialogId: '67302' } });
  assert.equal(afterDecision.summary.batchesCreated, 1);
  const second = afterDecision.pending[0];
  assert.notEqual(second.id, first.pending[0].id);
  assert.deepEqual(second.triggerMessageIds, ['803']);
  assert.deepEqual(second.messages.map((item) => item.id), ['801', '802', '803']);
});

test('ошибка одного диалога не скрывает остальные и не печатает тексты', async (t) => {
  const queue = tempDb(t);
  queue.setDialogBaseline({ dialogId: '101', dialogName: 'A', lastMessageId: '801' });
  queue.setDialogBaseline({ dialogId: '202', dialogName: 'B', lastMessageId: '900' });
  const adapter = fakeAdapter({
    '101': Object.assign(new Error('dialogue secret text'), { code: 'NAVIGATION_FAILED' }),
    '202': {
      profileUserId: '202',
      title: 'B',
      messages: [message(900, 'outgoing', 'old'), message(901, 'incoming', 'new request')],
    },
  }, [
    { id: '101', isPrivate: true, name: 'A', unread: false, muted: false, pinned: false, selected: false, lastActivity: '10:00' },
    { id: '202', isPrivate: true, name: 'B', unread: true, muted: false, pinned: false, selected: false, lastActivity: '10:01' },
  ]);
  const result = await scanInbox({ adapter, queue, config: { selfDialogId: '67302' } });
  assert.equal(result.summary.errors.length, 1);
  assert.equal(result.summary.errors[0].dialogId, '101');
  assert.equal(result.summary.errors[0].code, 'NAVIGATION_FAILED');
  assert.equal(JSON.stringify(result.summary).includes('secret'), false);
  assert.equal(result.summary.batchesCreated, 1);
  assert.equal(result.pending[0].dialogId, '202');
});

test('scanLimit ограничивает число открываемых личных диалогов для ручной приёмки', async (t) => {
  const queue = tempDb(t);
  const adapter = fakeAdapter({
    '101': { profileUserId: '101', title: 'A', messages: [message(1, 'incoming', 'x')] },
    '202': { profileUserId: '202', title: 'B', messages: [message(2, 'incoming', 'y')] },
  });
  const result = await scanInbox({
    adapter,
    queue,
    config: { selfDialogId: '67302', scanLimit: 1 },
    now: () => '2026-12-21T10:00:00.000Z',
  });
  assert.equal(result.summary.dialogsScanned, 1);
  assert.deepEqual(adapter.opened, ['101']);
});
