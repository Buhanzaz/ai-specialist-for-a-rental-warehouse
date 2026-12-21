import { setTimeout as delay } from 'node:timers/promises';

import { IngestClient } from './ingest-client.js';
import { runMonitorTick } from './monitor.js';
import { MonitorStateStore } from './state-store.js';

function makeDependencies({ client, store, config }) {
  return {
    client:
      client ??
      new IngestClient({
        url: config.ingestUrl,
        token: config.ingestToken,
        timeoutMs: config.httpTimeoutMs,
      }),
    store: store ?? new MonitorStateStore(config.statePath),
  };
}

/**
 * Один тик наблюдения. Возвращает безопасную сводку и код выхода:
 * 0 — тик чистый, 1 — были ошибки или неподтверждённый pending
 * (состояние сохранено, следующий запуск продолжит с того же места).
 */
export async function runNotifyOnce({
  config,
  adapter,
  client,
  store,
  now = () => new Date(),
}) {
  const dependencies = makeDependencies({ client, store, config });
  const result = await runMonitorTick({
    adapter,
    client: dependencies.client,
    store: dependencies.store,
    config,
    now,
  });
  return { ...result, ok: !result.retry && result.summary.errors === 0 };
}

async function pause(sleep, ms, signal) {
  if (signal?.aborted) return;
  try {
    await sleep(ms, signal ? { signal } : undefined);
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return;
    throw error;
  }
}

/**
 * Долгоживущий цикл: после успешного тика пауза pollIntervalMs, после
 * ошибки/неподтверждённого pending — retryDelayMs. Тик всегда доигрывает до
 * конца (включая сохранение state), сигнал останавливает только между тиками.
 * Повторный запуск не дублирует уведомления: dedupeKey стабилен, hub отвечает
 * 200 на уже принятое событие.
 */
export async function runNotifyLoop({
  config,
  adapter,
  client,
  store,
  now = () => new Date(),
  sleep = delay,
  signal,
  onTick = () => {},
  maxTicks = Number.POSITIVE_INFINITY,
}) {
  const dependencies = makeDependencies({ client, store, config });
  const limit =
    maxTicks === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Number.isInteger(maxTicks) && maxTicks > 0
        ? maxTicks
        : 0;
  let ticks = 0;
  let lastResult = null;
  while (ticks < limit && !signal?.aborted) {
    const result = await runMonitorTick({
      adapter,
      client: dependencies.client,
      store: dependencies.store,
      config,
      now,
    });
    ticks += 1;
    lastResult = result;
    onTick(result, { tick: ticks });
    if (ticks >= limit || signal?.aborted) break;
    await pause(sleep, result.retry ? config.retryDelayMs : config.pollIntervalMs, signal);
  }
  return {
    ticks,
    stopped: Boolean(signal?.aborted),
    ok: Boolean(lastResult && !lastResult.retry),
    lastResult,
  };
}
