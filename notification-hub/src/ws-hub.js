import { WebSocket, WebSocketServer } from 'ws';

export const PROTOCOL_VERSION = 1;
export const WS_BACKFILL_PAGE_SIZE = 100;
export const DEFAULT_PING_INTERVAL_MS = 30_000;
export const DEFAULT_SUBSCRIBE_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024;
export const WS_CLOSE_POLICY = 1008;
export const WS_CLOSE_GOING_AWAY = 1001;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function positiveInteger(value, fallback, minimum = 1) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < minimum) {
    throw new TypeError(`Ожидается целое число не меньше ${minimum}`);
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * WebSocket-слой моста. Состояние подписки каждого соединения независимо.
 *
 * Ключевой инвариант доставки: синхронный обработчик subscribe за один тик
 * event loop читает latestId, отправляет welcome, страницы догрузки и synced и
 * только затем помечает клиента подписанным. Вставка события и broadcast тоже
 * синхронны, поэтому событие либо попадает в снимок latestId и в догрузку,
 * либо гарантированно застаёт клиента подписанным и уходит live-кадром.
 */
export class WsHub {
  constructor({
    store,
    logger = null,
    pingIntervalMs,
    subscribeTimeoutMs,
    maxFrameBytes,
  }) {
    if (!store || typeof store.getLatestEventId !== 'function') {
      throw new TypeError('WsHub требует открытый EventStore');
    }
    this.store = store;
    this.logger = logger;
    this.pingIntervalMs = positiveInteger(pingIntervalMs, DEFAULT_PING_INTERVAL_MS, 10);
    this.subscribeTimeoutMs = positiveInteger(
      subscribeTimeoutMs,
      DEFAULT_SUBSCRIBE_TIMEOUT_MS,
      10,
    );
    this.maxFrameBytes = positiveInteger(maxFrameBytes, DEFAULT_MAX_FRAME_BYTES, 1024);
    this.clients = new Set();
    this.closed = false;
    this._closePromise = null;

    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: this.maxFrameBytes,
    });
    this.wss.on('connection', (ws) => this._handleConnection(ws));
    this.wss.on('error', () => {
      this.logger?.warn('Ошибка WebSocket-сервера');
    });

    // WebSocket ping-кадры, независимые от прикладного {type:"ping"}.
    this._heartbeatTimer = setInterval(() => this._heartbeat(), this.pingIntervalMs);
    this._heartbeatTimer.unref?.();
  }

  handleUpgrade(req, socket, head) {
    if (this.closed) {
      socket.destroy();
      return;
    }
    socket.setNoDelay?.(true);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  _handleConnection(ws) {
    if (this.closed) {
      try {
        ws.close(WS_CLOSE_GOING_AWAY, 'SERVER_STOPPING');
      } catch {
        ws.terminate();
      }
      return;
    }

    const client = {
      ws,
      alive: true,
      subscribed: false,
      rejected: false,
      deviceId: null,
      after: null,
      sentThrough: 0,
      subscribeTimer: null,
    };
    this.clients.add(client);

    client.subscribeTimer = setTimeout(() => {
      client.subscribeTimer = null;
      if (client.subscribed || client.rejected) return;
      client.rejected = true;
      this._safeClose(ws, WS_CLOSE_POLICY, 'SUBSCRIBE_TIMEOUT');
    }, this.subscribeTimeoutMs);
    client.subscribeTimer.unref?.();

    ws.on('message', (data, isBinary) => {
      client.alive = true;
      if (isBinary) return; // Бинарные кадры не являются частью протокола.
      this._onClientMessage(client, data);
    });
    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('ping', () => {
      client.alive = true;
    });
    ws.on('error', () => {
      // Ошибка одного сокета не должна влиять на остальных клиентов.
    });
    ws.on('close', () => {
      this._forgetClient(client);
    });
  }

  _onClientMessage(client, data) {
    if (client.rejected || this.closed) return;
    let message;
    try {
      const text =
        typeof data === 'string'
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8');
      message = JSON.parse(text);
    } catch {
      return; // Некорректный JSON игнорируем; таймер первого subscribe продолжает идти.
    }
    if (!isPlainObject(message) || typeof message.type !== 'string') return;

    if (message.type === 'ping') {
      this._send(client.ws, { type: 'pong', id: message.id ?? null });
      return;
    }
    if (message.type !== 'subscribe') return;
    if (client.subscribed) return; // Повторный subscribe не меняет курсор соединения.
    this._subscribe(client, message);
  }

  _subscribe(client, message) {
    if (message.protocol !== PROTOCOL_VERSION) {
      this._reject(client, 'BAD_SUBSCRIBE', 'Поле protocol должно быть равно 1');
      return;
    }
    if (typeof message.deviceId !== 'string' || !UUID_PATTERN.test(message.deviceId)) {
      this._reject(client, 'BAD_SUBSCRIBE', 'Поле deviceId должно быть UUID устройства');
      return;
    }
    if (
      typeof message.after !== 'number' ||
      !Number.isSafeInteger(message.after) ||
      message.after < 0
    ) {
      this._reject(
        client,
        'BAD_SUBSCRIBE',
        'Поле after должно быть неотрицательным целым безопасным числом',
      );
      return;
    }

    let latestId;
    try {
      latestId = this.store.getLatestEventId();
    } catch {
      this._internalClose(client);
      return;
    }

    if (message.after > latestId) {
      this._reject(client, 'CURSOR_AHEAD', 'Курсор after больше последнего id журнала');
      return;
    }

    // Весь блок ниже синхронен: между снимком latestId, догрузкой и регистрацией
    // для live-рассылки нет ни одного await/callback, куда могла бы вклиниться
    // вставка нового события.
    try {
      this._clearSubscribeTimer(client);
      if (!this._send(client.ws, {
        type: 'welcome',
        protocol: PROTOCOL_VERSION,
        serverId: this.store.serverId,
        latestId,
      })) {
        return;
      }

      let cursor = message.after;
      while (cursor < latestId) {
        const events = this.store.getEventsAfter(cursor, WS_BACKFILL_PAGE_SIZE);
        if (events.length === 0) break;
        if (!this._send(client.ws, { type: 'events', events, latestId })) return;
        cursor = events[events.length - 1].id;
      }

      if (!this._send(client.ws, { type: 'synced', latestId })) return;

      client.deviceId = message.deviceId;
      client.after = message.after;
      client.sentThrough = latestId;
      client.subscribed = true;
    } catch {
      this._internalClose(client);
    }
  }

  _reject(client, code, message) {
    client.rejected = true;
    this._clearSubscribeTimer(client);
    this._send(client.ws, { type: 'error', code, message });
    this._safeClose(client.ws, WS_CLOSE_POLICY, code);
  }

  _internalClose(client) {
    client.rejected = true;
    client.subscribed = false;
    this._clearSubscribeTimer(client);
    this._safeClose(client.ws, 1011, 'INTERNAL_ERROR');
  }

  _clearSubscribeTimer(client) {
    if (client.subscribeTimer !== null) {
      clearTimeout(client.subscribeTimer);
      client.subscribeTimer = null;
    }
  }

  _forgetClient(client) {
    this.clients.delete(client);
    this._clearSubscribeTimer(client);
  }

  _send(ws, payload) {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  _safeClose(ws, code, reason) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(code, reason);
      }
    } catch {
      try {
        ws.terminate();
      } catch {
        // Сокет уже закрыт.
      }
    }
  }

  /**
   * Рассылает уже сохранённое событие подписанным клиентам строго по одному разу.
   * Вызывается синхронно из ingest сразу после INSERT.
   */
  broadcast(event) {
    for (const client of this.clients) {
      if (!client.subscribed || client.rejected) continue;
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (!Number.isSafeInteger(event.id) || event.id <= client.sentThrough) continue;
      if (this._send(client.ws, { type: 'event', event })) {
        client.sentThrough = event.id;
      } else {
        client.rejected = true;
        try {
          client.ws.terminate();
        } catch {
          // Сокет уже закрыт.
        }
      }
    }
  }

  _heartbeat() {
    for (const client of this.clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (!client.alive) {
        client.rejected = true;
        try {
          client.ws.terminate();
        } catch {
          // Сокет уже закрыт.
        }
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        client.rejected = true;
        try {
          client.ws.terminate();
        } catch {
          // Сокет уже закрыт.
        }
      }
    }
  }

  /**
   * Аккуратное завершение: шлём 1001, ждём close handshake, по таймауту
   * принудительно уничтожаем оставшиеся сокеты. Повторный вызов идемпотентен.
   */
  close({ timeoutMs = 2000 } = {}) {
    if (this._closePromise) return this._closePromise;
    this.closed = true;
    clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;

    const clients = [...this.clients];
    for (const client of clients) this._clearSubscribeTimer(client);

    this._closePromise = new Promise((resolve) => {
      let remaining = clients.length;
      let settled = false;
      let forceTimer = null;
      let finishWssTimer = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (forceTimer) clearTimeout(forceTimer);
        if (finishWssTimer) clearTimeout(finishWssTimer);
        // Даже если wss.close не вызовет callback (нестандартная среда),
        // завершение сервера не должно зависать.
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          resolve();
        };
        finishWssTimer = setTimeout(release, 250);
        finishWssTimer.unref?.();
        try {
          this.wss.close(() => release());
        } catch {
          release();
        }
      };

      const gone = () => {
        remaining -= 1;
        if (remaining <= 0) finish();
      };

      if (remaining === 0) {
        finish();
        return;
      }

      for (const client of clients) {
        if (client.ws.readyState === WebSocket.CLOSED) {
          remaining -= 1;
        } else {
          client.ws.once('close', gone);
        }
      }
      if (remaining <= 0) {
        finish();
        return;
      }

      for (const client of clients) {
        if (client.ws.readyState === WebSocket.CLOSED) continue;
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.close(WS_CLOSE_GOING_AWAY, 'SERVER_STOPPING');
          } else {
            client.ws.terminate();
          }
        } catch {
          try {
            client.ws.terminate();
          } catch {
            // Сокет уже закрыт.
          }
        }
      }

      forceTimer = setTimeout(() => {
        for (const client of clients) {
          try {
            client.ws.terminate();
          } catch {
            // Сокет уже закрыт.
          }
        }
        finish();
      }, timeoutMs);
      forceTimer.unref?.();
    });

    return this._closePromise;
  }
}
