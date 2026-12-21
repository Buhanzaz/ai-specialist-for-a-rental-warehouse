import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const SCHEMA_VERSION = 1;
const TASK_STATUSES = [
  'pending_approval',
  'approved',
  'rejected',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
];

const SCHEMA_V1_SQL = `
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  schema_version INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL DEFAULT 'cabin_rental_request'
    CHECK (kind IN ('cabin_rental_request')),
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  requirements_json TEXT NOT NULL,
  uncertainties_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  source_channel TEXT NOT NULL DEFAULT 'bitrix24_chat'
    CHECK (source_channel IN ('bitrix24_chat')),
  source_dialog_id TEXT NOT NULL,
  source_dialog_name TEXT,
  source_message_ids_json TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'chat-intake-v1',
  status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval','approved','rejected','in_progress','completed','failed','cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_tasks_status_created_at ON tasks(status, created_at, id);
CREATE INDEX idx_tasks_created_at ON tasks(created_at, id);

CREATE TABLE task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_task_events_task_id ON task_events(task_id, id);

CREATE TRIGGER task_events_no_update
BEFORE UPDATE ON task_events
BEGIN
  SELECT RAISE(ABORT, 'task_events is append-only');
END;

CREATE TRIGGER task_events_no_delete
BEFORE DELETE ON task_events
BEGIN
  SELECT RAISE(ABORT, 'task_events is append-only');
END;

CREATE TABLE dialog_state (
  dialog_id TEXT PRIMARY KEY,
  dialog_name TEXT,
  last_processed_message_id TEXT,
  last_processed_at TEXT,
  awaiting_reply INTEGER NOT NULL DEFAULT 0 CHECK (awaiting_reply IN (0, 1)),
  last_clarification_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE intake_batches (
  id TEXT PRIMARY KEY,
  dialog_id TEXT NOT NULL,
  dialog_name TEXT,
  trigger_message_ids_json TEXT NOT NULL,
  last_trigger_message_id TEXT NOT NULL,
  last_trigger_at TEXT,
  messages_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','clarifying','enqueued','skipped','clarification_sent')),
  outcome_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_intake_batches_one_open_per_dialog
  ON intake_batches(dialog_id)
  WHERE status IN ('pending','clarifying');

CREATE TABLE clarifications (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES intake_batches(id),
  dialog_id TEXT NOT NULL,
  trigger_message_ids_json TEXT NOT NULL,
  last_trigger_message_id TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','unknown','aborted')),
  sent_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_clarifications_one_active_per_batch
  ON clarifications(batch_id)
  WHERE status IN ('sending','unknown');

CREATE INDEX idx_clarifications_batch_id ON clarifications(batch_id, created_at, id);
`;

export class QueueError extends Error {
  constructor(code, details) {
    const message =
      typeof details === 'string'
        ? details
        : details && typeof details.message === 'string'
          ? details.message
          : String(code);
    super(message);
    this.name = 'QueueError';
    this.code = code;
    this.details = details;
  }
}

export function openQueue(dbPath, options = {}) {
  if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
    throw new QueueError('INVALID_INPUT', {
      message: 'dbPath должен быть непустой строкой или ":memory:"',
      field: 'dbPath',
    });
  }
  if (!isPlainObject(options)) {
    throw new QueueError('INVALID_INPUT', {
      message: 'options должен быть plain-объектом',
      field: 'options',
    });
  }
  const nowFn = options.now === undefined ? () => new Date().toISOString() : options.now;
  if (typeof nowFn !== 'function') {
    throw new QueueError('INVALID_INPUT', {
      message: 'options.now должен быть функцией',
      field: 'now',
    });
  }

  const fileBacked = dbPath !== ':memory:';
  let db;
  try {
    if (fileBacked) {
      mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    }
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    if (fileBacked) {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    migrate(db);
    return new TaskQueue(db, nowFn);
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        // Соединение могло не успеть открыться полностью.
      }
    }
    throw error;
  }
}

function migrate(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const versionRow = db.prepare('PRAGMA user_version').get();
    const currentVersion = Number(versionRow.user_version);
    if (currentVersion > SCHEMA_VERSION) {
      throw new QueueError('UNSUPPORTED_SCHEMA_VERSION', {
        message: `Версия схемы ${currentVersion} новее поддерживаемой ${SCHEMA_VERSION}`,
        currentVersion,
        supportedVersion: SCHEMA_VERSION,
      });
    }
    if (currentVersion === 0) {
      db.exec(SCHEMA_V1_SQL);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Транзакция могла быть уже отменена SQLite.
    }
    throw error;
  }
}

class TaskQueue {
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

  getDialogState(dialogId) {
    this._assertOpen();
    requireNonEmptyString(dialogId, 'dialogId');
    const row = this.db.prepare('SELECT * FROM dialog_state WHERE dialog_id = ?').get(dialogId);
    return row ? mapDialogState(row) : null;
  }

  setDialogBaseline(input) {
    this._assertOpen();
    if (!isPlainObject(input)) invalidInput('Аргумент setDialogBaseline должен быть объектом');
    const dialogId = requireNonEmptyString(input.dialogId, 'dialogId');
    const lastMessageId = requireNonEmptyString(input.lastMessageId, 'lastMessageId');
    const dialogName = normalizeDialogName(input.dialogName);

    return this._immediate(() => {
      const existing = this.db
        .prepare('SELECT * FROM dialog_state WHERE dialog_id = ?')
        .get(dialogId);
      if (existing) return mapDialogState(existing);

      const now = this._now();
      this.db
        .prepare(
          `INSERT INTO dialog_state
             (dialog_id, dialog_name, last_processed_message_id, last_processed_at,
              awaiting_reply, last_clarification_id, updated_at)
           VALUES (?, ?, ?, ?, 0, NULL, ?)`,
        )
        .run(dialogId, dialogName, lastMessageId, now, now);
      return mapDialogState(
        this.db.prepare('SELECT * FROM dialog_state WHERE dialog_id = ?').get(dialogId),
      );
    });
  }

  getBatch(batchId) {
    this._assertOpen();
    requireNonEmptyString(batchId, 'batchId');
    const row = this._getBatchRow(batchId);
    return row ? mapBatch(row) : null;
  }

  getOpenBatchForDialog(dialogId) {
    this._assertOpen();
    requireNonEmptyString(dialogId, 'dialogId');
    const row = this.db
      .prepare(
        `SELECT * FROM intake_batches
         WHERE dialog_id = ? AND status IN ('pending','clarifying')
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
      )
      .get(dialogId);
    return row ? mapBatch(row) : null;
  }

  listPendingBatches() {
    this._assertOpen();
    return this.db
      .prepare("SELECT * FROM intake_batches WHERE status = 'pending' ORDER BY created_at ASC, id ASC")
      .all()
      .map(mapBatch);
  }

  createPendingBatch(input) {
    this._assertOpen();
    if (!isPlainObject(input)) invalidInput('Аргумент createPendingBatch должен быть объектом');

    const id = requireNonEmptyString(input.id, 'id');
    const dialogId = requireNonEmptyString(input.dialogId, 'dialogId');
    const dialogName = normalizeDialogName(input.dialogName);
    const triggerMessageIds = validateTriggerMessageIds(input.triggerMessageIds);
    const lastTriggerMessageId = requireNonEmptyString(
      input.lastTriggerMessageId,
      'lastTriggerMessageId',
    );
    if (!triggerMessageIds.includes(lastTriggerMessageId)) {
      invalidInput('lastTriggerMessageId должен входить в triggerMessageIds', {
        field: 'lastTriggerMessageId',
      });
    }
    const lastTriggerAt = normalizeOptionalTimestamp(input.lastTriggerAt, 'lastTriggerAt');
    if (!Array.isArray(input.messages)) {
      invalidInput('messages должен быть массивом', { field: 'messages' });
    }
    const messagesJson = stringifyInputJson(input.messages, 'messages');

    return this._immediate(() => {
      const existingById = this._getBatchRow(id);
      if (existingById) {
        if (existingById.dialog_id !== dialogId) {
          throw new QueueError('BATCH_CONFLICT', {
            message: 'Пакет с таким id уже принадлежит другому диалогу',
            batchId: id,
            dialogId,
            existingDialogId: existingById.dialog_id,
          });
        }
        return { batch: mapBatch(existingById), created: false };
      }

      const openBatch = this.db
        .prepare(
          `SELECT * FROM intake_batches
           WHERE dialog_id = ? AND status IN ('pending','clarifying')
           LIMIT 1`,
        )
        .get(dialogId);
      if (openBatch) {
        throw new QueueError('BATCH_CONFLICT', {
          message: 'У диалога уже есть открытый пакет',
          dialogId,
          existingBatchId: openBatch.id,
        });
      }

      const now = this._now();
      try {
        this.db
          .prepare(
            `INSERT INTO intake_batches
               (id, dialog_id, dialog_name, trigger_message_ids_json, last_trigger_message_id,
                last_trigger_at, messages_json, status, outcome_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
          )
          .run(
            id,
            dialogId,
            dialogName,
            JSON.stringify(triggerMessageIds),
            lastTriggerMessageId,
            lastTriggerAt,
            messagesJson,
            now,
            now,
          );
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new QueueError('BATCH_CONFLICT', {
            message: 'Конфликт id или открытого пакета диалога',
            batchId: id,
            dialogId,
          });
        }
        throw error;
      }

      return { batch: mapBatch(this._getBatchRow(id)), created: true };
    });
  }

  markBatchSkipped(batchId, options = {}) {
    this._assertOpen();
    requireNonEmptyString(batchId, 'batchId');
    if (!isPlainObject(options)) invalidInput('Аргумент options должен быть объектом');
    const reason = requireNonEmptyString(options.reason, 'reason');

    return this._immediate(() => {
      const row = this._getBatchRow(batchId);
      if (!row) throw notFound('Пакет не найден', { batchId });

      if (row.status === 'enqueued') {
        return mapBatch(row);
      }
      if (row.status === 'skipped') {
        const outcome = row.outcome_json ? JSON.parse(row.outcome_json) : null;
        if (outcome && outcome.reason === reason) return mapBatch(row);
        throw invalidState('Пакет уже пропущен с другой причиной', {
          batchId,
          status: row.status,
        });
      }
      if (row.status !== 'pending') {
        throw invalidState('Пропустить можно только пакет в статусе pending', {
          batchId,
          status: row.status,
        });
      }

      const now = this._now();
      const processedAt = row.last_trigger_at || now;
      const updated = this.db
        .prepare(
          `UPDATE intake_batches
           SET status = 'skipped', outcome_json = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(JSON.stringify({ reason }), now, batchId);
      if (Number(updated.changes) !== 1) {
        throw invalidState('Не удалось перевести пакет в skipped', { batchId });
      }

      this._upsertCursor({
        dialogId: row.dialog_id,
        dialogName: row.dialog_name,
        lastProcessedMessageId: row.last_trigger_message_id,
        lastProcessedAt: processedAt,
        awaitingReply: false,
        lastClarificationId: null,
        setLastClarification: false,
        now,
      });

      return mapBatch(this._getBatchRow(batchId));
    });
  }

  enqueueTaskFromBatch(batchId, draft, options = {}) {
    this._assertOpen();
    requireNonEmptyString(batchId, 'batchId');
    if (!isPlainObject(options)) invalidInput('Аргумент options должен быть объектом');
    const validator = options.validator;
    if (validator !== undefined && typeof validator !== 'function') {
      invalidInput('options.validator должен быть функцией', { field: 'validator' });
    }

    return this._immediate(() => {
      const batchRow = this._getBatchRow(batchId);
      if (!batchRow) throw notFound('Пакет не найден', { batchId });
      const triggerMessageIds = JSON.parse(batchRow.trigger_message_ids_json);

      if (batchRow.status === 'enqueued') {
        return { task: mapTask(this._taskForEnqueuedBatch(batchRow)), created: false };
      }
      if (batchRow.status !== 'pending') {
        throw invalidState('Поставить задачу можно только из пакета в статусе pending', {
          batchId,
          status: batchRow.status,
        });
      }

      const preparedDraft = prepareDraft(draft, validator);
      const key = makeIdempotencyKey(batchRow.dialog_id, triggerMessageIds);
      const existingTask = this.db
        .prepare('SELECT * FROM tasks WHERE idempotency_key = ?')
        .get(key);
      const now = this._now();
      let taskRow;
      let created;

      if (existingTask) {
        taskRow = existingTask;
        created = false;
      } else {
        const taskId = randomUUID();
        const messages = JSON.parse(batchRow.messages_json);
        const evidence = {
          dialogId: batchRow.dialog_id,
          dialogName: batchRow.dialog_name,
          triggerMessageIds,
          messages,
        };

        this.db
          .prepare(
            `INSERT INTO tasks
               (id, idempotency_key, schema_version, kind, title, brief,
                requirements_json, uncertainties_json, evidence_json, source_channel,
                source_dialog_id, source_dialog_name, source_message_ids_json, created_by,
                status, created_at, updated_at)
             VALUES (?, ?, 1, 'cabin_rental_request', ?, ?, ?, ?, ?, 'bitrix24_chat',
                     ?, ?, ?, 'chat-intake-v1', 'pending_approval', ?, ?)`,
          )
          .run(
            taskId,
            key,
            preparedDraft.title,
            preparedDraft.brief,
            preparedDraft.requirementsJson,
            preparedDraft.uncertaintiesJson,
            JSON.stringify(evidence),
            batchRow.dialog_id,
            batchRow.dialog_name,
            batchRow.trigger_message_ids_json,
            now,
            now,
          );

        this.db
          .prepare(
            `INSERT INTO task_events (task_id, event_type, actor, occurred_at, data_json)
             VALUES (?, 'task_created', 'chat-intake-v1', ?, ?)`,
          )
          .run(
            taskId,
            now,
            JSON.stringify({ batchId: batchRow.id, sourceDialogId: batchRow.dialog_id }),
          );

        taskRow = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
        created = true;
      }

      const batched = this.db
        .prepare(
          `UPDATE intake_batches
           SET status = 'enqueued', outcome_json = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(JSON.stringify({ taskId: taskRow.id }), now, batchId);
      if (Number(batched.changes) !== 1) {
        throw invalidState('Не удалось привязать задачу к пакету', { batchId });
      }

      this._upsertCursor({
        dialogId: batchRow.dialog_id,
        dialogName: batchRow.dialog_name,
        lastProcessedMessageId: batchRow.last_trigger_message_id,
        lastProcessedAt: batchRow.last_trigger_at || now,
        awaitingReply: false,
        lastClarificationId: null,
        setLastClarification: false,
        now,
      });

      return { task: mapTask(taskRow), created };
    });
  }

  getTask(id) {
    this._assertOpen();
    requireNonEmptyString(id, 'id');
    const row = this._getTaskRow(id);
    return row ? mapTask(row) : null;
  }

  listTasks(options = {}) {
    this._assertOpen();
    if (!isPlainObject(options)) invalidInput('Аргумент listTasks должен быть объектом');
    const { status } = options;
    if (status !== undefined) {
      if (typeof status !== 'string' || !TASK_STATUSES.includes(status)) {
        invalidInput('Недопустимый статус задачи', { field: 'status' });
      }
      return this.db
        .prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC, id ASC')
        .all(status)
        .map(mapTask);
    }
    return this.db
      .prepare('SELECT * FROM tasks ORDER BY created_at ASC, id ASC')
      .all()
      .map(mapTask);
  }

  getTaskEvents(taskId) {
    this._assertOpen();
    requireNonEmptyString(taskId, 'taskId');
    return this.db
      .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC')
      .all(taskId)
      .map(mapTaskEvent);
  }

  createClarificationIntent(input) {
    this._assertOpen();
    if (!isPlainObject(input)) invalidInput('Аргумент createClarificationIntent должен быть объектом');
    const batchId = requireNonEmptyString(input.batchId, 'batchId');

    if (!Array.isArray(input.fields) || input.fields.length === 0) {
      invalidInput('fields должен быть непустым массивом уникальных строк', { field: 'fields' });
    }
    const fields = [];
    const seenFields = new Set();
    for (const field of input.fields) {
      if (typeof field !== 'string' || field.trim().length === 0) {
        invalidInput('fields должен содержать только непустые строки', { field: 'fields' });
      }
      if (seenFields.has(field)) {
        invalidInput('fields не должен содержать дубликаты', { field: 'fields' });
      }
      seenFields.add(field);
      fields.push(field);
    }

    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      invalidInput('text должен быть непустой строкой', { field: 'text' });
    }
    if (input.text.length > 2000) {
      invalidInput('text не должен превышать 2000 символов', { field: 'text' });
    }
    const text = input.text;

    if (typeof input.textHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(input.textHash)) {
      invalidInput('textHash должен быть строкой из 64 hex-символов', { field: 'textHash' });
    }
    const textHash = input.textHash;

    return this._immediate(() => {
      const batchRow = this._getBatchRow(batchId);
      if (!batchRow) throw notFound('Пакет не найден', { batchId });

      if (batchRow.status === 'clarifying') {
        const active = this._getActiveClarificationRow(batchId);
        if (!active) {
          throw invalidState('Пакет в clarifying не имеет активного уточнения', { batchId });
        }
        const activeFields = JSON.parse(active.fields_json);
        if (arrayEquals(activeFields, fields) && active.text_hash === textHash) {
          return { clarification: mapClarification(active), created: false };
        }
        throw new QueueError('CLARIFY_EXISTS', {
          message: 'У пакета уже есть другое активное намерение уточнения',
          batchId,
          clarificationId: active.id,
        });
      }
      if (batchRow.status !== 'pending') {
        throw invalidState('Создать уточнение можно только для пакета в статусе pending', {
          batchId,
          status: batchRow.status,
        });
      }

      const unexpectedActive = this._getActiveClarificationRow(batchId);
      if (unexpectedActive) {
        throw new QueueError('CLARIFY_EXISTS', {
          message: 'У пакета уже есть активное уточнение',
          batchId,
          clarificationId: unexpectedActive.id,
        });
      }

      const now = this._now();
      const id = randomUUID();
      try {
        this.db
          .prepare(
            `INSERT INTO clarifications
               (id, batch_id, dialog_id, trigger_message_ids_json, last_trigger_message_id,
                fields_json, text, text_hash, status, sent_message_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sending', NULL, ?, ?)`,
          )
          .run(
            id,
            batchId,
            batchRow.dialog_id,
            batchRow.trigger_message_ids_json,
            batchRow.last_trigger_message_id,
            JSON.stringify(fields),
            text,
            textHash,
            now,
            now,
          );
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new QueueError('CLARIFY_EXISTS', {
            message: 'У пакета уже есть активное уточнение',
            batchId,
          });
        }
        throw error;
      }

      const updated = this.db
        .prepare(
          `UPDATE intake_batches
           SET status = 'clarifying', updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(now, batchId);
      if (Number(updated.changes) !== 1) {
        throw invalidState('Не удалось перевести пакет в clarifying', { batchId });
      }

      return {
        clarification: mapClarification(this._getClarificationRow(id)),
        created: true,
      };
    });
  }

  getClarification(id) {
    this._assertOpen();
    requireNonEmptyString(id, 'id');
    const row = this._getClarificationRow(id);
    return row ? mapClarification(row) : null;
  }

  getActiveClarificationForBatch(batchId) {
    this._assertOpen();
    requireNonEmptyString(batchId, 'batchId');
    const row = this._getActiveClarificationRow(batchId);
    return row ? mapClarification(row) : null;
  }

  markClarificationUnknown(id) {
    this._assertOpen();
    requireNonEmptyString(id, 'id');

    return this._immediate(() => {
      const row = this._getClarificationRow(id);
      if (!row) throw notFound('Уточнение не найдено', { id });
      if (row.status === 'unknown') return mapClarification(row);
      if (row.status !== 'sending') {
        throw invalidState('Перевести в unknown можно только уточнение в статусе sending', {
          id,
          status: row.status,
        });
      }

      const now = this._now();
      const updated = this.db
        .prepare(
          `UPDATE clarifications
           SET status = 'unknown', updated_at = ?
           WHERE id = ? AND status = 'sending'`,
        )
        .run(now, id);
      if (Number(updated.changes) !== 1) {
        throw invalidState('Не удалось перевести уточнение в unknown', { id });
      }
      return mapClarification(this._getClarificationRow(id));
    });
  }

  abortClarification(id) {
    this._assertOpen();
    requireNonEmptyString(id, 'id');

    return this._immediate(() => {
      const row = this._getClarificationRow(id);
      if (!row) throw notFound('Уточнение не найдено', { id });
      if (row.status !== 'sending') {
        throw invalidState('Отменить можно только уточнение в статусе sending', {
          id,
          status: row.status,
        });
      }

      const now = this._now();
      const batchUpdated = this.db
        .prepare(
          `UPDATE intake_batches
           SET status = 'pending', updated_at = ?
           WHERE id = ? AND status = 'clarifying'
             AND EXISTS (
               SELECT 1 FROM clarifications c
               WHERE c.id = ? AND c.batch_id = intake_batches.id
                 AND c.status IN ('sending','unknown')
             )`,
        )
        .run(now, row.batch_id, id);
      if (Number(batchUpdated.changes) !== 1) {
        throw invalidState('Уточнение не является активным для пакета в clarifying', {
          id,
          batchId: row.batch_id,
        });
      }

      const clarificationUpdated = this.db
        .prepare(
          `UPDATE clarifications
           SET status = 'aborted', updated_at = ?
           WHERE id = ? AND status = 'sending'`,
        )
        .run(now, id);
      if (Number(clarificationUpdated.changes) !== 1) {
        throw invalidState('Не удалось отменить уточнение', { id });
      }

      return mapClarification(this._getClarificationRow(id));
    });
  }

  completeClarification(id, options) {
    this._assertOpen();
    requireNonEmptyString(id, 'id');
    if (!isPlainObject(options)) invalidInput('Аргумент options должен быть объектом');
    const sentMessageId = requireNonEmptyString(options.sentMessageId, 'sentMessageId');

    return this._immediate(() => {
      const row = this._getClarificationRow(id);
      if (!row) throw notFound('Уточнение не найдено', { id });

      if (row.status === 'sent') {
        if (row.sent_message_id === sentMessageId) {
          return {
            clarification: mapClarification(row),
            batch: mapBatch(this._getBatchRow(row.batch_id)),
          };
        }
        throw invalidState('Уточнение уже отправлено с другим sentMessageId', {
          id,
          status: row.status,
        });
      }
      if (row.status !== 'sending' && row.status !== 'unknown') {
        throw invalidState('Завершить можно только уточнение в статусе sending или unknown', {
          id,
          status: row.status,
        });
      }

      const batchRow = this._getBatchRow(row.batch_id);
      if (!batchRow) {
        throw invalidState('Пакет уточнения не найден', { id, batchId: row.batch_id });
      }
      if (batchRow.status !== 'clarifying') {
        throw invalidState('Пакет не ожидает завершения уточнения', {
          id,
          batchId: batchRow.id,
          status: batchRow.status,
        });
      }

      const now = this._now();
      const clarificationUpdated = this.db
        .prepare(
          `UPDATE clarifications
           SET status = 'sent', sent_message_id = ?, updated_at = ?
           WHERE id = ? AND status IN ('sending','unknown')`,
        )
        .run(sentMessageId, now, id);
      if (Number(clarificationUpdated.changes) !== 1) {
        throw invalidState('Не удалось завершить уточнение', { id });
      }

      const fields = JSON.parse(row.fields_json);
      const outcome = {
        clarificationId: id,
        fields,
        sentMessageId,
        textHash: row.text_hash,
      };
      const batchUpdated = this.db
        .prepare(
          `UPDATE intake_batches
           SET status = 'clarification_sent', outcome_json = ?, updated_at = ?
           WHERE id = ? AND status = 'clarifying'`,
        )
        .run(JSON.stringify(outcome), now, batchRow.id);
      if (Number(batchUpdated.changes) !== 1) {
        throw invalidState('Не удалось завершить пакет уточнения', { batchId: batchRow.id });
      }

      this._upsertCursor({
        dialogId: row.dialog_id,
        dialogName: batchRow.dialog_name,
        lastProcessedMessageId: row.last_trigger_message_id,
        lastProcessedAt: batchRow.last_trigger_at || now,
        awaitingReply: true,
        lastClarificationId: id,
        setLastClarification: true,
        now,
      });

      return {
        clarification: mapClarification(this._getClarificationRow(id)),
        batch: mapBatch(this._getBatchRow(batchRow.id)),
      };
    });
  }

  // Возвращает пакет с уже отправленным уточнением в pending, сохраняя старую
  // запись sent как аудит. Вызывать только после того, как оператор/адаптер
  // подтвердил отсутствие старого сообщения в диалоге.
  reopenClarificationBatch(batchId) {
    this._assertOpen();
    requireNonEmptyString(batchId, 'batchId');

    return this._immediate(() => {
      const batchRow = this._getBatchRow(batchId);
      if (!batchRow) throw notFound('Пакет не найден', { batchId });
      if (batchRow.status !== 'clarification_sent') {
        throw invalidState('Переоткрыть можно только пакет в статусе clarification_sent', {
          batchId,
          status: batchRow.status,
        });
      }

      const outcome = batchRow.outcome_json ? JSON.parse(batchRow.outcome_json) : null;
      const clarificationRow =
        outcome && typeof outcome.clarificationId === 'string'
          ? this._getClarificationRow(outcome.clarificationId)
          : null;
      if (
        !clarificationRow ||
        clarificationRow.batch_id !== batchId ||
        clarificationRow.status !== 'sent'
      ) {
        throw invalidState('У пакета нет сохранённого отправленного уточнения для переоткрытия', {
          batchId,
        });
      }

      const now = this._now();
      const updated = this.db
        .prepare(
          `UPDATE intake_batches
           SET status = 'pending', outcome_json = NULL, updated_at = ?
           WHERE id = ? AND status = 'clarification_sent'`,
        )
        .run(now, batchId);
      if (Number(updated.changes) !== 1) {
        throw invalidState('Не удалось переоткрыть пакет уточнения', { batchId });
      }

      // Старое сообщение удалено человеком, поэтому диалог больше не ждёт ответа
      // на него. Курсор на последнем входящем сохраняем: новый вопрос уйдёт
      // относительно того же триггера. Запись sent остаётся в clarifications.
      this.db
        .prepare(
          `UPDATE dialog_state
           SET awaiting_reply = 0, last_clarification_id = NULL, updated_at = ?
           WHERE dialog_id = ?`,
        )
        .run(now, batchRow.dialog_id);

      return mapBatch(this._getBatchRow(batchId));
    });
  }

  _assertOpen() {
    if (this.closed) {
      throw new QueueError('QUEUE_CLOSED', { message: 'Соединение с очередью закрыто' });
    }
  }

  _now() {
    let value;
    try {
      value = this.nowFn();
    } catch (error) {
      throw new QueueError('INVALID_INPUT', {
        message: `options.now завершилась ошибкой: ${error instanceof Error ? error.message : String(error)}`,
        field: 'now',
      });
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new QueueError('INVALID_INPUT', {
        message: 'options.now должна возвращать непустую строку времени',
        field: 'now',
      });
    }
    return value;
  }

  _immediate(fn) {
    this._assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Транзакция могла быть уже отменена SQLite.
      }
      throw error;
    }
  }

  _getBatchRow(batchId) {
    return this.db.prepare('SELECT * FROM intake_batches WHERE id = ?').get(batchId);
  }

  _getClarificationRow(id) {
    return this.db.prepare('SELECT * FROM clarifications WHERE id = ?').get(id);
  }

  _getActiveClarificationRow(batchId) {
    return this.db
      .prepare(
        `SELECT * FROM clarifications
         WHERE batch_id = ? AND status IN ('sending','unknown')
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(batchId);
  }

  _getTaskRow(id) {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  }

  _taskForEnqueuedBatch(batchRow) {
    const outcome = batchRow.outcome_json ? JSON.parse(batchRow.outcome_json) : null;
    let taskRow;
    if (outcome && typeof outcome.taskId === 'string') {
      taskRow = this._getTaskRow(outcome.taskId);
    }
    if (!taskRow) {
      const triggerMessageIds = JSON.parse(batchRow.trigger_message_ids_json);
      const key = makeIdempotencyKey(batchRow.dialog_id, triggerMessageIds);
      taskRow = this.db.prepare('SELECT * FROM tasks WHERE idempotency_key = ?').get(key);
    }
    if (!taskRow) {
      throw invalidState('Пакет enqueued не удалось связать с задачей', {
        batchId: batchRow.id,
      });
    }
    return taskRow;
  }

  _upsertCursor({
    dialogId,
    dialogName,
    lastProcessedMessageId,
    lastProcessedAt,
    awaitingReply,
    lastClarificationId,
    setLastClarification,
    now,
  }) {
    const clarificationUpdate = setLastClarification
      ? ', last_clarification_id = excluded.last_clarification_id'
      : '';
    this.db
      .prepare(
        `INSERT INTO dialog_state
           (dialog_id, dialog_name, last_processed_message_id, last_processed_at,
            awaiting_reply, last_clarification_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dialog_id) DO UPDATE SET
           dialog_name = COALESCE(excluded.dialog_name, dialog_state.dialog_name),
           last_processed_message_id = excluded.last_processed_message_id,
           last_processed_at = excluded.last_processed_at,
           awaiting_reply = excluded.awaiting_reply,
           updated_at = excluded.updated_at${clarificationUpdate}`,
      )
      .run(
        dialogId,
        dialogName ?? null,
        lastProcessedMessageId,
        lastProcessedAt,
        awaitingReply ? 1 : 0,
        lastClarificationId ?? null,
        now,
      );
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function invalidInput(message, details = {}) {
  throw new QueueError('INVALID_INPUT', { ...details, message });
}

function invalidState(message, details = {}) {
  return new QueueError('INVALID_STATE', { ...details, message });
}

function notFound(message, details = {}) {
  return new QueueError('NOT_FOUND', { ...details, message });
}

function invalidDraft(errors) {
  return new QueueError('INVALID_DRAFT', {
    message: `Некорректный черновик: ${errors.join('; ')}`,
    errors,
  });
}

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalidInput(`${field} должен быть непустой строкой`, { field });
  }
  return value;
}

function normalizeDialogName(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalidInput('dialogName должен быть непустой строкой', { field: 'dialogName' });
  }
  return value;
}

function normalizeOptionalTimestamp(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalidInput(`${field} должен быть непустой строкой времени`, { field });
  }
  return value;
}

function validateTriggerMessageIds(value) {
  if (!Array.isArray(value) || value.length === 0) {
    invalidInput('triggerMessageIds должен быть непустым массивом строк', {
      field: 'triggerMessageIds',
    });
  }
  const seen = new Set();
  const result = [];
  for (const item of value) {
    requireNonEmptyString(item, 'triggerMessageIds[]');
    if (seen.has(item)) {
      invalidInput('triggerMessageIds не должен содержать дубликаты', {
        field: 'triggerMessageIds',
      });
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function stringifyInputJson(value, field) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    invalidInput(`${field} должен быть JSON-сериализуемым`, { field });
  }
  if (typeof json !== 'string') {
    invalidInput(`${field} должен быть JSON-сериализуемым`, { field });
  }
  return json;
}

function prepareDraft(draft, validator) {
  if (!isPlainObject(draft)) {
    throw invalidDraft(['draft должен быть plain-объектом']);
  }
  const errors = [];
  const allowedKeys = ['title', 'brief', 'requirements', 'uncertainties'];
  for (const key of Reflect.ownKeys(draft)) {
    if (typeof key !== 'string' || !allowedKeys.includes(key)) {
      errors.push(`лишнее поле: ${String(key)}`);
    }
  }
  for (const key of allowedKeys) {
    if (!Object.prototype.hasOwnProperty.call(draft, key)) {
      errors.push(`отсутствует поле: ${key}`);
    }
  }

  let title;
  if (typeof draft.title !== 'string') {
    errors.push('title должен быть строкой');
  } else {
    title = draft.title.trim();
    if (title.length < 1 || title.length > 120) {
      errors.push('title должен содержать от 1 до 120 символов после trim');
    }
  }

  let brief;
  if (typeof draft.brief !== 'string') {
    errors.push('brief должен быть строкой');
  } else {
    brief = draft.brief.trim();
    if (brief.length < 1 || brief.length > 4000) {
      errors.push('brief должен содержать от 1 до 4000 символов после trim');
    }
  }

  let requirementsJson;
  if (!isPlainObject(draft.requirements)) {
    errors.push('requirements должен быть непустым plain-объектом');
  } else if (Object.keys(draft.requirements).length === 0) {
    errors.push('requirements не должен быть пустым объектом');
  } else {
    try {
      requirementsJson = JSON.stringify(draft.requirements);
    } catch {
      errors.push('requirements должен быть JSON-сериализуемым');
    }
    if (typeof requirementsJson === 'string') {
      if (requirementsJson === '{}') {
        errors.push('requirements не должен быть пустым после JSON-сериализации');
      } else if (requirementsJson.length > 32768) {
        errors.push('requirements превышает 32768 символов JSON');
      }
    }
  }

  let uncertainties;
  if (!Array.isArray(draft.uncertainties)) {
    errors.push('uncertainties должен быть массивом строк');
  } else {
    if (draft.uncertainties.length > 20) {
      errors.push('uncertainties не должен содержать более 20 элементов');
    }
    uncertainties = [];
    for (let index = 0; index < draft.uncertainties.length; index += 1) {
      const item = draft.uncertainties[index];
      if (typeof item !== 'string' || item.trim().length === 0) {
        errors.push(`uncertainties[${index}] должен быть непустой строкой`);
      } else if (item.length > 500) {
        errors.push(`uncertainties[${index}] превышает 500 символов`);
      } else {
        uncertainties.push(item);
      }
    }
  }

  if (errors.length > 0) throw invalidDraft(errors);

  const requirements = JSON.parse(requirementsJson);
  if (validator) {
    let validatorErrors;
    try {
      validatorErrors = validator(requirements);
    } catch (error) {
      throw invalidDraft([error instanceof Error ? error.message : String(error)]);
    }
    if (validatorErrors !== undefined && validatorErrors !== null) {
      if (!Array.isArray(validatorErrors) || validatorErrors.some((item) => typeof item !== 'string')) {
        throw invalidDraft(['валидатор должен вернуть массив строк ошибок']);
      }
      if (validatorErrors.length > 0) {
        throw invalidDraft([...validatorErrors]);
      }
    }
  }

  return {
    title,
    brief,
    requirementsJson,
    uncertaintiesJson: JSON.stringify(uncertainties),
  };
}

function makeIdempotencyKey(dialogId, triggerMessageIds) {
  return createHash('sha256')
    .update(`bitrix24_chat\0${dialogId}\0${triggerMessageIds.join('\0')}`, 'utf8')
    .digest('hex');
}

function isUniqueConstraintError(error) {
  if (!error) return false;
  const text = `${error.message ?? ''} ${error.errstr ?? ''}`;
  return text.includes('UNIQUE constraint failed') || error.errcode === 2067;
}

function arrayEquals(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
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

function mapTaskEvent(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    eventType: row.event_type,
    actor: row.actor,
    occurredAt: row.occurred_at,
    data: JSON.parse(row.data_json),
  };
}

function mapDialogState(row) {
  return {
    dialogId: row.dialog_id,
    dialogName: row.dialog_name,
    lastProcessedMessageId: row.last_processed_message_id,
    lastProcessedAt: row.last_processed_at,
    awaitingReply: Boolean(row.awaiting_reply),
    lastClarificationId: row.last_clarification_id,
    updatedAt: row.updated_at,
  };
}

function mapBatch(row) {
  return {
    id: row.id,
    dialogId: row.dialog_id,
    dialogName: row.dialog_name,
    triggerMessageIds: JSON.parse(row.trigger_message_ids_json),
    lastTriggerMessageId: row.last_trigger_message_id,
    lastTriggerAt: row.last_trigger_at,
    messages: JSON.parse(row.messages_json),
    status: row.status,
    outcome: row.outcome_json === null ? null : JSON.parse(row.outcome_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapClarification(row) {
  return {
    id: row.id,
    batchId: row.batch_id,
    dialogId: row.dialog_id,
    triggerMessageIds: JSON.parse(row.trigger_message_ids_json),
    lastTriggerMessageId: row.last_trigger_message_id,
    fields: JSON.parse(row.fields_json),
    text: row.text,
    textHash: row.text_hash,
    status: row.status,
    sentMessageId: row.sent_message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
