import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DEVICE_TOKEN, INGEST_TOKEN, httpRequest, makeConfig, makeTempDir, postJson, startHub } from './helpers.js';

const PENDING_ID = '2e83a776-025a-4e38-9520-61824eb96875';
const OTHER_ID = 'c91ae5d7-a094-41e7-b482-34318edf448a';
const DONE_ID = 'smoke-task-dispatch-1797851314846';
const SYNTHETIC = '[СИНТЕТИЧЕСКИЙ ТЕСТ]';

function prepareQueue(dir) {
  const queueDb = join(dir, 'queue.sqlite3');
  const db = new DatabaseSync(queueDb);
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      schema_version INTEGER NOT NULL DEFAULT 1,
      kind TEXT NOT NULL DEFAULT 'cabin_rental_request',
      title TEXT NOT NULL,
      brief TEXT NOT NULL,
      requirements_json TEXT NOT NULL,
      uncertainties_json TEXT NOT NULL DEFAULT '[]',
      evidence_json TEXT NOT NULL DEFAULT '{}',
      source_channel TEXT NOT NULL DEFAULT 'bitrix24_chat',
      source_dialog_id TEXT,
      source_dialog_name TEXT,
      source_message_ids_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT 'chat-intake-v1',
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor TEXT,
      occurred_at TEXT NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}'
    );
  `);
  const insert = db.prepare(`
    INSERT INTO tasks (id, idempotency_key, title, brief, requirements_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, '{}', ?, ?, ?)
  `);
  for (const [id, status] of [[PENDING_ID, 'pending_approval'], [OTHER_ID, 'pending_approval'], [DONE_ID, 'completed']]) {
    insert.run(id, `test-${id}`, `${SYNTHETIC} ${status}`, `${SYNTHETIC} описание`, status, '2026-12-21T10:00:00.000Z', '2026-12-21T10:00:00.000Z');
  }
  db.close();
  return queueDb;
}

async function setup(t) {
  const dir = makeTempDir(t);
  const queueDb = prepareQueue(dir);
  return { queueDb, ...(await startHub(t, { config: makeConfig(dir, { queueDb }) })) };
}

function readTask(queueDb, id) {
  const db = new DatabaseSync(queueDb, { readOnly: true });
  try {
    return {
      task: db.prepare('SELECT id, status, updated_at FROM tasks WHERE id = ?').get(id),
      events: db.prepare('SELECT task_id, event_type, actor FROM task_events WHERE task_id = ? ORDER BY id').all(id),
    };
  } finally {
    db.close();
  }
}

test('approve: UUID task transitions once to approved with audit; repeat is idempotent', async (t) => {
  const { queueDb, baseUrl } = await setup(t);
  const path = `/api/v1/tasks/${PENDING_ID}/approve`;

  const first = await postJson(baseUrl, path, {});
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.json, { ok: true, taskId: PENDING_ID, status: 'approved', alreadyApproved: false });
  assert.equal(readTask(queueDb, PENDING_ID).task.status, 'approved');
  const events = readTask(queueDb, PENDING_ID).events;
  assert.equal(events.length, 1);
  assert.equal(events[0].task_id, PENDING_ID);
  assert.equal(events[0].event_type, 'task_approved');
  assert.equal(events[0].actor, 'android-app');
  assert.deepEqual(first.json, { ok: true, taskId: PENDING_ID, status: 'approved', alreadyApproved: false });
  assert.equal(Object.keys(first.json).includes('title'), false);

  const repeated = await postJson(baseUrl, path, {});
  assert.equal(repeated.status, 200, repeated.text);
  assert.deepEqual(repeated.json, { ok: true, taskId: PENDING_ID, status: 'approved', alreadyApproved: true });
  assert.equal(readTask(queueDb, PENDING_ID).events.length, 1);
  // Соседние ожидающие задачи не затрагиваются.
  assert.equal(readTask(queueDb, OTHER_ID).task.status, 'pending_approval');
  assert.equal(readTask(queueDb, OTHER_ID).events.length, 0);
});

test('approve: conflict is 409, missing is 404, invalid transition keeps status and hides no error', async (t) => {
  const { queueDb, baseUrl } = await setup(t);
  const conflict = await postJson(baseUrl, `/api/v1/tasks/${OTHER_ID}/approve`, {});
  assert.equal(conflict.status, 200, conflict.text);
  const db = new DatabaseSync(queueDb);
  db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(OTHER_ID);
  db.close();
  // Повтор после того, как ПК уже передал задачу агенту: 409 и никакого отката.
  const notApprovable = await postJson(baseUrl, `/api/v1/tasks/${OTHER_ID}/approve`, {});
  assert.equal(notApprovable.status, 409, notApprovable.text);
  assert.equal(notApprovable.json.ok, false);
  assert.equal(notApprovable.json.error.code, 'TASK_NOT_APPROVABLE');
  assert.equal(readTask(queueDb, OTHER_ID).task.status, 'in_progress');
  assert.equal(readTask(queueDb, OTHER_ID).events.length, 1);

  const missing = await postJson(baseUrl, '/api/v1/tasks/ffffffff-ffff-4fff-8fff-ffffffffffff/approve', {});
  assert.equal(missing.status, 404, missing.text);
  assert.equal(missing.json.error.code, 'TASK_NOT_FOUND');
  const completed = await postJson(baseUrl, `/api/v1/tasks/${DONE_ID}/approve`, {});
  assert.equal(completed.status, 409, completed.text);
  assert.equal(completed.json.error.code, 'TASK_NOT_APPROVABLE');
  assert.equal(readTask(queueDb, DONE_ID).task.status, 'completed');
});

test('approve: device token and HTTP method/content validation; no mutation on rejected requests', async (t) => {
  const { queueDb, baseUrl } = await setup(t);
  const path = `/api/v1/tasks/${PENDING_ID}/approve`;
  for (const token of ['', 'wrong-token', INGEST_TOKEN]) {
    const denied = await postJson(baseUrl, path, {}, token);
    assert.equal(denied.status, 401, denied.text);
    assert.equal(denied.json.error.code, 'UNAUTHORIZED');
  }
  assert.equal(readTask(queueDb, PENDING_ID).task.status, 'pending_approval');

  const wrongMethod = await httpRequest(baseUrl, path, { headers: { Authorization: `Bearer ${DEVICE_TOKEN}` } });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'POST');
  assert.equal(wrongMethod.json.error.code, 'METHOD_NOT_ALLOWED');

  const wrongType = await httpRequest(baseUrl, path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${DEVICE_TOKEN}`, 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.json.error.code, 'UNSUPPORTED_MEDIA_TYPE');

  for (const body of ['{', 'null', '[]']) {
    const rejected = await httpRequest(baseUrl, path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${DEVICE_TOKEN}`, 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(rejected.status, body === '{' ? 400 : 422, rejected.text);
    assert.equal(rejected.json.ok, false);
  }
  const traversal = await postJson(baseUrl, '/api/v1/tasks/..%2Fother/approve', {});
  assert.equal(traversal.status, 400, traversal.text);
  assert.equal(traversal.json.error.code, 'VALIDATION_ERROR');
  assert.equal(readTask(queueDb, PENDING_ID).task.status, 'pending_approval');
  assert.equal(readTask(queueDb, PENDING_ID).events.length, 0);
});
