import { randomUUID } from 'node:crypto';
import { buildTaskPrompt } from './prompt.js';
import { classifySubagentResult, TASK_RESULT_SCHEMA } from './result.js';

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * Poll the SQLite queue for explicitly approved tasks and launch one fresh
 * low-effort subagent per task. SQLite is the durable coordination boundary;
 * this class only holds runtime-local activations and timers.
 */
export function createDispatcher(options) {
  const {
    store,
    runtime,
    settings,
    workerId = `task-dispatch-${process.pid}`,
    onDiagnostic = () => {},
    delivery = null,
  } = options ?? {};
  if (!store || !runtime || !settings) throw new TypeError('store, runtime and settings are required');
  return new TaskDispatcher({ store, runtime, settings, workerId, onDiagnostic, delivery });
}

class TaskDispatcher {
  constructor({ store, runtime, settings, workerId, onDiagnostic, delivery }) {
    this.store = store;
    this.runtime = runtime;
    this.settings = settings;
    this.workerId = workerId;
    this.onDiagnostic = typeof onDiagnostic === 'function' ? onDiagnostic : () => {};
    this.delivery = delivery;
    this.parent = null;
    this.timer = null;
    this.inFlight = new Set();
    this.started = false;
    this.stopping = false;
    this.disposed = false;
    this.ticking = false;
    this.tickPromise = null;
    this.bootstrapPromise = null;
    this.disposePromise = null;
  }

  start() {
    if (this.started || this.stopping) return this;
    this.started = true;
    this.bootstrapPromise = this._bootstrap().catch((error) => {
      this._diagnose('DISPATCH_START_FAILED', error);
    });
    return this;
  }

  async _bootstrap() {
    let recovered = [];
    try {
      recovered = this.store.recoverInterruptedDispatches({
        reason: 'dispatcher restarted before the previous execution completed',
      });
    } catch (error) {
      this._diagnose('DISPATCH_RECOVERY_FAILED', error);
    }
    if (Array.isArray(recovered)) {
      for (const dispatch of recovered) {
        this.onDiagnostic({
          code: 'DISPATCH_RECOVERED_INTERRUPTED',
          at: nowIso(),
          dispatchId: dispatch.id,
          taskId: dispatch.taskId,
        });
      }
    }
    if (this.stopping) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.settings.pollIntervalMs);
    this.timer.unref?.();
    this.delivery?.start();
    await this.tick();
  }

  _diagnose(code, error, extra = {}) {
    try {
      this.onDiagnostic({
        code,
        at: nowIso(),
        message: errorMessage(error),
        ...extra,
      });
    } catch {
      // Diagnostics must never break dispatch or conceal the original failure.
    }
  }

  async tick() {
    if (this.stopping || this.ticking) return this.tickPromise ?? undefined;
    this.ticking = true;
    this.tickPromise = (async () => {
      try {
        while (!this.stopping && this.inFlight.size < this.settings.maxConcurrent) {
          if (!this.parent) {
            try {
              this.parent = await this.runtime.ensureParent();
            } catch (error) {
              this._diagnose('DISPATCH_TICK_FAILED', error);
              break;
            }
          }
          if (this.stopping || this.inFlight.size >= this.settings.maxConcurrent) break;
          let claim;
          try {
            claim = this.store.claimNextApproved({
              workerId: this.workerId,
              provider: this.settings.provider,
              model: this.settings.model,
              reasoningEffort: this.settings.reasoningEffort,
              subagentProvider: this.settings.subagentProvider,
            });
          } catch (error) {
            this._diagnose('DISPATCH_TICK_FAILED', error);
            break;
          }
          if (!claim) break;
          this._startEntry(claim);
        }
      } finally {
        this.ticking = false;
        this.tickPromise = null;
      }
    })();
    return this.tickPromise;
  }

  _startEntry(claim) {
    const controller = new AbortController();
    const entry = {
      claim,
      controller,
      activation: null,
      finalized: false,
      done: null,
    };
    this.inFlight.add(entry);
    entry.done = this._runEntry(entry)
      .catch((error) => {
        this._diagnose('DISPATCH_INTERNAL_ERROR', error, {
          dispatchId: claim.dispatch.id,
          taskId: claim.task.id,
        });
        this._finishEntry(entry, {
          status: 'failed',
          errorCode: 'DISPATCH_INTERNAL_ERROR',
          errorMessage: errorMessage(error),
          resultJson: { internalError: true },
        });
      })
      .finally(() => {
        this.inFlight.delete(entry);
        if (!this.stopping) void this.tick();
      });
  }

  _finishEntry(entry, outcome) {
    if (entry.finalized) return;
    entry.finalized = true;
    try {
      this.store.finishDispatch(entry.claim.dispatch.id, outcome);
    } catch (error) {
      if (error?.code !== 'DISPATCH_ALREADY_FINISHED') {
        this._diagnose('DISPATCH_FINALIZE_FAILED', error, {
          dispatchId: entry.claim.dispatch.id,
          taskId: entry.claim.task.id,
        });
      }
    }
  }

  async _runEntry(entry) {
    const { claim } = entry;
    try {
      const prompt = buildTaskPrompt(claim.task, { workspaceRoot: this.settings.workspaceRoot });
      const activation = await this.runtime.startActivation({
        provider: this.settings.subagentProvider,
        agentPreset: this.settings.agentPreset ?? 'standard',
        parent: this.parent,
        label: `task:${claim.task.id}`,
        prompt: [{ type: 'text', text: prompt }],
        outputSchema: TASK_RESULT_SCHEMA,
        signal: entry.controller.signal,
        delivery: 'caller',
        cwd: this.settings.workspaceRoot,
        agentOptions: {
          provider: this.settings.provider,
          model: this.settings.model,
          reasoningEffort: this.settings.reasoningEffort,
        },
      });
      if (!activation || typeof activation !== 'object') {
        throw new Error('runtime.startActivation returned no activation');
      }
      entry.activation = activation;
      this.store.markDispatchRunning(claim.dispatch.id, { childSessionId: activation.childId });
      const result = await activation.result;
      if (entry.controller.signal.aborted || this.stopping) {
        this._finishEntry(entry, {
          status: 'failed',
          errorCode: 'DISPATCH_CANCELLED',
          errorMessage: 'dispatcher stopped while the subagent was running',
          resultJson: { stopReason: 'aborted', childId: activation.childId },
        });
        return;
      }
      const classified = classifySubagentResult(result);
      const resultJson = {
        ...(classified.resultJson ?? {}),
        childId: activation.childId,
        ...(activation.name ? { childName: activation.name } : {}),
      };
      this._finishEntry(entry, {
        ...classified,
        resultJson,
      });
    } catch (error) {
      if (entry.finalized) return;
      const cancelled = entry.controller.signal.aborted || this.stopping;
      const code = cancelled
        ? 'DISPATCH_CANCELLED'
        : entry.activation
          ? 'SUBAGENT_ERROR'
          : 'DISPATCH_START_FAILED';
      this._finishEntry(entry, {
        status: 'failed',
        errorCode: code,
        errorMessage: errorMessage(error),
        resultJson: {
          childId: entry.activation?.childId ?? null,
          ...(cancelled ? { stopReason: 'aborted' } : {}),
        },
      });
    } finally {
      entry.finalized = true;
      if (entry.activation && typeof entry.activation.dispose === 'function') {
        try {
          await entry.activation.dispose();
        } catch (error) {
          this._diagnose('DISPATCH_ACTIVATION_DISPOSE_FAILED', error, {
            dispatchId: claim.dispatch.id,
            taskId: claim.task.id,
          });
        }
      }
    }
  }

  dispose() {
    if (this.disposePromise) return this.disposePromise;
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.disposePromise = (async () => {
      try {
        if (this.bootstrapPromise) await this.bootstrapPromise;
        if (this.tickPromise) await this.tickPromise;
        const entries = [...this.inFlight];
        for (const entry of entries) {
          entry.controller.abort();
          if (entry.activation && typeof entry.activation.dispose === 'function') {
            try {
              await entry.activation.dispose();
            } catch (error) {
              this._diagnose('DISPATCH_ACTIVATION_DISPOSE_FAILED', error, {
                dispatchId: entry.claim.dispatch.id,
                taskId: entry.claim.task.id,
              });
            }
          }
        }
        await Promise.allSettled(entries.map((entry) => entry.done));
        if (this.delivery?.dispose) await this.delivery.dispose();
        await this.runtime.dispose();
      } finally {
        this.disposed = true;
      }
    })();
    return this.disposePromise;
  }
}

export function makeWorkerId() {
  return `task-dispatch-${process.pid}-${randomUUID().slice(0, 8)}`;
}
