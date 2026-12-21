import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { buildRentalEvent, buildRentalRevisionEvent } from './events.js';

const PENDING_TASKS_SQL = `
  SELECT
    id,
    title,
    brief,
    requirements_json,
    status,
    created_at,
    source_dialog_id,
    source_dialog_name
  FROM tasks
  WHERE status = 'pending_approval'
  ORDER BY created_at ASC, id ASC
`;

const REALTIME_TASKS_SQL = `
  SELECT
    id, title, brief, requirements_json, status, created_at, updated_at,
    source_dialog_id, source_dialog_name
  FROM tasks
  WHERE status = 'pending_approval'
     OR (source_dialog_id IS NOT NULL AND TRIM(source_dialog_id) <> '')
  ORDER BY created_at ASC, id ASC
`;

function parseStructuredReply(resultJson) {
  if (typeof resultJson !== 'string' || resultJson.length === 0) return null;
  try {
    const parsed = JSON.parse(resultJson);
    const reply = parsed?.structured?.reply;
    return typeof reply === 'string' && reply.trim() ? reply.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Опрашивает очередь задач чат-интейка только на чтение. Один цикл — один
 * read-only снимок: после него соединение с очередью закрывается. Все найденные
 * pending_approval-задачи предлагаются ingest-хуку, дедупликацию обеспечивает
 * журнал моста. Статусы задач в очереди мост никогда не меняет.
 */
export class QueuePoller {
  constructor({ queueDb, intervalMs, ingest, logger = null }) {
    if (typeof queueDb !== 'string' || queueDb.length === 0) {
      throw new TypeError('queueDb должен быть непустой строкой');
    }
    if (!Number.isInteger(intervalMs) || intervalMs < 1) {
      throw new TypeError('intervalMs должен быть целым числом не меньше 1');
    }
    if (typeof ingest !== 'function') {
      throw new TypeError('ingest должен быть функцией');
    }
    this.queueDb = queueDb;
    this.intervalMs = intervalMs;
    this.ingest = ingest;
    this.logger = logger;
    this.timer = null;
    this.running = false;
    this.consecutiveFailures = 0;
  }

  _warnFailure(error) {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures === 1) {
      // Только код ошибки: ни SQL, ни путь, ни строки задач в лог не попадают.
      const code = typeof error?.code === 'string' ? error.code : 'QUEUE_UNAVAILABLE';
      this.logger?.warn(`Очередь задач недоступна (${code}); мост продолжает работу и повторит опрос`);
    }
  }

  /**
   * Один проход. Не бросает наружу ошибки очереди: недоступная или мигрирующая
   * очередь не должна останавливать уже принятые события и WebSocket-клиентов.
   * @returns {{ok: boolean, scanned: number, inserted: number}}
   */
  pollOnce() {
    let queue = null;
    try {
      if (!existsSync(this.queueDb)) {
        this._warnFailure({ code: 'QUEUE_MISSING' });
        return { ok: false, scanned: 0, inserted: 0 };
      }
      queue = new DatabaseSync(this.queueDb, { readOnly: true });
      // readOnly не даёт писать; query_only — дополнительный барьер на уровне СУБД.
      // journal_mode для файла очереди не выставляем: это операция записи.
      queue.exec('PRAGMA busy_timeout = 5000;');
      queue.exec('PRAGMA query_only = ON;');
      // Both tables belong to the task queue. SELECT-only here: polling never
      // changes a task or a delivery; task-dispatch owns their transitions.
      const rows = queue.prepare(REALTIME_TASKS_SQL).all();
      const hasDispatches = Boolean(
        queue.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='task_dispatches'").get(),
      );
      const hasDeliveries = Boolean(
        queue.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='task_deliveries'").get(),
      );
      const latestDispatch = hasDispatches
        ? queue.prepare(
            `SELECT id, status, finished_at, result_json FROM task_dispatches
             WHERE task_id = ? AND finished_at IS NOT NULL
             ORDER BY attempt DESC, created_at DESC LIMIT 1`,
          )
        : null;
      const latestDelivery = hasDeliveries
        ? queue.prepare(
            `SELECT id, status, text, last_error_code, updated_at, delivered_at, sent_message_id
             FROM task_deliveries WHERE task_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
        : null;

      let inserted = 0;
      for (const row of rows) {
        let record;
        if (row.status === 'pending_approval') {
          // Исходное предложение подтверждения сохраняет свой прежний ключ.
          record = buildRentalEvent(row, { receivedAt: new Date().toISOString() });
        } else {
          const dispatch = latestDispatch?.get(row.id) ?? null;
          const delivery = latestDelivery?.get(row.id) ?? null;
          const reply = delivery?.text ?? parseStructuredReply(dispatch?.result_json);
          record = buildRentalRevisionEvent(
            row,
            { dispatch, delivery, reply },
            { receivedAt: new Date().toISOString() },
          );
        }
        const result = this.ingest(record);
        if (!result.duplicate) inserted += 1;
      }

      if (this.consecutiveFailures > 0) {
        this.consecutiveFailures = 0;
        this.logger?.info('Опрос очереди задач восстановлен');
      }
      return { ok: true, scanned: rows.length, inserted };
    } catch (error) {
      this._warnFailure(error);
      return { ok: false, scanned: 0, inserted: 0 };
    } finally {
      if (queue) {
        try {
          queue.close();
        } catch {
          // Соединение всё равно сбрасывается сборщиком при следующем опросе.
        }
      }
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    // Первый проход сразу при старте, затем строго по интервалу.
    this.pollOnce();
    this.timer = setInterval(() => this.pollOnce(), this.intervalMs);
  }

  stop() {
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
