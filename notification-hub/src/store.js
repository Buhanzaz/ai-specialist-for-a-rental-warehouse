import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EVENT_KINDS } from './events.js';

export const SCHEMA_VERSION = 1;
export const BUSY_TIMEOUT_MS = 5000;

const SCHEMA_V1_SQL = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('personal_message', 'group_message', 'rental_task')),
  created_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  sender TEXT,
  chat_title TEXT,
  chat_url TEXT,
  data_json TEXT NOT NULL CHECK (json_valid(data_json))
);
`;

const REQUIRED_COLUMNS = {
  meta: ['key', 'value'],
  events: [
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
  ],
};

export class StoreError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'StoreError';
    this.code = code;
  }
}

function mapEventRow(row) {
  return {
    id: Number(row.id),
    kind: row.kind,
    createdAt: row.created_at,
    receivedAt: row.received_at,
    title: row.title,
    body: row.body,
    sender: row.sender ?? null,
    chatTitle: row.chat_title ?? null,
    chatUrl: row.chat_url ?? null,
    data: JSON.parse(row.data_json),
  };
}

/**
 * Локальный SQLite-журнал моста. Одно соединение, синхронные операции:
 * вставка и назначение AUTOINCREMENT id выполняются одним SQL-выражением.
 * Токены и пути к очереди здесь не хранятся.
 */
export class EventStore {
  constructor(dbPath) {
    if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
      throw new StoreError('INVALID_ARGUMENT', 'Путь журнала событий должен быть непустой строкой');
    }
    this.dbPath = dbPath;
    this.db = null;
    this.closed = false;
    this.serverId = null;
    this._stmts = null;

    const memory = dbPath === ':memory:';
    try {
      if (!memory) mkdirSync(dirname(dbPath), { recursive: true });
      this.db = new DatabaseSync(dbPath);
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
      this.db.exec('PRAGMA foreign_keys = ON;');
      if (!memory) {
        const journal = this.db.prepare('PRAGMA journal_mode = WAL').get();
        const mode = String(journal?.journal_mode ?? '').toLowerCase();
        if (mode !== 'wal') {
          throw new StoreError('WAL_UNAVAILABLE', 'Не удалось включить режим WAL для журнала событий');
        }
      }
      this._migrate();
      this._prepare();
    } catch (error) {
      if (this.db) {
        try {
          this.db.close();
        } catch {
          // Соединение могло не открыться полностью.
        }
      }
      this.closed = true;
      if (error instanceof StoreError) throw error;
      const reason = error?.code ?? error?.name ?? 'SQLITE_ERROR';
      throw new StoreError(
        'STORE_OPEN_FAILED',
        `Не удалось открыть журнал событий (${reason})`,
        { cause: error },
      );
    }
  }

  _migrate() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('PRAGMA user_version').get();
      const version = Number(row?.user_version ?? 0);
      if (version > SCHEMA_VERSION) {
        throw new StoreError(
          'UNSUPPORTED_SCHEMA_VERSION',
          `Версия схемы журнала ${version} новее поддерживаемой ${SCHEMA_VERSION}`,
        );
      }
      if (version === 0) {
        const existing = this.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all();
        if (existing.length > 0) {
          throw new StoreError(
            'INVALID_SCHEMA',
            'Файл базы уже содержит таблицы и не является пустым журналом notification-hub',
          );
        }
        this.db.exec(SCHEMA_V1_SQL);
        this.db
          .prepare("INSERT INTO meta (key, value) VALUES ('server_id', ?)")
          .run(randomUUID());
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      }

      for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
        const names = new Set(columns.map((column) => column.name));
        if (names.size === 0 || required.some((name) => !names.has(name))) {
          throw new StoreError('INVALID_SCHEMA', 'Схема журнала событий не соответствует контракту');
        }
      }

      const serverRow = this.db
        .prepare("SELECT value FROM meta WHERE key = 'server_id'")
        .get();
      if (typeof serverRow?.value !== 'string' || serverRow.value.length === 0) {
        throw new StoreError('INVALID_SCHEMA', 'В журнале отсутствует стабильный server_id');
      }
      this.serverId = serverRow.value;
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Транзакция могла быть уже отменена SQLite.
      }
      throw error;
    }
  }

  _prepare() {
    this._stmts = {
      insert: this.db.prepare(
        `INSERT INTO events
           (dedupe_key, kind, created_at, received_at, title, body,
            sender, chat_title, chat_url, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      ),
      byDedupe: this.db.prepare('SELECT * FROM events WHERE dedupe_key = ?'),
      byId: this.db.prepare('SELECT * FROM events WHERE id = ?'),
      latest: this.db.prepare('SELECT COALESCE(MAX(id), 0) AS latest FROM events'),
      after: this.db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?'),
    };
  }

  _assertOpen() {
    if (this.closed || !this.db) {
      throw new StoreError('STORE_CLOSED', 'Журнал событий закрыт');
    }
  }

  /**
   * Вставляет событие или возвращает уже существующее с тем же dedupe_key.
   * Repeated-вызов никогда не изменяет ранее сохранённое событие.
   * @returns {{event: object, duplicate: boolean}}
   */
  insertEvent(record) {
    this._assertOpen();
    if (
      record === null ||
      typeof record !== 'object' ||
      typeof record.dedupeKey !== 'string' ||
      record.dedupeKey.length === 0 ||
      !EVENT_KINDS.includes(record.kind) ||
      typeof record.createdAt !== 'string' ||
      typeof record.receivedAt !== 'string' ||
      typeof record.title !== 'string' ||
      typeof record.body !== 'string' ||
      (record.sender !== null && record.sender !== undefined && typeof record.sender !== 'string') ||
      (record.chatTitle !== null &&
        record.chatTitle !== undefined &&
        typeof record.chatTitle !== 'string') ||
      (record.chatUrl !== null && record.chatUrl !== undefined && typeof record.chatUrl !== 'string') ||
      record.data === null ||
      typeof record.data !== 'object' ||
      Array.isArray(record.data)
    ) {
      throw new StoreError('INVALID_EVENT', 'Некорректная запись события');
    }

    let dataJson;
    try {
      dataJson = JSON.stringify(record.data);
    } catch (error) {
      throw new StoreError('INVALID_EVENT', 'Данные события не сериализуются в JSON', {
        cause: error,
      });
    }
    if (typeof dataJson !== 'string') {
      throw new StoreError('INVALID_EVENT', 'Данные события не сериализуются в JSON');
    }

    // Проверяем дубль до INSERT: даже отвергнутый ON CONFLICT увеличивает
    // AUTOINCREMENT-счётчик SQLite, а повтор не должен расходовать id.
    const existing = this._stmts.byDedupe.get(record.dedupeKey);
    if (existing) {
      return { event: mapEventRow(existing), duplicate: true };
    }

    let info;
    try {
      info = this._stmts.insert.run(
        record.dedupeKey,
        record.kind,
        record.createdAt,
        record.receivedAt,
        record.title,
        record.body,
        record.sender ?? null,
        record.chatTitle ?? null,
        record.chatUrl ?? null,
        dataJson,
      );
    } catch (error) {
      const reason = error?.code ?? error?.name ?? 'SQLITE_ERROR';
      throw new StoreError('STORE_WRITE_FAILED', `Не удалось сохранить событие (${reason})`, {
        cause: error,
      });
    }

    const inserted = this._stmts.byId.get(Number(info.lastInsertRowid));
    if (!inserted) {
      throw new StoreError('STORE_WRITE_FAILED', 'Не удалось прочитать сохранённое событие');
    }
    return { event: mapEventRow(inserted), duplicate: false };
  }

  findByDedupeKey(dedupeKey) {
    this._assertOpen();
    const row = this._stmts.byDedupe.get(dedupeKey);
    return row ? mapEventRow(row) : null;
  }

  getLatestEventId() {
    this._assertOpen();
    const row = this._stmts.latest.get();
    return Number(row?.latest ?? 0);
  }

  getEventsAfter(after, limit = 100) {
    this._assertOpen();
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new StoreError('INVALID_ARGUMENT', 'Курсор after должен быть неотрицательным целым');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new StoreError('INVALID_ARGUMENT', 'Лимит выборки должен быть целым от 1 до 1000');
    }
    return this._stmts.after.all(after, limit).map(mapEventRow);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._stmts = null;
    const db = this.db;
    this.db = null;
    if (db) db.close();
  }
}
