import { normalizeConfig } from './config.js';
import { createReplyDelivery } from './delivery.js';
import { createDispatcher, makeWorkerId } from './dispatcher.js';
import { createHostRuntime } from './host-runtime.js';
import { openDispatchStore } from './store.js';

export const name = 'task-dispatch';
export const inject = ['agents', 'subagents', 'agentPresets', 'permissionPresets'];

/**
 * Host-only plugin entry point. It consumes explicitly approved tasks from
 * the first agent's SQLite queue and gives each one its own subagent.
 */
export function apply(ctx, rawConfig = {}) {
  const settings = normalizeConfig(rawConfig, { env: process.env });
  const store = openDispatchStore(settings.dbPath);
  let dispatcher;
  let disposePromise = null;
  try {
    const runtime = createHostRuntime(ctx, settings);
    const onDiagnostic = (diagnostic) => {
      const line = `task-dispatch ${diagnostic.code}: ${diagnostic.message ?? ''}`.trim();
      if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(line);
      else if (typeof ctx.logger === 'function') ctx.logger(line);
    };
    const delivery = createReplyDelivery({ store, settings, onDiagnostic });
    dispatcher = createDispatcher({
      store,
      runtime,
      settings,
      workerId: makeWorkerId(),
      onDiagnostic,
      delivery,
    });
    dispatcher.start();
  } catch (error) {
    store.close();
    throw error;
  }

  const dispose = () => {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      try {
        await dispatcher.dispose();
      } finally {
        store.close();
      }
    })();
    return disposePromise;
  };
  ctx.effect(() => dispose);
  return dispose;
}
