import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { NotificationHub } from '../src/server.js';

const tempDirs = new Set();
process.on('exit', () => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Осиротевший временный каталог ОС безопасно удалить вручную после теста.
    }
  }
});

// Тестовые секреты детерминированы и существуют только внутри тестов.
export const DEVICE_TOKEN = Buffer.alloc(32, 0x11).toString('hex');
export const INGEST_TOKEN = Buffer.alloc(32, 0x22).toString('hex');
export const PUBLIC_URL = 'https://example.invalid/chats/synthetic-dialog';

export function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'notification-hub-test-'));
  void t;
  // Не регистрируем удаление в t.after: cookie-порядок after-хуков удалил бы
  // каталог раньше закрытия SQLite/сокетов. Чистим после завершения процесса.
  tempDirs.add(dir);
  return dir;
}

export function makeConfig(dir, overrides = {}) {
  return {
    bindHost: '127.0.0.1',
    port: 8787,
    deviceToken: DEVICE_TOKEN,
    ingestToken: INGEST_TOKEN,
    queueDb: join(dir, 'queue.sqlite3'),
    dbPath: join(dir, 'events.sqlite3'),
    pollIntervalMs: 40,
    ...overrides,
  };
}

export async function startHub(t, { dir, config, options } = {}) {
  const ownDir = dir ?? makeTempDir(t);
  const hub = new NotificationHub(config ?? makeConfig(ownDir), {
    listenPort: 0,
    ...options,
  });
  try {
    await hub.start();
  } catch (error) {
    await hub.stop();
    throw error;
  }
  t.after(() => hub.stop());
  return {
    hub,
    dir: ownDir,
    baseUrl: `http://127.0.0.1:${hub.port}`,
    wsUrl: `ws://127.0.0.1:${hub.port}/ws`,
  };
}

export function captureLogger() {
  const entries = [];
  const push = (level) => (message) => entries.push({ level, message: String(message) });
  return {
    entries,
    logger: { info: push('info'), warn: push('warn'), error: push('error') },
    text: () => entries.map((entry) => `${entry.level}: ${entry.message}`).join('\n'),
  };
}

/**
 * Настоящий HTTP-запрос по TCP. Не использует fetch, чтобы можно было прислать
 * произвольные заголовки/байты и гарантированно закрыть соединение.
 */
export function httpRequest(baseUrl, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL(path, baseUrl),
      { method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Не-JSON ответ проверяется по status/headers/text.
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function postJson(baseUrl, path, payload, token = DEVICE_TOKEN) {
  const body = JSON.stringify(payload);
  return httpRequest(baseUrl, path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
  });
}

/** Читает HTTP-срез журнала с deviceToken (для сверки с WebSocket-доставкой). */
export async function getEvents(baseUrl, query = '') {
  const response = await httpRequest(baseUrl, `/api/v1/events${query}`, {
    headers: { Authorization: `Bearer ${DEVICE_TOKEN}` },
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.ok, true);
  return response.json;
}

let eventCounter = 0;

export function syntheticEvent(overrides = {}) {
  eventCounter += 1;
  const suffix = String(eventCounter).padStart(4, '0');
  return {
    kind: 'personal_message',
    dedupeKey: `synthetic:message:dialog-test:${suffix}`,
    dialogId: `dialog-test-${suffix}`,
    messageId: `message-test-${suffix}`,
    sender: 'Тестовый Отправитель',
    text: `Синтетический текст сообщения ${suffix}`,
    chatUrl: PUBLIC_URL,
    createdAt: '2026-12-21T10:00:00.000Z',
    ...overrides,
  };
}

export async function ingest(baseUrl, payload, token = INGEST_TOKEN) {
  return postJson(baseUrl, '/internal/events', payload, token);
}

export async function ingestAccepted(baseUrl, payload) {
  const response = await ingest(baseUrl, payload);
  assert.equal(response.status, 201, response.text);
  assert.equal(response.json.ok, true);
  assert.equal(response.json.duplicate, false);
  return response.json.id;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Клиент WebSocket с очередью входящих кадров и ожиданием событий/закрытия. */
export async function openWs(wsUrl, { token = DEVICE_TOKEN, timeout = 3000, autoPong } = {}) {
  const ws = new WebSocket(wsUrl, {
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    perMessageDeflate: false,
    ...(autoPong === undefined ? {} : { autoPong }),
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), timeout);
    const fail = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    ws.once('open', () => {
      clearTimeout(timer);
      ws.off('error', fail);
      resolve();
    });
    ws.once('error', fail);
    ws.once('unexpected-response', (_req, res) => fail(new Error(`upgrade HTTP ${res.statusCode}`)));
  });

  const probe = {
    ws,
    messages: [],
    cursor: 0,
    pingCount: 0,
    closeInfo: null,
    _notify: new Set(),
    _notifyAll() {
      for (const listener of [...this._notify]) listener();
    },
    sendJson(value) {
      ws.send(JSON.stringify(value));
    },
    sendRaw(value, options) {
      ws.send(value, options);
    },
    async nextMessage(waitMs = timeout) {
      if (this.cursor < this.messages.length) return this.messages[this.cursor++];
      return new Promise((resolve, reject) => {
        let done = false;
        const check = () => {
          if (done) return;
          if (this.cursor < this.messages.length) {
            done = true;
            clearTimeout(timer);
            this._notify.delete(check);
            resolve(this.messages[this.cursor++]);
          } else if (this.closeInfo) {
            done = true;
            clearTimeout(timer);
            this._notify.delete(check);
            reject(new Error(
              `socket closed while waiting: ${JSON.stringify(this.closeInfo)}; received=${JSON.stringify(this.messages).slice(0, 500)}`,
            ));
          }
        };
        const timer = setTimeout(() => {
          done = true;
          this._notify.delete(check);
          reject(new Error('timed out waiting for a WebSocket message'));
        }, waitMs);
        this._notify.add(check);
      });
    },
    async waitFor(predicate, { timeout: waitMs = timeout, label = 'condition' } = {}) {
      const start = performance.now();
      while (!predicate(this)) {
        if (this.closeInfo && !predicate(this)) {
          // Даём шанс предикату проверить закрытие/уже полученные кадры.
          throw new Error(
            `socket closed before ${label}: ${JSON.stringify(this.closeInfo)}; frames=${this.messages.length}`,
          );
        }
        if (performance.now() - start > waitMs) {
          throw new Error(`timed out waiting for ${label}; frames=${JSON.stringify(this.messages).slice(0, 500)}`);
        }
        await delay(5);
      }
      return this;
    },
    async waitClosed(waitMs = timeout) {
      await this.waitFor((p) => p.closeInfo !== null, { timeout: waitMs, label: 'close' });
      return this.closeInfo;
    },
    async noMoreMessages(ms = 80) {
      const before = this.messages.length;
      await delay(ms);
      assert.equal(
        this.messages.length,
        before,
        `unexpected frames: ${JSON.stringify(this.messages.slice(before))}`,
      );
    },
    terminate() {
      try {
        ws.terminate();
      } catch {
        // уже закрыт
      }
    },
  };

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      probe.messages.push({ binary: true });
    } else {
      try {
        probe.messages.push(JSON.parse(data.toString('utf8')));
      } catch {
        probe.messages.push({ malformed: data.toString('utf8') });
      }
    }
    probe._notifyAll();
  });
  ws.on('ping', () => {
    probe.pingCount += 1;
    probe._notifyAll();
  });
  ws.on('close', (code, reason) => {
    probe.closeInfo = { code, reason: reason.toString('utf8') };
    probe._notifyAll();
  });
  ws.on('error', () => {});
  return probe;
}

/** Проверяет отказ upgrade до переключения протокола и читает HTTP-ответ. */
export function rejectedUpgrade(wsUrl, token, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const headers = token === null ? {} : { Authorization: `Bearer ${token}` };
    const ws = new WebSocket(wsUrl, { headers, perMessageDeflate: false });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.terminate();
        reject(new Error('timeout waiting for rejected upgrade'));
      }
    }, timeout);
    ws.on('error', () => {});
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(new Error('upgrade unexpectedly opened'));
    });
    ws.once('unexpected-response', (_req, res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // raw error
        }
        finish({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
  });
}

export function syntheticUuid() {
  return randomUUID();
}

export async function subscribeAndReadInitial(client, { after, deviceId = syntheticUuid() }) {
  client.sendJson({ type: 'subscribe', protocol: 1, deviceId, after });
  const frames = [];
  for (;;) {
    const frame = await client.nextMessage();
    frames.push(frame);
    if (frame.type === 'synced' || frame.type === 'error') break;
  }
  return frames;
}

export { assert, delay };
