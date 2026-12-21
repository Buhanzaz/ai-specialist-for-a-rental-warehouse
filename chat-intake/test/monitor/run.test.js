import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { runNotifyLoop, runNotifyOnce } from '../../src/monitor/run.js';
import {
  FakeBitrix,
  message,
  notifyConfig,
  personalRow,
  personalView,
  respondJson,
  startIngestServer,
  tempDir,
} from './helpers.js';

function makePortal() {
  const bitrix = new FakeBitrix({
    rows: [personalRow('501', 'Иван', { preview: 'Старое', unread: false, unreadCount: 0 })],
    views: {
      501: personalView('501', 'Иван', [message('100', 'incoming', 'Старое входящее')]),
    },
  });
  return bitrix;
}

function makeConfig(t, server, extra = {}) {
  return notifyConfig({
    statePath: path.join(tempDir(t), 'state.json'),
    ingestUrl: server.url,
    ingestToken: 'loop-token-'.padEnd(48, 'x'),
    pollIntervalMs: 15_000,
    retryDelayMs: 5_000,
    auditIntervalMs: 900_000,
    httpTimeoutMs: 1_000,
    ...extra,
  });
}

test('runNotifyOnce: сам создаёт store и HTTP-клиент, 503/restart/201 без потери и без текста в сводке', async (t) => {
  const server = await startIngestServer(t, respondJson(201, { ok: true }));
  const bitrix = makePortal();
  const config = makeConfig(t, server);
  const now = () => new Date('2026-12-21T10:00:00.000Z');

  const baseline = await runNotifyOnce({ config, adapter: bitrix.adapter, now });
  assert.equal(baseline.ok, true);
  assert.equal(baseline.retry, false);
  assert.equal(baseline.summary.baselined, 1);
  assert.equal(server.requests.length, 0);

  bitrix.addMessage('501', message('101', 'incoming', 'Секретное новое сообщение'));
  bitrix.setRow('501', { unread: true, unreadCount: 1, preview: 'Секретное новое сообщение' });
  server.setHandler(respondJson(503, { ok: false }));
  const failed = await runNotifyOnce({ config, adapter: bitrix.adapter, now });
  assert.equal(failed.ok, false);
  assert.equal(failed.retry, true);
  assert.equal(failed.retryCode, 'INGEST_HTTP_RETRYABLE');
  assert.equal(failed.summary.eventsCreated, 1);
  assert.equal(failed.summary.eventsSent, 0);
  assert.equal(failed.summary.pendingRemaining, 1);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].method, 'POST');
  assert.equal(server.requests[0].url, '/internal/events');
  assert.equal(server.requests[0].headers.authorization, `Bearer ${config.ingestToken}`);
  assert.equal(server.requests[0].body.dedupeKey, 'bitrix24:message:501:101');

  const stored = JSON.parse((await import('node:fs')).readFileSync(config.statePath, 'utf8'));
  assert.equal(stored.dialogs['501'].cursorMessageId, '100');
  assert.equal(stored.pending.length, 1);
  const safe = JSON.stringify({ summary: failed.summary, retryCode: failed.retryCode, ok: failed.ok });
  assert.equal(safe.includes('Секретное новое сообщение'), false);
  assert.equal(safe.includes(config.ingestToken), false);

  server.setHandler(respondJson(201, { ok: true, id: 'accepted' }));
  const restarted = new FakeBitrix({ rows: bitrix.rows, views: bitrix.views });
  const delivered = await runNotifyOnce({ config, adapter: restarted.adapter, now });
  assert.equal(delivered.ok, true);
  assert.equal(delivered.retry, false);
  assert.equal(delivered.summary.eventsSent, 1);
  assert.equal(delivered.summary.pendingRemaining, 0);
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[1].body.dedupeKey, server.requests[0].body.dedupeKey);
  assert.deepEqual(server.requests[1].body, server.requests[0].body);
  const finalState = JSON.parse((await import('node:fs')).readFileSync(config.statePath, 'utf8'));
  assert.equal(finalState.dialogs['501'].cursorMessageId, '101');
  assert.equal(finalState.pending.length, 0);
  assert.equal(JSON.stringify(delivered).includes('Секретное новое сообщение'), false);
  assert.equal(JSON.stringify(delivered).includes(config.ingestToken), false);
});

test('runNotifyLoop: poll после успеха, retryDelay после сбоя, доставка pending на следующем тике', async (t) => {
  const server = await startIngestServer(t, respondJson(201, { ok: true }));
  const bitrix = makePortal();
  const config = makeConfig(t, server);
  const sleeps = [];
  const ticks = [];
  const seen = [];

  const outcome = await runNotifyLoop({
    config,
    adapter: bitrix.adapter,
    now: () => new Date('2026-12-21T10:00:00.000Z'),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    maxTicks: 3,
    onTick: (result, info) => {
      ticks.push(info.tick);
      seen.push({ retry: result.retry, created: result.summary.eventsCreated, sent: result.summary.eventsSent });
      if (info.tick === 1) {
        bitrix.addMessage('501', message('101', 'incoming', 'Ещё одно входящее'));
        bitrix.setRow('501', { unread: true, unreadCount: 1, preview: 'Ещё одно входящее' });
        server.setHandler(respondJson(503, { ok: false }));
      }
      if (info.tick === 2) {
        server.setHandler(respondJson(201, { ok: true }));
      }
    },
  });

  assert.equal(outcome.ticks, 3);
  assert.equal(outcome.stopped, false);
  assert.equal(outcome.ok, true);
  assert.deepEqual(ticks, [1, 2, 3]);
  assert.deepEqual(sleeps, [config.pollIntervalMs, config.retryDelayMs]);
  assert.deepEqual(seen, [
    { retry: false, created: 0, sent: 0 },
    { retry: true, created: 1, sent: 0 },
    { retry: false, created: 0, sent: 1 },
  ]);
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[0].body.messageId, '101');
  assert.equal(server.requests[1].body.dedupeKey, server.requests[0].body.dedupeKey);
  const state = JSON.parse((await import('node:fs')).readFileSync(config.statePath, 'utf8'));
  assert.equal(state.pending.length, 0);
  assert.equal(state.dialogs['501'].cursorMessageId, '101');
  assert.equal(JSON.stringify(outcome).includes('Ещё одно входящее'), false);
  assert.equal(JSON.stringify(outcome).includes(config.ingestToken), false);
});

test('runNotifyLoop: AbortSignal во время паузы и до старта не запускает лишних тиков', async () => {
  const controller = new AbortController();
  const bitrix = makePortal();
  let executed = 0;
  const adapter = {
    ...bitrix.adapter,
    listRecentForMonitor: async () => {
      executed += 1;
      return bitrix.adapter.listRecentForMonitor();
    },
  };
  const config = notifyConfig({ pollIntervalMs: 1234, retryDelayMs: 4321 });
  const delays = [];
  const outcome = await runNotifyLoop({
    config,
    adapter,
    store: {
      load: () => ({ version: 1, updatedAt: null, dialogs: {}, pending: [] }),
      save() {},
    },
    client: { send: async () => ({ ok: true, status: 201, duplicate: false, retryable: false }) },
    sleep: async (ms) => {
      delays.push(ms);
      controller.abort();
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    },
    signal: controller.signal,
  });
  assert.equal(outcome.ticks, 1);
  assert.equal(outcome.stopped, true);
  assert.equal(outcome.ok, true);
  assert.deepEqual(delays, [1234]);
  assert.equal(executed, 1);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  let calls = 0;
  const zero = await runNotifyLoop({
    config,
    adapter: {
      ...bitrix.adapter,
      listRecentForMonitor: async () => {
        calls += 1;
        return [];
      },
    },
    store: {
      load() {
        calls += 1;
        return { version: 1, updatedAt: null, dialogs: {}, pending: [] };
      },
      save() {},
    },
    client: { send: async () => ({ ok: true, status: 201, duplicate: false, retryable: false }) },
    sleep: async () => {
      calls += 1;
    },
    signal: alreadyAborted.signal,
  });
  assert.equal(zero.ticks, 0);
  assert.equal(zero.stopped, true);
  assert.equal(zero.ok, false);
  assert.equal(zero.lastResult, null);
  assert.equal(calls, 0);
});

test('runNotifyLoop: maxTicks ограничивает цикл, а неожиданная ошибка паузы не проглатывается', async () => {
  const bitrix = makePortal();
  const config = notifyConfig();
  let store = {
    state: { version: 1, updatedAt: null, dialogs: {}, pending: [] },
    load() {
      return structuredClone(this.state);
    },
    save() {
      // runMonitorTick мутирует загруженный объект; для этого теста достаточно
      // клиента, который подтверждает всё без сети.
    },
  };
  const client = { send: async () => ({ ok: true, status: 201, duplicate: false, retryable: false }) };
  let sleeps = 0;
  const limited = await runNotifyLoop({
    config,
    adapter: bitrix.adapter,
    store,
    client,
    sleep: async () => {
      sleeps += 1;
    },
    maxTicks: 0,
  });
  assert.equal(limited.ticks, 0);
  assert.equal(limited.stopped, false);
  assert.equal(limited.ok, false);
  assert.equal(sleeps, 0);

  bitrix.resetLogs();
  await assert.rejects(
    runNotifyLoop({
      config,
      adapter: bitrix.adapter,
      store,
      client,
      maxTicks: 4,
      sleep: async () => {
        sleeps += 1;
        throw new Error('boom-sleep');
      },
    }),
    /boom-sleep/,
  );
  assert.equal(sleeps, 1);
  assert.equal(bitrix.listLog.length, 1);
});
