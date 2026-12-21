import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { validateConfig } from './config.js';
import { normalizeChatEvent, ValidationError } from './events.js';
import { QueuePoller } from './queue-poller.js';
import { EventStore } from './store.js';
import { approvalTaskIdFromPath, approveTaskFromHub } from './task-approval.js';
import { PROTOCOL_VERSION, WsHub } from './ws-hub.js';

export const MAX_EVENT_BODY_BYTES = 64 * 1024;
export const HTTP_EVENTS_MAX_LIMIT = 200;
export const HTTP_EVENTS_DEFAULT_LIMIT = 100;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const STATUS_REASONS = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  426: 'Upgrade Required',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

export class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export class HubListenError extends Error {
  constructor(code) {
    super(`Не удалось запустить HTTP-сервер (${code})`);
    this.name = 'HubListenError';
    this.code = code;
  }
}

function isTailnetIPv4(address) {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * Разрешает входящий ingest только с loopback или адреса Tailscale.
 * X-Forwarded-For и прочие клиентские заголовки намеренно не используются:
 * решение принимается исключительно по адресу TCP-соединения.
 */
export function isAllowedIngestRemote(remoteAddress) {
  if (typeof remoteAddress !== 'string') return false;
  let address = remoteAddress.trim().toLowerCase();
  if (address.startsWith('::ffff:')) address = address.slice('::ffff:'.length);
  if (address === '127.0.0.1' || address === '::1') return true;
  return isTailnetIPv4(address);
}

function secureStringEqual(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false;
  const left = Buffer.from(presented, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  // Длина проверяется до timingSafeEqual, как требует контракт.
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function extractBearer(req) {
  const header = req.headers?.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(header);
  return match ? match[1] : null;
}

function isJsonContentType(header) {
  if (typeof header !== 'string') return false;
  const mediaType = header.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

function baseHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    ...baseHeaders(),
    'Content-Length': body.length,
    ...extraHeaders,
  });
  res.end(body);
}

function sendHttpError(res, error) {
  sendJson(
    res,
    error.status,
    { ok: false, error: { code: error.code, message: error.message } },
    error.headers,
  );
}

function writeRawJson(socket, status, payload, extraHeaders = {}) {
  if (socket.destroyed || !socket.writable) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    ...baseHeaders(),
    'Content-Length': body.length,
    Connection: 'close',
    ...extraHeaders,
  };
  const head =
    `HTTP/1.1 ${status} ${STATUS_REASONS[status] ?? 'Error'}\r\n` +
    Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('') +
    '\r\n';
  try {
    socket.write(head, 'latin1');
    socket.end(body);
  } catch {
    try {
      socket.destroy();
    } catch {
      // Сокет уже закрыт.
    }
  }
}

function sendRawError(socket, status, code, message, extraHeaders = {}) {
  writeRawJson(
    socket,
    status,
    { ok: false, error: { code, message } },
    extraHeaders,
  );
}

/**
 * Читает тело с жёстким лимитом. При превышении сразу отвечаем 413, а
 * оставшиеся данные запроса только осушаем, не накапливая в памяти.
 */
function readLimitedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declaredHeader = req.headers['content-length'];
    if (typeof declaredHeader === 'string' && /^\d+$/.test(declaredHeader)) {
      const declared = Number(declaredHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(
          new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Тело запроса превышает лимит 65536 байт', {
            Connection: 'close',
          }),
        );
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        fail(
          new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Тело запроса превышает лимит 65536 байт', {
            Connection: 'close',
          }),
        );
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };
    const onAborted = () => {
      fail(new HttpError(400, 'BAD_REQUEST', 'Запрос прерван до получения тела'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
  });
}

function parseIntStrict(raw, min, max) {
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

function parseEventsQuery(searchParams) {
  let after = 0;
  let limit = HTTP_EVENTS_DEFAULT_LIMIT;

  const afterValues = searchParams.getAll('after');
  if (afterValues.length > 1) return null;
  if (afterValues.length === 1) {
    after = parseIntStrict(afterValues[0], 0, Number.MAX_SAFE_INTEGER);
    if (after === null) return null;
  }

  const limitValues = searchParams.getAll('limit');
  if (limitValues.length > 1) return null;
  if (limitValues.length === 1) {
    limit = parseIntStrict(limitValues[0], 1, HTTP_EVENTS_MAX_LIMIT);
    if (limit === null) return null;
  }
  return { after, limit };
}

function parseRequestTarget(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null;
  try {
    // Фиксированный origin не даёт //host или абсолютному URI подменить путь.
    return new URL(`http://localhost${rawUrl}`);
  } catch {
    return null;
  }
}

function closeHttpServer(server, graceMs) {
  return new Promise((resolve) => {
    let finished = false;
    let graceTimer = null;
    let hardTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve();
    };
    try {
      server.close(() => finish());
    } catch {
      finish();
      return;
    }
    // Простаивающие keep-alive соединения не должны задерживать остановку.
    server.closeIdleConnections?.();
    graceTimer = setTimeout(() => {
      // Незавершённые запросы/сокеты принудительно закрываются по истечении grace.
      server.closeAllConnections?.();
      hardTimer = setTimeout(finish, 250);
      hardTimer.unref?.();
    }, graceMs);
    graceTimer.unref?.();
  });
}

/**
 * Самостоятельный ПК-мост: HTTP API, WebSocket и опрос очереди аренды поверх
 * одного журнала SQLite. Конфигурация проверяется повторно, поэтому класс
 * безопасно использовать и в обход CLI.
 */
export class NotificationHub {
  constructor(rawConfig, options = {}) {
    const config = validateConfig(rawConfig);
    this.config = config;
    this.logger = options.logger ?? null;
    this.stopping = false;
    this.started = false;
    this.stopped = false;
    this._stopPromise = null;

    const listenPort = options.listenPort ?? config.port;
    if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
      throw new TypeError('listenPort должен быть целым числом от 0 до 65535');
    }
    this.port = listenPort;

    this.store = new EventStore(config.dbPath);
    this.wsHub = null;
    this.poller = null;
    this.server = null;
    try {
      this.wsHub = new WsHub({
        store: this.store,
        logger: this.logger,
        // Переопределения предназначены только для тестов транспорта;
        // production-конфиг ограничен минимумом pingIntervalMs = 25000.
        pingIntervalMs: options.pingIntervalMs ?? config.pingIntervalMs,
        subscribeTimeoutMs: options.subscribeTimeoutMs,
      });
      this.poller = new QueuePoller({
        queueDb: config.queueDb,
        intervalMs: config.pollIntervalMs,
        ingest: (record) => this.ingestRecord(record),
        logger: this.logger,
      });
      this.server = createServer((req, res) => this._onRequest(req, res));
      this.server.on('upgrade', (req, socket, head) => {
        this._handleUpgrade(req, socket, head);
      });
      this.server.on('error', () => {
        this.logger?.warn('Сетевая ошибка HTTP-сервера');
      });
    } catch (error) {
      this.wsHub?.close({ timeoutMs: 10 }).catch(() => {});
      try {
        this.store.close();
      } catch {
        // ignore
      }
      throw error;
    }
  }

  /** Сохраняет уже проверенное системное событие и один раз рассылает его live. */
  ingestRecord(record) {
    const { event, duplicate } = this.store.insertEvent(record);
    if (!duplicate) this.wsHub.broadcast(event);
    return { event, duplicate };
  }

  get latestEventId() {
    return this.store.getLatestEventId();
  }

  start() {
    if (this.started) return Promise.resolve(this);
    if (this.stopping || this.stopped) {
      return Promise.reject(new Error('Мост уже остановлен'));
    }
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server.off('listening', onListening);
        reject(new HubListenError(error?.code ?? 'LISTEN_FAILED'));
      };
      const onListening = () => {
        this.server.off('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.port, this.config.bindHost);
    }).then(() => {
      const address = this.server.address();
      if (address && typeof address === 'object') this.port = address.port;
      this.started = true;
      // Сначала начинаем слушать порт, затем сразу читаем накопленные задачи.
      this.poller.start();
      return this;
    });
  }

  _authorized(req, expectedToken) {
    return secureStringEqual(extractBearer(req), expectedToken);
  }

  _onRequest(req, res) {
    // Ошибки потоков не должны ронять процесс из-за одного соединения.
    req.on('error', () => {});
    res.on('error', () => {});
    this._handleRequest(req, res).catch(() => {
      try {
        if (!res.headersSent && !res.writableEnded) {
          sendJson(res, 500, {
            ok: false,
            error: { code: 'INTERNAL_ERROR', message: 'Внутренняя ошибка сервера' },
          });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      } catch {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      }
    });
  }

  async _handleRequest(req, res) {
    if (this.stopping) {
      sendJson(res, 503, {
        ok: false,
        error: { code: 'SHUTTING_DOWN', message: 'Сервер завершает работу' },
      });
      return;
    }

    const url = parseRequestTarget(req.url);
    if (!url) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'BAD_REQUEST', message: 'Некорректный адрес запроса' },
      });
      return;
    }
    const path = url.pathname;
    const method = req.method;

    if (path === '/healthz') {
      if (method !== 'GET') {
        sendJson(
          res,
          405,
          {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: 'Поддерживается только GET' },
          },
          { Allow: 'GET' },
        );
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === '/internal/events') {
      if (method !== 'POST') {
        sendJson(
          res,
          405,
          {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: 'Поддерживается только POST' },
          },
          { Allow: 'POST' },
        );
        return;
      }
      if (!isAllowedIngestRemote(req.socket?.remoteAddress)) {
        sendJson(res, 403, {
          ok: false,
          error: {
            code: 'FORBIDDEN_SOURCE',
            message: 'Приём событий разрешён только с loopback или адреса Tailscale',
          },
        });
        return;
      }
      if (!this._authorized(req, this.config.ingestToken)) {
        sendJson(
          res,
          401,
          {
            ok: false,
            error: { code: 'UNAUTHORIZED', message: 'Требуется корректный ingestToken' },
          },
          { 'WWW-Authenticate': 'Bearer' },
        );
        return;
      }
      if (!isJsonContentType(req.headers['content-type'])) {
        sendJson(res, 415, {
          ok: false,
          error: {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: 'Ожидается Content-Type: application/json',
          },
        });
        return;
      }

      let body;
      try {
        body = await readLimitedBody(req, MAX_EVENT_BODY_BYTES);
      } catch (error) {
        if (error instanceof HttpError) {
          sendHttpError(res, error);
          return;
        }
        throw error;
      }
      // Пока читали тело, могла начаться остановка сервера.
      if (this.stopping) {
        sendJson(res, 503, {
          ok: false,
          error: { code: 'SHUTTING_DOWN', message: 'Сервер завершает работу' },
        });
        return;
      }

      let parsed;
      try {
        const text = UTF8_DECODER.decode(body);
        parsed = JSON.parse(text);
      } catch {
        // Не логируем и не возвращаем фрагменты тела в сообщении.
        sendJson(res, 400, {
          ok: false,
          error: { code: 'INVALID_JSON', message: 'Тело запроса должно быть корректным JSON в UTF-8' },
        });
        return;
      }

      let record;
      try {
        record = normalizeChatEvent(parsed, { receivedAt: new Date().toISOString() });
      } catch (error) {
        if (error instanceof ValidationError) {
          sendJson(res, 422, {
            ok: false,
            error: { code: 'VALIDATION_ERROR', message: error.message },
          });
          return;
        }
        throw error;
      }

      const { event, duplicate } = this.ingestRecord(record);
      sendJson(res, duplicate ? 200 : 201, { ok: true, id: event.id, duplicate });
      return;
    }

    if (path === '/api/v1/status') {
      if (method !== 'GET') {
        sendJson(
          res,
          405,
          {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: 'Поддерживается только GET' },
          },
          { Allow: 'GET' },
        );
        return;
      }
      if (!this._authorized(req, this.config.deviceToken)) {
        sendJson(
          res,
          401,
          {
            ok: false,
            error: { code: 'UNAUTHORIZED', message: 'Требуется корректный deviceToken' },
          },
          { 'WWW-Authenticate': 'Bearer' },
        );
        return;
      }
      sendJson(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        latestEventId: this.store.getLatestEventId(),
        serverTime: new Date().toISOString(),
      });
      return;
    }

    if (path === '/api/v1/events') {
      if (method !== 'GET') {
        sendJson(
          res,
          405,
          {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: 'Поддерживается только GET' },
          },
          { Allow: 'GET' },
        );
        return;
      }
      if (!this._authorized(req, this.config.deviceToken)) {
        sendJson(
          res,
          401,
          {
            ok: false,
            error: { code: 'UNAUTHORIZED', message: 'Требуется корректный deviceToken' },
          },
          { 'WWW-Authenticate': 'Bearer' },
        );
        return;
      }
      const slice = parseEventsQuery(url.searchParams);
      if (!slice) {
        sendJson(res, 400, {
          ok: false,
          error: {
            code: 'INVALID_QUERY',
            message: 'after — целое от 0, limit — целое от 1 до 200, без повторов',
          },
        });
        return;
      }
      // Срез и latest читаются в одном синхронном тике: нового id между ними быть не может.
      const latestEventId = this.store.getLatestEventId();
      const events = this.store.getEventsAfter(slice.after, slice.limit);
      sendJson(res, 200, { ok: true, events, latestEventId });
      return;
    }

    const approval = approvalTaskIdFromPath(path);
    if (approval.matched) {
      if (method !== 'POST') {
        sendJson(
          res,
          405,
          {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: 'Поддерживается только POST' },
          },
          { Allow: 'POST' },
        );
        return;
      }
      if (!this._authorized(req, this.config.deviceToken)) {
        sendJson(
          res,
          401,
          {
            ok: false,
            error: { code: 'UNAUTHORIZED', message: 'Требуется корректный deviceToken' },
          },
          { 'WWW-Authenticate': 'Bearer' },
        );
        return;
      }
      if (!isJsonContentType(req.headers['content-type'])) {
        sendJson(res, 415, {
          ok: false,
          error: {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: 'Ожидается Content-Type: application/json',
          },
        });
        return;
      }
      if (approval.taskId === null) {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: 'Некорректный идентификатор задачи' },
        });
        return;
      }

      let body;
      try {
        body = await readLimitedBody(req, MAX_EVENT_BODY_BYTES);
      } catch (error) {
        if (error instanceof HttpError) {
          sendHttpError(res, error);
          return;
        }
        throw error;
      }
      if (this.stopping) {
        sendJson(res, 503, {
          ok: false,
          error: { code: 'SHUTTING_DOWN', message: 'Сервер завершает работу' },
        });
        return;
      }
      let parsed = {};
      if (body.length > 0) {
        try {
          parsed = JSON.parse(UTF8_DECODER.decode(body));
        } catch {
          sendJson(res, 400, {
            ok: false,
            error: { code: 'INVALID_JSON', message: 'Тело запроса должно быть корректным JSON в UTF-8' },
          });
          return;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendJson(res, 422, {
            ok: false,
            error: { code: 'VALIDATION_ERROR', message: 'Тело запроса должно быть JSON-объектом' },
          });
          return;
        }
      }
      // Проверка остановки могла измениться только после await чтения тела;
      // сама транзакция синхронна и не прерывается между статусами.
      if (this.stopping) {
        sendJson(res, 503, {
          ok: false,
          error: { code: 'SHUTTING_DOWN', message: 'Сервер завершает работу' },
        });
        return;
      }
      const result = approveTaskFromHub(this.config.queueDb, approval.taskId);
      sendJson(res, result.status, result.payload);
      return;
    }

    if (path === '/ws') {
      if (method !== 'GET') {
        sendJson(
          res,
          405,
          {
            ok: false,
            error: { code: 'METHOD_NOT_ALLOWED', message: 'Поддерживается только GET' },
          },
          { Allow: 'GET' },
        );
        return;
      }
      sendJson(
        res,
        426,
        {
          ok: false,
          error: { code: 'UPGRADE_REQUIRED', message: 'Требуется WebSocket-обновление протокола' },
        },
        { Upgrade: 'websocket', Connection: 'Upgrade' },
      );
      return;
    }

    sendJson(res, 404, {
      ok: false,
      error: { code: 'NOT_FOUND', message: 'Маршрут не найден' },
    });
  }

  _handleUpgrade(req, socket, head) {
    socket.on('error', () => {});
    if (this.stopping) {
      sendRawError(socket, 503, 'SHUTTING_DOWN', 'Сервер завершает работу');
      return;
    }
    const url = parseRequestTarget(req.url);
    if (!url || url.pathname !== '/ws') {
      sendRawError(socket, 404, 'NOT_FOUND', 'Маршрут не найден');
      return;
    }
    if (req.method !== 'GET') {
      sendRawError(socket, 405, 'METHOD_NOT_ALLOWED', 'Поддерживается только GET', {
        Allow: 'GET',
      });
      return;
    }
    // Авторизация выполняется до handleUpgrade: при отказе протокол не
    // переключается, клиент получает обычный HTTP 401.
    if (!this._authorized(req, this.config.deviceToken)) {
      sendRawError(socket, 401, 'UNAUTHORIZED', 'Требуется корректный deviceToken', {
        'WWW-Authenticate': 'Bearer',
      });
      return;
    }
    try {
      this.wsHub.handleUpgrade(req, socket, head);
    } catch {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Останавливает приём, опрос очереди, WebSocket-сессии (1001 + ожидание
   * close handshake), HTTP-соединения и закрывает SQLite. Идемпотентно.
   */
  stop() {
    if (this._stopPromise) return this._stopPromise;
    this.stopping = true;
    this._stopPromise = (async () => {
      try {
        this.poller?.stop();
      } catch {
        // ignore
      }
      const pending = [];
      if (this.wsHub) {
        pending.push(this.wsHub.close({ timeoutMs: 1500 }).catch(() => {}));
      }
      if (this.server?.listening) {
        pending.push(closeHttpServer(this.server, 1500));
      } else if (this.server) {
        this.server.closeIdleConnections?.();
      }
      await Promise.all(pending);
      try {
        this.store.close();
      } catch {
        // Соединение могло быть уже закрыто.
      }
      this.started = false;
      this.stopped = true;
    })();
    return this._stopPromise;
  }
}

export function createNotificationHub(config, options = {}) {
  return new NotificationHub(config, options);
}
