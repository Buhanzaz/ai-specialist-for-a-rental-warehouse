import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { openQueue } from '../../chat-intake/src/queue/queue.js';
import { openDispatchStore } from '../src/store.js';
import { seedTask, tempDb } from './helpers.js';

function clock(start = 0) {
  let n = start;
  return () => new Date(Date.UTC(2026, 11, 21, 11, 0, n++)).toISOString();
}

test('approval is explicit, idempotent and appends a task event', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const task = seedTask(dbPath);
  assert.equal(task.status, 'pending_approval');

  const store = openDispatchStore(dbPath, { now: clock() });
  t.after(() => store.close());
  const first = store.approveTask(task.id, { actor: 'owner' });
  assert.equal(first.changed, true);
  assert.equal(first.task.status, 'approved');
  const second = store.approveTask(task.id, { actor: 'owner' });
  assert.equal(second.changed, false);
  assert.equal(second.task.updatedAt, first.task.updatedAt);

  const events = store.getTaskEvents(task.id);
  assert.equal(events.filter((event) => event.eventType === 'task_approved').length, 1);
  assert.equal(events.at(-1).actor, 'owner');
  assert.throws(() => store.approveTask('missing-id'), (error) => error.code === 'TASK_NOT_FOUND');

  const queue = openQueue(dbPath);
  t.after(() => queue.close());
  t.after(cleanup);
  assert.equal(typeof queue.approve, 'undefined');
  assert.equal(queue.getTask(task.id).status, 'approved');
});

test('only pending_approval can be approved', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const task = seedTask(dbPath);
  const store = openDispatchStore(dbPath, { now: clock() });
  t.after(() => store.close());
  t.after(cleanup);
  store.approveTask(task.id);
  const claimed = store.claimNextApproved({
    workerId: 'test-worker',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  assert.equal(claimed.task.id, task.id);
  assert.equal(claimed.task.status, 'in_progress');
  assert.throws(
    () => store.approveTask(task.id),
    (error) => error.code === 'INVALID_TASK_TRANSITION' && error.details?.status === 'in_progress',
  );
});

test('claim returns oldest approved task once across store instances', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const first = seedTask(dbPath, { title: 'Первая', createdAt: '2026-12-21T10:00:01.000Z' });
  const second = seedTask(dbPath, { title: 'Вторая', createdAt: '2026-12-21T10:00:02.000Z' });
  seedTask(dbPath, { title: 'Не подтверждена', createdAt: '2026-12-21T09:00:00.000Z' });
  const a = openDispatchStore(dbPath, { now: clock() });
  const b = openDispatchStore(dbPath, { now: clock(20) });
  t.after(() => { a.close(); b.close(); });
  t.after(cleanup);
  a.approveTask(first.id);
  a.approveTask(second.id);

  const claimA = a.claimNextApproved({
    workerId: 'worker-a',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  const claimB = b.claimNextApproved({
    workerId: 'worker-b',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  assert.equal(claimA.task.id, first.id);
  assert.equal(claimB.task.id, second.id);
  assert.equal(claimA.dispatch.status, 'starting');
  assert.equal(claimA.dispatch.attempt, 1);
  assert.equal(claimA.task.status, 'in_progress');
  assert.equal(a.claimNextApproved({
    workerId: 'worker-a',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  }), null);
  assert.equal(a.listTasks({ status: 'pending_approval' }).length, 1);
  assert.deepEqual(
    a.getTaskEvents(first.id).map((event) => event.eventType),
    ['task_created', 'task_approved', 'agent_dispatch_started'],
  );
});

test('running, completed and failed outcomes are persisted with events', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const done = seedTask(dbPath, { createdAt: '2026-12-21T10:00:01.000Z' });
  const failed = seedTask(dbPath, { createdAt: '2026-12-21T10:00:02.000Z' });
  const store = openDispatchStore(dbPath, { now: clock() });
  t.after(() => store.close());
  t.after(cleanup);
  store.approveTask(done.id);
  store.approveTask(failed.id);
  const first = store.claimNextApproved({
    workerId: 'worker',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  const recorded = store.markDispatchRunning(first.dispatch.id, { childSessionId: 'child-1' });
  assert.equal(recorded.status, 'running');
  assert.equal(recorded.childSessionId, 'child-1');
  const completed = store.finishDispatch(first.dispatch.id, {
    status: 'completed',
    resultText: 'Проверено: подходящий вариант найден.',
  });
  assert.equal(completed.dispatch.status, 'completed');
  assert.equal(completed.task.status, 'completed');
  assert.match(completed.dispatch.resultText, /подходящий вариант/);
  assert.equal(completed.dispatch.finishedAt !== null, true);

  const second = store.claimNextApproved({
    workerId: 'worker',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  store.markDispatchRunning(second.dispatch.id, { childSessionId: 'child-2' });
  const failure = store.finishDispatch(second.dispatch.id, {
    status: 'failed',
    errorCode: 'SUBAGENT_ERROR',
    errorMessage: 'transport unavailable',
    resultJson: { stopReason: 'error', diagnostic: 'transport unavailable' },
  });
  assert.equal(failure.task.status, 'failed');
  assert.equal(failure.dispatch.errorCode, 'SUBAGENT_ERROR');
  assert.equal(failure.dispatch.errorMessage, 'transport unavailable');
  assert.deepEqual(
    store.getTaskEvents(failed.id).map((event) => event.eventType),
    ['task_created', 'task_approved', 'agent_dispatch_started', 'agent_started', 'agent_dispatch_failed'],
  );
  assert.equal(store.finishDispatch(second.dispatch.id, {
    status: 'failed', errorCode: 'AGAIN', errorMessage: 'duplicate',
  }).dispatch.errorCode, 'SUBAGENT_ERROR');
  assert.throws(() => store.finishDispatch(first.dispatch.id, {
    status: 'failed', errorCode: 'X', errorMessage: 'conflicting final status',
  }), (error) => error.code === 'DISPATCH_ALREADY_FINISHED');
  assert.equal(store.listDispatches(done.id).length, 1);
});

test('startup recovery fails only interrupted dispatches and leaves terminal rows', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const task = seedTask(dbPath);
  const store = openDispatchStore(dbPath, { now: clock() });
  t.after(() => store.close());
  t.after(cleanup);
  store.approveTask(task.id);
  const claim = store.claimNextApproved({
    workerId: 'dead-worker',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  assert.equal(store.recoverInterruptedDispatches({ reason: 'runtime restarted' }).length, 1);
  const recovered = store.getDispatch(claim.dispatch.id);
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.errorCode, 'DISPATCH_INTERRUPTED');
  assert.equal(store.getTask(task.id).status, 'failed');
  assert.equal(store.recoverInterruptedDispatches({ reason: 'again' }).length, 0);
});

test('missing database is rejected without creating an empty file', (t) => {
  const { dir, cleanup } = tempDb(t);
  t.after(cleanup);
  const missing = `${dir}\\does-not-exist.sqlite3`;
  assert.throws(() => openDispatchStore(missing), (error) => error.code === 'DISPATCH_STORE_NOT_FOUND');
  assert.equal(existsSync(missing), false);
});

test('explicit requeue preserves failed attempts and guards completed or active tasks', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const task = seedTask(dbPath);
  const store = openDispatchStore(dbPath, { now: clock() });
  t.after(() => store.close());
  t.after(cleanup);
  store.approveTask(task.id);
  const first = store.claimNextApproved({
    workerId: 'worker',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  assert.throws(() => store.requeueTask(task.id, { reason: 'too early' }),
    (error) => error.code === 'INVALID_TASK_TRANSITION');
  store.finishDispatch(first.dispatch.id, {
    status: 'failed', errorCode: 'TASK_BLOCKED', errorMessage: 'authorization missing',
  });
  assert.throws(() => store.requeueTask(task.id), (error) => error.code === 'INVALID_INPUT');
  const requeued = store.requeueTask(task.id, { reason: 'retry after access fix', actor: 'owner' });
  assert.equal(requeued.changed, true);
  assert.equal(requeued.task.status, 'approved');
  assert.equal(store.requeueTask(task.id, { reason: 'idempotent' }).changed, false);
  const second = store.claimNextApproved({
    workerId: 'worker',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  assert.equal(second.dispatch.attempt, 2);
  assert.equal(store.listDispatches(task.id)[0].errorCode, 'TASK_BLOCKED');
  store.finishDispatch(second.dispatch.id, { status: 'completed', resultText: 'done' });
  assert.throws(() => store.requeueTask(task.id, { reason: 'do not retry success' }),
    (error) => error.code === 'INVALID_TASK_TRANSITION');
  const reopened = store.requeueTask(task.id, { reason: 'reviewed stale success', allowCompleted: true });
  assert.equal(reopened.task.status, 'approved');
  assert.deepEqual(store.getTaskEvents(task.id).map((event) => event.eventType), [
    'task_created', 'task_approved', 'agent_dispatch_started',
    'agent_dispatch_failed', 'task_requeued', 'agent_dispatch_started',
    'agent_dispatch_completed', 'task_requeued',
  ]);
});

test('reply delivery lifecycle returns mapped rows for enqueue, claim and finish', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const task = seedTask(dbPath);
  const store = openDispatchStore(dbPath, { now: clock() });
  t.after(() => store.close());
  t.after(cleanup);
  store.approveTask(task.id);
  const claimedTask = store.claimNextApproved({
    workerId: 'worker',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  store.markDispatchRunning(claimedTask.dispatch.id, { childSessionId: 'child' });
  store.finishDispatch(claimedTask.dispatch.id, { status: 'completed', resultText: 'Готово' });
  const enqueued = store.enqueueDelivery(claimedTask.dispatch.id, { text: 'Ответ клиенту' });
  assert.equal(enqueued.created, true);
  assert.equal(typeof enqueued.delivery.id, 'string');
  assert.equal(enqueued.delivery.taskId, task.id);
  assert.equal(enqueued.delivery.dialogId, task.sourceDialogId);
  const claimed = store.claimNextDelivery();
  assert.equal(claimed.id, enqueued.delivery.id);
  assert.equal(claimed.attempts, 1);
  const finished = store.finishDelivery(claimed.id, {
    status: 'delivered',
    sentMessageId: 'outbound-1',
  });
  assert.equal(finished.id, claimed.id);
  assert.equal(finished.status, 'delivered');
  assert.equal(finished.sentMessageId, 'outbound-1');
});

test('operator supplement keeps the original reply and queues one additional delivery', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const task = seedTask(dbPath);
  const store = openDispatchStore(dbPath, { now: clock() });
  t.after(() => store.close());
  t.after(cleanup);
  store.approveTask(task.id);
  const claimedTask = store.claimNextApproved({
    workerId: 'worker', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low',
  });
  store.markDispatchRunning(claimedTask.dispatch.id, { childSessionId: 'child' });
  store.finishDispatch(claimedTask.dispatch.id, { status: 'completed', resultText: 'Готово' });
  const original = store.enqueueDelivery(claimedTask.dispatch.id, { text: 'Первоначальный ответ' });
  store.claimNextDelivery();
  store.finishDelivery(original.delivery.id, { status: 'delivered', sentMessageId: 'outbound-1' });

  const supplement = store.enqueueSupplement(task.id, { text: 'Дополнение со ссылкой' });
  assert.equal(supplement.created, true);
  assert.notEqual(supplement.delivery.dispatchId, claimedTask.dispatch.id);
  assert.equal(supplement.delivery.status, 'pending');
  assert.equal(store.getDelivery(original.delivery.id).text, 'Первоначальный ответ');
  assert.equal(store.getDelivery(original.delivery.id).status, 'delivered');
  const manual = store.getDispatch(supplement.delivery.dispatchId);
  assert.equal(manual.attempt, 2);
  assert.equal(manual.workerId, 'manual-followup');
  assert.equal(manual.status, 'completed');
  assert.equal(store.getTask(task.id).status, 'completed');

  const claimed = store.claimNextDelivery();
  assert.equal(claimed.id, supplement.delivery.id);
  assert.equal(claimed.text, 'Дополнение со ссылкой');
  store.finishDelivery(claimed.id, { status: 'delivered', sentMessageId: 'outbound-2' });
  assert.equal(store.getLatestDelivery(task.id).id, supplement.delivery.id);
  assert.equal(store.getLatestDelivery(task.id).status, 'delivered');
  assert.equal(store.getTaskEvents(task.id).at(-1).eventType, 'manual_followup_queued');
  assert.throws(() => store.enqueueSupplement(task.id, { text: '' }),
    (error) => error.code === 'INVALID_INPUT');
});
