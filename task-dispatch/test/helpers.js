import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue } from '../../chat-intake/src/queue/queue.js';

export function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'task-dispatch-test-'));
  const dbPath = join(dir, 'tasks.sqlite3');
  // Register this cleanup AFTER every t.after(() => store.close()) in the
  // test: node:test runs after hooks in registration order.
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  return { dir, dbPath, cleanup };
}

let fixtureCounter = 0;

/** Create a real task through the first agent's public queue API. */
export function seedTask(dbPath, overrides = {}) {
  fixtureCounter += 1;
  const n = fixtureCounter;
  const dialogId = overrides.dialogId ?? `fixture-dialog-${n}`;
  const triggerId = overrides.triggerId ?? `fixture-trigger-${n}`;
  const batchId = overrides.batchId ?? `fixture-batch-${n}`;
  const createdAt = overrides.createdAt ?? `2026-12-21T10:00:${String(n).padStart(2, '0')}.000Z`;
  const queue = openQueue(dbPath, { now: () => createdAt });
  try {
    queue.createPendingBatch({
      id: batchId,
      dialogId,
      dialogName: overrides.dialogName ?? 'Test User',
      triggerMessageIds: [triggerId],
      lastTriggerMessageId: triggerId,
      lastTriggerAt: createdAt,
      messages: [
        {
          id: triggerId,
          direction: 'incoming',
          timeLabel: '10:00',
          text: overrides.messageText ?? 'Нужна одна бытовка БК-1, Обычная, ДВП, СПб',
        },
      ],
    });
    const enqueued = queue.enqueueTaskFromBatch(
      batchId,
      {
        title: overrides.title ?? `Задача ${n}: бытовка БК-1`,
        brief: overrides.brief ?? 'Менеджер просит одну бытовку БК-1 в Санкт-Петербурге.',
        requirements: overrides.requirements ?? {
          items: [{ type: 'БК-1', quantity: 1, finish: 'ДВП', category: 'Обычная' }],
        },
        uncertainties: overrides.uncertainties ?? ['Срок аренды не указан.'],
      },
      { validator: undefined },
    );
    return enqueued.task;
  } finally {
    queue.close();
  }
}

export async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export class FakeSubscription {
  constructor() {
    this.listeners = new Set();
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) listener(event);
  }
}

export class FakeRuntime {
  constructor() {
    this.parent = { id: 'parent-test-root' };
    this.calls = [];
    this.ensureCalls = 0;
    this.disposed = false;
    this.subscriptions = [];
  }

  async ensureParent() {
    this.ensureCalls += 1;
    return this.parent;
  }

  async startActivation(input) {
    const index = this.calls.length + 1;
    const subscription = new FakeSubscription();
    const call = {
      index,
      input,
      subscription,
      childId: `child-test-${index}`,
      disposed: false,
    };
    input.signal.addEventListener(
      'abort',
      () => {
        subscription.resolve({ output: [], stopReason: 'aborted' });
      },
      { once: true },
    );
    this.calls.push(call);
    return {
      childId: call.childId,
      result: subscription.promise,
      dispose: async () => {
        call.disposed = true;
      },
    };
  }

  async dispose() {
    this.disposed = true;
  }
}
