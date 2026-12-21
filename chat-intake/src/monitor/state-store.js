import fs from 'node:fs';
import path from 'node:path';

import { IntakeError } from '../errors.js';

export const MONITOR_STATE_VERSION = 1;
export const MAX_DELIVERED_IDS = 200;

export function createEmptyMonitorState() {
  return {
    version: MONITOR_STATE_VERSION,
    updatedAt: null,
    dialogs: {},
    pending: [],
  };
}

function corrupt(reason) {
  return new IntakeError(
    'STATE_CORRUPT',
    'Файл состояния наблюдателя повреждён; исходные данные не перезаписаны. Исправьте или сохраните копию вручную.',
    { reason },
  );
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeDialog(raw, id) {
  if (!plainObject(raw)) throw corrupt('dialog_not_object');
  const cursorMessageId = raw.cursorMessageId == null ? null : String(raw.cursorMessageId);
  let cursorNumeric = raw.cursorNumeric == null ? null : String(raw.cursorNumeric);
  if (cursorNumeric !== null && !/^\d+$/.test(cursorNumeric)) throw corrupt('cursor_numeric_invalid');
  if (cursorNumeric === null && cursorMessageId && /^\d+$/.test(cursorMessageId)) {
    cursorNumeric = BigInt(cursorMessageId).toString();
  }
  const deliveredIds = Array.isArray(raw.deliveredIds)
    ? [...new Set(raw.deliveredIds.filter((value) => typeof value === 'string' && value))].slice(
        -MAX_DELIVERED_IDS,
      )
    : [];
  const optionalString = (value) => (typeof value === 'string' && value ? value : null);
  return {
    initialized: raw.initialized === true,
    isGroup: raw.isGroup === true,
    isBot: raw.isBot === true,
    cursorMessageId,
    cursorNumeric,
    deliveredIds,
    recentDigest: typeof raw.recentDigest === 'string' ? raw.recentDigest : null,
    baselineAt: optionalString(raw.baselineAt),
    lastSeenAt: optionalString(raw.lastSeenAt),
    lastAuditAt: optionalString(raw.lastAuditAt),
    selectedHandled: raw.selectedHandled === true,
    id,
  };
}

function normalizePending(raw) {
  if (!plainObject(raw) || !plainObject(raw.event)) throw corrupt('pending_not_object');
  const event = raw.event;
  const required = [
    'kind',
    'dedupeKey',
    'dialogId',
    'messageId',
    'sender',
    'chatTitle',
    'text',
    'chatUrl',
  ];
  if (!required.every((key) => typeof event[key] === 'string')) {
    throw corrupt('pending_event_invalid');
  }
  const attempts = Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0;
  return {
    event,
    attempts,
    lastErrorCode: typeof raw.lastErrorCode === 'string' ? raw.lastErrorCode : null,
    enqueuedAt: typeof raw.enqueuedAt === 'string' ? raw.enqueuedAt : null,
    lastAttemptAt: typeof raw.lastAttemptAt === 'string' ? raw.lastAttemptAt : null,
  };
}

export function normalizeMonitorState(raw) {
  if (!plainObject(raw)) throw corrupt('root_not_object');
  if (raw.version !== MONITOR_STATE_VERSION) throw corrupt('version_unsupported');
  if (!plainObject(raw.dialogs)) throw corrupt('dialogs_not_object');
  if (!Array.isArray(raw.pending)) throw corrupt('pending_not_array');
  const dialogs = {};
  for (const [id, value] of Object.entries(raw.dialogs)) {
    dialogs[id] = normalizeDialog(value, id);
  }
  const pending = raw.pending.map(normalizePending);
  return {
    version: MONITOR_STATE_VERSION,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    dialogs,
    pending,
  };
}

/**
 * Персистентное состояние наблюдателя: курсоры, ограниченный журнал
 * доставленных id, SHA-256 сводки «Недавних» и персистентный outbox.
 * Запись атомарная: временный файл в том же каталоге, затем rename.
 */
export class MonitorStateStore {
  constructor(filePath, { fsImpl = fs } = {}) {
    this.filePath = path.resolve(filePath);
    this.fs = fsImpl;
    this.state = null;
  }

  load() {
    let text;
    try {
      text = this.fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.state = createEmptyMonitorState();
        return this.state;
      }
      throw new IntakeError('STATE_UNREADABLE', 'Не удалось прочитать файл состояния наблюдателя', {
        reason: String(error?.code || 'read_error').slice(0, 40),
      });
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      throw corrupt('invalid_json');
    }
    this.state = normalizeMonitorState(raw);
    return this.state;
  }

  save() {
    if (!this.state) throw new IntakeError('STATE_NOT_LOADED', 'Состояние наблюдателя не загружено');
    const directory = path.dirname(this.filePath);
    this.fs.mkdirSync(directory, { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    try {
      this.fs.writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      this.fs.renameSync(temporary, this.filePath);
    } catch (error) {
      try {
        this.fs.unlinkSync(temporary);
      } catch {
        // временного файла может уже не быть
      }
      throw new IntakeError('STATE_WRITE_FAILED', 'Не удалось сохранить состояние наблюдателя', {
        reason: String(error?.code || 'write_error').slice(0, 40),
      });
    }
  }
}
