import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { IntakeError } from '../../src/errors.js';

export function tempDir(t, prefix = 'chat-notify-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function notifyConfig(overrides = {}) {
  return {
    ingestUrl: 'http://127.0.0.1:9/internal/events',
    ingestToken: 'test-token-'.padEnd(48, 'x'),
    statePath: path.join(os.tmpdir(), 'unused-chat-notify-state.json'),
    crmUrl: 'https://portal.bitrix24.ru',
    chatUrlMode: 'deep',
    pollIntervalMs: 15_000,
    retryDelayMs: 5_000,
    auditIntervalMs: 900_000,
    auditBatchSize: 4,
    httpTimeoutMs: 1_000,
    selfDialogId: null,
    ...overrides,
  };
}

export function personalRow(id, title, extra = {}) {
  return {
    id: String(id),
    isPrivate: true,
    isGroup: false,
    isBot: false,
    name: title,
    preview: 'старое сообщение',
    unread: false,
    unreadCount: 0,
    muted: false,
    pinned: false,
    selected: false,
    lastActivity: '10:00',
    ...extra,
  };
}

export function groupRow(id, title, extra = {}) {
  return {
    id,
    isPrivate: false,
    isGroup: true,
    isBot: false,
    name: title,
    preview: 'старое сообщение группы',
    unread: false,
    unreadCount: 0,
    muted: false,
    pinned: false,
    selected: false,
    lastActivity: '10:00',
    ...extra,
  };
}

export function personalView(id, title, messages = [], extra = {}) {
  return {
    title,
    profileUserId: String(id),
    dialogId: String(id),
    isGroup: false,
    isBot: false,
    messages,
    ...extra,
  };
}

export function groupView(id, title, messages = [], extra = {}) {
  return {
    title,
    profileUserId: null,
    dialogId: id,
    isGroup: true,
    isBot: false,
    messages,
    ...extra,
  };
}

export function message(id, direction, text, extra = {}) {
  return {
    id: String(id),
    direction,
    dateLabel: 'Сегодня',
    timeLabel: '10:00',
    text,
    kind: text ? 'text' : 'other',
    attachment: false,
    author: '',
    bot: false,
    ...extra,
  };
}

/** Синтетический портал: строки «Недавних» + содержимое каждого диалога. */
export class FakeBitrix {
  constructor({ rows = [], views = {} } = {}) {
    this.rows = structuredClone(rows);
    this.views = structuredClone(views);
    this.openErrors = new Map();
    this.readErrors = new Map();
    this.openLog = [];
    this.listLog = [];
    this.readLog = [];
    this.lastOpened = null;
    this.adapter = {
      listRecentForMonitor: async () => {
        this.listLog.push([...this.openLog]);
        return structuredClone(this.rows);
      },
      openDialog: async (id) => {
        this.openLog.push(id);
        const error = this.openErrors.get(id);
        if (error) throw error;
        const row = this.rows.find((entry) => entry.id === id);
        if (!row) {
          throw new IntakeError('DIALOG_NOT_FOUND', 'Диалог не найден в списке недавних', { dialogId: id });
        }
        for (const entry of this.rows) entry.selected = entry.id === id;
        this.lastOpened = id;
      },
      readOpenDialogForMonitor: async () => {
        const id = this.lastOpened;
        this.readLog.push(id);
        const error = this.readErrors.get(id);
        if (error) throw error;
        const view = this.views[id];
        if (!view) {
          throw new IntakeError('DIALOG_READ_INVALID', 'Нет сохранённого DOM-снимка');
        }
        return structuredClone(view);
      },
    };
  }

  row(id) {
    return this.rows.find((entry) => entry.id === String(id));
  }

  setRow(id, patch) {
    const row = this.row(id);
    if (!row) throw new Error('row not found');
    Object.assign(row, patch);
  }

  view(id) {
    return this.views[String(id)];
  }

  setView(id, patch) {
    Object.assign(this.views[String(id)], patch);
  }

  addMessage(id, entry) {
    this.views[String(id)].messages.push(entry);
  }

  resetLogs() {
    this.openLog = [];
    this.listLog = [];
    this.readLog = [];
  }
}

/**
 * Настоящий локальный HTTP-сервер ingest. Обработчик можно менять между
 * тиками. Тела запросов сохраняются для проверки контракта POST /internal/events.
 */
export async function startIngestServer(t, handler) {
  let currentHandler =
    handler ||
    ((req, res, request) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, deduplicated: false, id: request.body.dedupeKey }));
    });
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
    const request = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      raw,
      body,
    };
    requests.push(request);
    try {
      await currentHandler(req, res, request);
    } catch {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      if (!res.writableEnded) res.end(JSON.stringify({ ok: false }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return {
    url: `http://127.0.0.1:${port}/internal/events`,
    port,
    requests,
    setHandler(next) {
      currentHandler = next;
    },
  };
}

export function respondJson(status, payload = {}) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
}
