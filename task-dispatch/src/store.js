import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS task_dispatches (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  worker_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL,
  subagent_provider TEXT NOT NULL DEFAULT 'spawn',
  child_session_id TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('starting','running','completed','failed')),
  result_text TEXT,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (task_id, attempt)
);

CREATE INDEX IF NOT EXISTS idx_task_dispatches_task ON task_dispatches(task_id, attempt);
CREATE INDEX IF NOT EXISTS idx_task_dispatches_status ON task_dispatches(status, created_at);

CREATE TABLE IF NOT EXISTS task_deliveries (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  dispatch_id TEXT NOT NULL UNIQUE REFERENCES task_dispatches(id) ON DELETE RESTRICT,
  dialog_id TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending','sending','delivered','retryable','unknown','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error_code TEXT,
  sent_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_task_deliveries_status
  ON task_deliveries(status, next_attempt_at, created_at);
`;

export class DispatchError extends Error {
  constructor(code, message = code, details = undefined) {
    super(message);
    this.name = 'DispatchError';
    this.code = code;
    this.details = details;
  }
}

function required(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DispatchError('INVALID_INPUT', `${name} must be a non-empty string`, { field: name });
  }
  return value.trim();
}

function mapTask(row) {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    schemaVersion: row.schema_version,
    kind: row.kind,
    title: row.title,
    brief: row.brief,
    requirements: JSON.parse(row.requirements_json),
    uncertainties: JSON.parse(row.uncertainties_json),
    evidence: JSON.parse(row.evidence_json),
    sourceChannel: row.source_channel,
    sourceDialogId: row.source_dialog_id,
    sourceDialogName: row.source_dialog_name,
    sourceMessageIds: JSON.parse(row.source_message_ids_json),
    createdBy: row.created_by,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEvent(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    eventType: row.event_type,
    actor: row.actor,
    occurredAt: row.occurred_at,
    data: JSON.parse(row.data_json),
  };
}

function mapDispatch(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    attempt: row.attempt,
    workerId: row.worker_id,
    provider: row.provider,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    subagentProvider: row.subagent_provider,
    childSessionId: row.child_session_id,
    status: row.status,
    resultText: row.result_text,
    resultJson: row.result_json === null ? null : JSON.parse(row.result_json),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

function mapDelivery(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    dispatchId: row.dispatch_id,
    dialogId: row.dialog_id,
    text: row.text,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastErrorCode: row.last_error_code,
    sentMessageId: row.sent_message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at,
  };
}

/**
 * Orchestrator-side persistence layered on the first agent's SQLite queue.
 * It owns approval and execution transitions without giving TaskQueue any
 * authority to approve tasks itself.
 */
export function openDispatchStore(dbPath, options = {}) {
  required(dbPath, 'dbPath');
  if (dbPath !== ':memory:' && !existsSync(resolve(dbPath))) {
    throw new DispatchError('DISPATCH_STORE_NOT_FOUND', 'очередь задач ещё не создана; сначала запустите chat-intake', {
      dbPath,
    });
  }
  const nowFn = options.now ?? (() => new Date().toISOString());
  if (typeof nowFn !== 'function') throw new DispatchError('INVALID_INPUT', 'options.now must be a function');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 10000;');
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  const tasksTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
    .get();
  if (!tasksTable) {
    db.close();
    throw new DispatchError('DISPATCH_STORE_NOT_FOUND', 'база не является очередью chat-intake', { dbPath });
  }
  db.exec(SCHEMA);
  return new DispatchStore(db, nowFn);
}

class DispatchStore {
  constructor(db, nowFn) {
    this.db = db;
    this.nowFn = nowFn;
    this.closed = false;
  }

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  _now() {
    return this.nowFn();
  }

  _immediate(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite could already have rolled the transaction back.
      }
      throw error;
    }
  }

  _taskRow(id) {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  }

  _dispatchRow(id) {
    return this.db.prepare('SELECT * FROM task_dispatches WHERE id = ?').get(id);
  }

  _appendEvent(taskId, eventType, actor, occurredAt, data) {
    this.db
      .prepare(
        'INSERT INTO task_events (task_id, event_type, actor, occurred_at, data_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(taskId, eventType, actor, occurredAt, JSON.stringify(data ?? {}));
  }

  getTask(id) {
    required(id, 'id');
    const row = this._taskRow(id);
    return row ? mapTask(row) : null;
  }

  listTasks(options = {}) {
    const { status } = options;
    if (status !== undefined) {
      return this.db
        .prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC, id ASC')
        .all(status)
        .map(mapTask);
    }
    return this.db.prepare('SELECT * FROM tasks ORDER BY created_at ASC, id ASC').all().map(mapTask);
  }

  getTaskEvents(taskId) {
    required(taskId, 'taskId');
    return this.db
      .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC')
      .all(taskId)
      .map(mapEvent);
  }

  getDispatch(id) {
    required(id, 'id');
    const row = this._dispatchRow(id);
    return row ? mapDispatch(row) : null;
  }

  listDispatches(taskId) {
    required(taskId, 'taskId');
    return this.db
      .prepare('SELECT * FROM task_dispatches WHERE task_id = ? ORDER BY attempt ASC, created_at ASC')
      .all(taskId)
      .map(mapDispatch);
  }

  getDelivery(id) {
    required(id, 'id');
    const row = this.db.prepare('SELECT * FROM task_deliveries WHERE id = ?').get(id);
    return row ? mapDelivery(row) : null;
  }

  getDeliveryByDispatch(dispatchId) {
    required(dispatchId, 'dispatchId');
    const row = this.db.prepare('SELECT * FROM task_deliveries WHERE dispatch_id = ?').get(dispatchId);
    return row ? mapDelivery(row) : null;
  }

  getLatestDelivery(taskId) {
    required(taskId, 'taskId');
    const row = this.db
      .prepare('SELECT * FROM task_deliveries WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(taskId);
    return row ? mapDelivery(row) : null;
  }

  listDeliveries(options = {}) {
    if (options.status !== undefined) {
      const allowed = ['pending', 'sending', 'delivered', 'retryable', 'unknown', 'failed'];
      if (!allowed.includes(options.status)) {
        throw new DispatchError('INVALID_INPUT', 'неизвестный статус доставки');
      }
      return this.db
        .prepare('SELECT * FROM task_deliveries WHERE status = ? ORDER BY created_at ASC, rowid ASC')
        .all(options.status)
        .map(mapDelivery);
    }
    return this.db
      .prepare('SELECT * FROM task_deliveries ORDER BY created_at ASC, rowid ASC')
      .all()
      .map(mapDelivery);
  }

  /**
   * Durable outbox для ответа клиенту. Один запуск субагента даёт не более
   * одного исходящего сообщения; повторный вызов возвращает существующую
   * запись и не создаёт дубль.
   */
  enqueueDelivery(dispatchId, options = {}) {
    required(dispatchId, 'dispatchId');
    const text = required(options.text, 'text');
    return this._immediate(() => {
      const dispatch = this._dispatchRow(dispatchId);
      if (!dispatch) {
        throw new DispatchError('DISPATCH_NOT_FOUND', 'запуск задачи не найден', { dispatchId });
      }
      if (dispatch.status !== 'completed' && dispatch.status !== 'failed') {
        throw new DispatchError('DISPATCH_ACTIVE', 'нельзя поставить в доставку ответ незавершённого запуска', {
          dispatchId,
          status: dispatch.status,
        });
      }
      const existing = this.db
        .prepare('SELECT * FROM task_deliveries WHERE dispatch_id = ?')
        .get(dispatchId);
      if (existing) return { delivery: mapDelivery(existing), created: false };
      return this._insertDeliveryUnsafe(dispatch, options.dialogId, text, this._now());
    });
  }

  /**
   * Операторское дополнение к уже доставленному ответу (например, забытая
   * клиентская ссылка). Это не новый запуск ИИ: создаётся отдельная запись с
   * явной ролью manual-followup, чтобы исходный ответ и его аудит не менялись,
   * а транспорт, повторные попытки и история Android оставались общими.
   */
  enqueueSupplement(taskId, options = {}) {
    required(taskId, 'taskId');
    const text = required(options.text, 'text');
    return this._immediate(() => {
      const task = this._taskRow(taskId);
      if (!task) throw new DispatchError('TASK_NOT_FOUND', 'задача не найдена', { taskId });
      const previous = this.db
        .prepare('SELECT MAX(attempt) AS attempt FROM task_dispatches WHERE task_id = ?')
        .get(taskId);
      if (!previous || previous.attempt == null) {
        throw new DispatchError('TASK_NOT_STARTED', 'у задачи ещё не было запуска исполнителя', { taskId });
      }
      if (task.status !== 'completed') {
        throw new DispatchError('INVALID_TASK_TRANSITION', 'дополнение доступно только к завершённой задаче', {
          taskId,
          status: task.status,
        });
      }
      const now = this._now();
      const dispatchId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO task_dispatches
             (id, task_id, attempt, worker_id, provider, model, reasoning_effort,
              subagent_provider, status, result_text, created_at, started_at,
              finished_at, updated_at)
           VALUES (?, ?, ?, 'manual-followup', 'owner', 'manual', 'none',
                   'none', 'completed', ?, ?, ?, ?, ?)`,
        )
        .run(dispatchId, taskId, previous.attempt + 1, 'Дополнение оператора к ответу', now, now, now, now);
      this._appendEvent(taskId, 'manual_followup_queued', 'owner', now, { dispatchId });
      return this._insertDeliveryUnsafe(this._dispatchRow(dispatchId), undefined, text, now);
    });
  }

  _insertDeliveryUnsafe(dispatch, explicitDialogId, text, now) {
    const task = this._taskRow(dispatch.task_id);
    const dialogId = required(explicitDialogId ?? task?.source_dialog_id, 'dialogId');
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO task_deliveries
           (id, task_id, dispatch_id, dialog_id, text, status, attempts,
            next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .run(id, dispatch.task_id, dispatch.id, dialogId, text, now, now, now);
    return { delivery: this.getDelivery(id), created: true };
  }

  /**
   * Атомарно занимает одну готовую доставку. Повторный запуск после падения
   * не считается нормальным повтором: оставшиеся sending переводятся в
   * unknown отдельным recover-методом.
   */
  claimNextDelivery() {
    return this._immediate(() => {
      const now = this._now();
      const row = this.db
        .prepare(
          `SELECT * FROM task_deliveries
           WHERE status IN ('pending','retryable') AND next_attempt_at <= ?
           ORDER BY created_at ASC, rowid ASC LIMIT 1`,
        )
        .get(now);
      if (!row) return null;
      const updated = this.db
        .prepare(
          `UPDATE task_deliveries
           SET status = 'sending', attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status IN ('pending','retryable')`,
        )
        .run(now, row.id);
      if (Number(updated.changes) !== 1) return null;
      return this.getDelivery(row.id);
    });
  }

  finishDelivery(id, options = {}) {
    required(id, 'id');
    const status = options.status;
    if (!['delivered', 'retryable', 'unknown', 'failed'].includes(status)) {
      throw new DispatchError('INVALID_INPUT', 'недопустимый итог доставки');
    }
    const sentMessageId = options.sentMessageId == null ? null : required(options.sentMessageId, 'sentMessageId');
    const lastErrorCode = options.errorCode == null ? null : required(options.errorCode, 'errorCode');
    const nextAttemptAt = status === 'retryable'
      ? required(options.nextAttemptAt, 'nextAttemptAt')
      : null;
    if (status === 'retryable' && !lastErrorCode) {
      throw new DispatchError('INVALID_INPUT', 'для retryable нужен errorCode');
    }
    return this._immediate(() => {
      const row = this.db.prepare('SELECT * FROM task_deliveries WHERE id = ?').get(id);
      if (!row) throw new DispatchError('DELIVERY_NOT_FOUND', 'доставка не найдена', { deliveryId: id });
      if (row.status === 'delivered' && status === 'delivered') return mapDelivery(row);
      if (row.status !== 'sending') {
        throw new DispatchError('DELIVERY_ALREADY_FINISHED', 'доставка уже завершена', {
          deliveryId: id,
          status: row.status,
        });
      }
      const now = this._now();
      this.db
        .prepare(
          `UPDATE task_deliveries
           SET status = ?, last_error_code = ?, sent_message_id = ?, next_attempt_at = ?,
               updated_at = ?, delivered_at = ?
           WHERE id = ? AND status = 'sending'`,
        )
        .run(
          status,
          lastErrorCode,
          sentMessageId,
          nextAttemptAt ?? row.next_attempt_at,
          now,
          status === 'delivered' ? now : null,
          id,
        );
      return this.getDelivery(id);
    });
  }

  recoverInterruptedDeliveries() {
    return this._immediate(() => {
      const rows = this.db.prepare("SELECT * FROM task_deliveries WHERE status = 'sending'").all();
      if (rows.length === 0) return [];
      const now = this._now();
      this.db
        .prepare(
          `UPDATE task_deliveries
           SET status = 'unknown', last_error_code = 'DELIVERY_INTERRUPTED', updated_at = ?
           WHERE status = 'sending'`,
        )
        .run(now);
      return rows.map((row) => mapDelivery(this.getDelivery(row.id)));
    });
  }

  approveTask(id, options = {}) {
    required(id, 'id');
    const actor = required(options.actor ?? 'owner', 'actor');
    return this._immediate(() => {
      const row = this._taskRow(id);
      if (!row) throw new DispatchError('TASK_NOT_FOUND', 'задача не найдена', { taskId: id });
      if (row.status === 'approved') return { changed: false, task: mapTask(row) };
      if (row.status !== 'pending_approval') {
        throw new DispatchError(
          'INVALID_TASK_TRANSITION',
          `нельзя подтвердить задачу в статусе ${row.status}`,
          { taskId: id, status: row.status },
        );
      }
      const now = this._now();
      const changed = this.db
        .prepare("UPDATE tasks SET status = 'approved', updated_at = ? WHERE id = ? AND status = 'pending_approval'")
        .run(now, id);
      if (Number(changed.changes) !== 1) {
        throw new DispatchError('INVALID_TASK_TRANSITION', 'задача уже изменила статус', { taskId: id });
      }
      this._appendEvent(id, 'task_approved', actor, now, { previousStatus: 'pending_approval', status: 'approved' });
      return { changed: true, task: mapTask(this._taskRow(id)) };
    });
  }

  /**
   * Explicitly return a terminal task to the approved queue for another
   * attempt. Earlier attempts and events stay intact. Reopening a task that
   * was marked completed requires allowCompleted so a successful result cannot
   * be retried accidentally.
   */
  requeueTask(id, options = {}) {
    required(id, 'id');
    const actor = required(options.actor ?? 'owner', 'actor');
    const reason = required(options.reason, 'reason');
    const allowCompleted = options.allowCompleted === true;
    return this._immediate(() => {
      const row = this._taskRow(id);
      if (!row) throw new DispatchError('TASK_NOT_FOUND', 'задача не найдена', { taskId: id });
      if (row.status === 'approved') return { changed: false, task: mapTask(row) };
      if (row.status !== 'failed' && !(row.status === 'completed' && allowCompleted)) {
        throw new DispatchError(
          'INVALID_TASK_TRANSITION',
          `нельзя вернуть в очередь задачу в статусе ${row.status}`,
          { taskId: id, status: row.status },
        );
      }
      const dispatches = this.listDispatches(id);
      if (dispatches.some((dispatch) => dispatch.status === 'starting' || dispatch.status === 'running')) {
        throw new DispatchError('DISPATCH_ACTIVE', 'нельзя вернуть задачу, пока её субагент ещё работает', {
          taskId: id,
        });
      }
      const now = this._now();
      const changed = this.db
        .prepare("UPDATE tasks SET status = 'approved', updated_at = ? WHERE id = ? AND status = ?")
        .run(now, id, row.status);
      if (Number(changed.changes) !== 1) {
        throw new DispatchError('INVALID_TASK_TRANSITION', 'задача уже изменила статус', { taskId: id });
      }
      const previousDispatchId = dispatches.at(-1)?.id ?? null;
      this._appendEvent(id, 'task_requeued', actor, now, {
        previousStatus: row.status,
        status: 'approved',
        reason,
        previousDispatchId,
      });
      return { changed: true, task: mapTask(this._taskRow(id)) };
    });
  }

  claimNextApproved(options = {}) {
    const workerId = required(options.workerId, 'workerId');
    const provider = required(options.provider, 'provider');
    const model = required(options.model, 'model');
    const reasoningEffort = required(options.reasoningEffort, 'reasoningEffort');
    const subagentProvider = required(options.subagentProvider ?? 'spawn', 'subagentProvider');
    return this._immediate(() => {
      const row = this.db
        .prepare("SELECT * FROM tasks WHERE status = 'approved' ORDER BY created_at ASC, id ASC LIMIT 1")
        .get();
      if (!row) return null;
      const now = this._now();
      const updated = this.db
        .prepare("UPDATE tasks SET status = 'in_progress', updated_at = ? WHERE id = ? AND status = 'approved'")
        .run(now, row.id);
      if (Number(updated.changes) !== 1) return null;
      const nextAttempt =
        this.db
          .prepare('SELECT COALESCE(MAX(attempt), 0) + 1 AS next FROM task_dispatches WHERE task_id = ?')
          .get(row.id).next;
      const dispatchId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO task_dispatches
             (id, task_id, attempt, worker_id, provider, model, reasoning_effort,
              subagent_provider, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
        )
        .run(dispatchId, row.id, nextAttempt, workerId, provider, model, reasoningEffort, subagentProvider, now, now);
      this._appendEvent(row.id, 'agent_dispatch_started', actorOrDefault(workerId), now, {
        dispatchId,
        attempt: nextAttempt,
        workerId,
        provider,
        model,
        reasoningEffort,
        subagentProvider,
      });
      return {
        dispatch: mapDispatch(this._dispatchRow(dispatchId)),
        task: mapTask(this._taskRow(row.id)),
      };
    });
  }

  markDispatchRunning(id, options = {}) {
    required(id, 'id');
    const childSessionId = required(options.childSessionId, 'childSessionId');
    return this._immediate(() => {
      const row = this._dispatchRow(id);
      if (!row) throw new DispatchError('DISPATCH_NOT_FOUND', 'запуск задачи не найден', { dispatchId: id });
      if (row.status === 'running' && row.child_session_id === childSessionId) return mapDispatch(row);
      if (row.status !== 'starting') {
        if (row.status === 'running' || row.status === 'completed' || row.status === 'failed') {
          throw new DispatchError('DISPATCH_ALREADY_FINISHED', 'запуск уже перешёл в следующий статус', {
            dispatchId: id,
            status: row.status,
          });
        }
      }
      const now = this._now();
      this.db
        .prepare(
          `UPDATE task_dispatches
           SET status = 'running', child_session_id = ?, started_at = ?, updated_at = ?
           WHERE id = ? AND status = 'starting'`,
        )
        .run(childSessionId, now, now, id);
      this._appendEvent(row.task_id, 'agent_started', actorOrDefault(row.worker_id), now, {
        dispatchId: id,
        attempt: row.attempt,
        childSessionId,
      });
      return mapDispatch(this._dispatchRow(id));
    });
  }

  finishDispatch(id, outcome = {}) {
    required(id, 'id');
    if (outcome.status !== 'completed' && outcome.status !== 'failed') {
      throw new DispatchError('INVALID_INPUT', 'outcome.status must be completed or failed');
    }
    if (outcome.status === 'failed') {
      required(outcome.errorCode, 'outcome.errorCode');
    }
    let resultJson = outcome.resultJson ?? null;
    if (resultJson !== null) {
      try {
        resultJson = JSON.stringify(resultJson);
      } catch {
        throw new DispatchError('INVALID_INPUT', 'outcome.resultJson must be JSON serializable');
      }
    }
    const resultText = outcome.resultText ?? null;
    const errorCode = outcome.errorCode ?? null;
    const errorMessage = outcome.errorMessage ?? null;
    const reply = typeof outcome.reply === 'string' ? outcome.reply.trim() : '';
    return this._immediate(() => {
      const row = this._dispatchRow(id);
      if (!row) throw new DispatchError('DISPATCH_NOT_FOUND', 'запуск задачи не найден', { dispatchId: id });
      if (row.status === 'completed' || row.status === 'failed') {
        if (row.status === outcome.status) {
          return { dispatch: mapDispatch(row), task: mapTask(this._taskRow(row.task_id)) };
        }
        throw new DispatchError('DISPATCH_ALREADY_FINISHED', 'запуск уже завершён с другим статусом', {
          dispatchId: id,
          status: row.status,
        });
      }
      const now = this._now();
      const taskStatus = outcome.status === 'completed' ? 'completed' : 'failed';
      const updated = this.db
        .prepare(
          `UPDATE task_dispatches
           SET status = ?, result_text = ?, result_json = ?, error_code = ?, error_message = ?,
               started_at = COALESCE(started_at, ?), finished_at = ?, updated_at = ?
           WHERE id = ? AND status IN ('starting','running')`,
        )
        .run(outcome.status, resultText, resultJson, errorCode, errorMessage, now, now, now, id);
      if (Number(updated.changes) !== 1) {
        throw new DispatchError('DISPATCH_ALREADY_FINISHED', 'запуск уже завершён', { dispatchId: id });
      }
      this.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(taskStatus, now, row.task_id);
      this._appendEvent(
        row.task_id,
        outcome.status === 'completed' ? 'agent_dispatch_completed' : 'agent_dispatch_failed',
        actorOrDefault(row.worker_id),
        now,
        {
          dispatchId: id,
          attempt: row.attempt,
          childSessionId: row.child_session_id,
          taskStatus,
          resultText,
          errorCode,
          errorMessage,
          resultJson: resultJson === null ? null : JSON.parse(resultJson),
        },
      );
      let delivery = null;
      if (reply) {
        const taskRow = this._taskRow(row.task_id);
        if (typeof taskRow?.source_dialog_id === 'string' && taskRow.source_dialog_id.trim()) {
          delivery = this._insertDeliveryUnsafe(row, undefined, reply, now).delivery;
        }
      }
      return {
        dispatch: mapDispatch(this._dispatchRow(id)),
        task: mapTask(this._taskRow(row.task_id)),
        ...(delivery ? { delivery } : {}),
      };
    });
  }

  recoverInterruptedDispatches(options = {}) {
    const reason = String(options.reason ?? 'dispatcher restarted before completion');
    return this._immediate(() => {
      const rows = this.db
        .prepare("SELECT * FROM task_dispatches WHERE status IN ('starting','running') ORDER BY created_at ASC, id ASC")
        .all();
      const recovered = [];
      for (const row of rows) {
        const now = this._now();
        const updated = this.db
          .prepare(
            `UPDATE task_dispatches
             SET status = 'failed', error_code = 'DISPATCH_INTERRUPTED', error_message = ?,
                 finished_at = ?, updated_at = ?
             WHERE id = ? AND status IN ('starting','running')`,
          )
          .run(reason, now, now, row.id);
        if (Number(updated.changes) !== 1) continue;
        this.db.prepare("UPDATE tasks SET status = 'failed', updated_at = ? WHERE id = ?").run(now, row.task_id);
        this._appendEvent(row.task_id, 'agent_dispatch_failed', 'task-dispatch', now, {
          dispatchId: row.id,
          attempt: row.attempt,
          taskStatus: 'failed',
          errorCode: 'DISPATCH_INTERRUPTED',
          errorMessage: reason,
        });
        recovered.push(mapDispatch(this._dispatchRow(row.id)));
      }
      return recovered;
    });
  }
}

function actorOrDefault(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : 'task-dispatch';
}
