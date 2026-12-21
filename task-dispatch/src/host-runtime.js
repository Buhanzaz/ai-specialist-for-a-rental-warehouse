import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

/**
 * Adapter between the dispatcher and the Host-only DSH Cordis services.
 *
 * The disposable root agent is only a live parent for independently spawned
 * subagents. It receives no work and no messages of its own.
 */
export function createHostRuntime(ctx, settings) {
  if (!ctx?.agents || typeof ctx.agents.create !== 'function') {
    throw new Error('task-dispatch: Host service "agents" is unavailable');
  }
  if (!ctx?.subagents || typeof ctx.subagents.startActivation !== 'function') {
    throw new Error('task-dispatch: Host service "subagents" is unavailable');
  }
  const agentPresets = ctx.get?.('agentPresets') ?? ctx.agentPresets;
  const permissionPresets = ctx.get?.('permissionPresets') ?? ctx.permissionPresets;
  if (!agentPresets || typeof agentPresets.mount !== 'function') {
    throw new Error('task-dispatch: Host service "agentPresets" is unavailable');
  }
  if (
    !permissionPresets ||
    typeof permissionPresets.set !== 'function' ||
    typeof permissionPresets.current !== 'function'
  ) {
    throw new Error('task-dispatch: Host service "permissionPresets" is unavailable');
  }

  let parentHandle = null;
  let parentPromise = null;
  let disposePromise = null;
  let disposed = false;
  const activeActivations = new Set();

  async function createParent() {
    const sessionId = randomUUID();
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: resolve(settings.workspaceRoot), agentPreset: settings.agentPreset },
      setup: async (agentCtx) => {
        await agentPresets.mount(agentCtx, settings.agentPreset);
      },
      agentOptions: {
        provider: settings.provider,
        model: settings.model,
        reasoningEffort: settings.reasoningEffort,
      },
    });
    if (!handle?.agent) throw new Error('task-dispatch: Host agents.create did not return an agent handle');
    try {
      // Скрытый родитель создаётся программно и иначе получает только
      // стандартный workspace-write. Явно даём этому одноразовому контейнеру
      // полный доступ, чтобы его единственный дочерний воркер мог запускать
      // разрешённый репозиторием Playwright/Chrome. Решение принимает владелец
      // при подтверждении задачи; дочерний approval всё равно фиксируется never.
      if (permissionPresets.current(handle.agent.session) !== settings.permissionPreset) {
        permissionPresets.set(handle.agent.session, settings.permissionPreset);
      }
      const effective = permissionPresets.current(handle.agent.session);
      if (effective !== settings.permissionPreset) {
        throw new Error(
          `task-dispatch: permission preset "${settings.permissionPreset}" was not applied (effective "${effective}")`,
        );
      }
    } catch (error) {
      try {
        await handle.dispose();
      } catch {
        // Исходная ошибка композиции важнее ошибки отката.
      }
      throw error;
    }
    parentHandle = handle;
    return handle.agent;
  }

  async function ensureParent() {
    if (disposed) throw Object.assign(new Error('task-dispatch runtime is disposed'), { code: 'RUNTIME_DISPOSED' });
    if (parentHandle) return parentHandle.agent;
    if (!parentPromise) {
      parentPromise = createParent().catch((error) => {
        parentPromise = null;
        throw error;
      });
    }
    return parentPromise;
  }

  async function startActivation(input) {
    if (disposed) throw Object.assign(new Error('task-dispatch runtime is disposed'), { code: 'RUNTIME_DISPOSED' });
    const raw = await ctx.subagents.startActivation(input);
    if (!raw || !raw.result || typeof raw.result.then !== 'function') {
      throw new Error('task-dispatch: Host subagents.startActivation returned an invalid activation');
    }
    const tracked = {
      get childId() {
        return raw.childId;
      },
      get name() {
        return raw.name;
      },
      get messageId() {
        return raw.messageId;
      },
      result: raw.result,
      async dispose() {
        if (!activeActivations.has(tracked)) return;
        try {
          if (typeof raw.dispose === 'function') await raw.dispose();
        } finally {
          activeActivations.delete(tracked);
        }
      },
    };
    activeActivations.add(tracked);
    return tracked;
  }

  async function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      const errors = [];
      for (const activation of [...activeActivations]) {
        try {
          await activation.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (parentPromise) {
        try {
          await parentPromise;
        } catch (error) {
          errors.push(error);
        }
      }
      if (parentHandle && typeof parentHandle.dispose === 'function') {
        try {
          await parentHandle.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      parentHandle = null;
      parentPromise = null;
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'task-dispatch runtime disposal failed');
    })();
    return disposePromise;
  }

  return { ensureParent, startActivation, dispose };
}
