import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeConfig } from '../src/config.js';
import { createHostRuntime } from '../src/host-runtime.js';
import { apply, inject, name } from '../src/plugin.js';
import { runCli } from '../src/cli.js';
import { openDispatchStore } from '../src/store.js';
import { seedTask, tempDb, waitFor } from './helpers.js';

function fakeContext() {
  const agents = { createCalls: [], handles: [] };
  const agentPresets = { mounts: [], mountCalls: [] };
  agentPresets.mount = async (agentCtx, preset) => {
    agentPresets.mountCalls.push({ agentCtx, preset });
    return { id: preset };
  };
  const permissionPresets = { calls: [], values: new Map() };
  permissionPresets.current = (session) => permissionPresets.values.get(session) ?? 'workspace-write';
  permissionPresets.set = (session, preset) => {
    permissionPresets.calls.push({ session, preset });
    permissionPresets.values.set(session, preset);
  };
  agents.create = async (options) => {
    const call = { options };
    agents.createCalls.push(call);
    let disposed = false;
    const session = { id: `session-test-${agents.handles.length + 1}` };
    const agentCtx = { scoped: true };
    const handle = {
      agent: { id: `root-test-${agents.handles.length + 1}`, sessionId: options.sessionId, session },
      dispose: async () => {
        disposed = true;
        call.disposed = true;
      },
      get disposed() { return disposed; },
    };
    if (typeof options.setup === 'function') await options.setup(agentCtx);
    agents.handles.push(handle);
    return handle;
  };
  const subagents = { startCalls: [], activations: [] };
  subagents.startActivation = async (spec) => {
    let disposed = false;
    const activation = {
      childId: `child-test-${subagents.activations.length + 1}`,
      name: `agent-${subagents.activations.length + 1}`,
      messageId: `message-${subagents.activations.length + 1}`,
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: 'Отчёт субагента.' }],
        structured: { outcome: 'completed', summary: 'Отчёт субагента.', performedActions: ['Проверено тестовое действие.'], reply: 'Готовый ответ клиенту.' },
      }),
      dispose: async () => { disposed = true; activation.disposed = true; },
      disposed: false,
    };
    subagents.startCalls.push(spec);
    subagents.activations.push(activation);
    return activation;
  };
  const ctx = {
    agents,
    subagents,
    agentPresets,
    permissionPresets,
    logger: { warn() {} },
    disposer: null,
    effect(fn) {
      this.disposer = fn();
      return this.disposer;
    },
  };
  return ctx;
}

test('host runtime creates one lazy live parent and wires exact subagent activations', async () => {
  const ctx = fakeContext();
  const settings = normalizeConfig({ workspaceRoot: 'C:/work/space' });
  const runtime = createHostRuntime(ctx, settings);
  const [a, b] = await Promise.all([runtime.ensureParent(), runtime.ensureParent()]);
  assert.equal(a, b);
  assert.equal(ctx.agents.createCalls.length, 1);
  const create = ctx.agents.createCalls[0].options;
  assert.match(create.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(create.meta.cwd, 'C:\\work\\space');
  assert.equal(create.meta.agentPreset, 'standard');
  assert.equal(ctx.agentPresets.mountCalls.length, 1);
  assert.equal(ctx.agentPresets.mountCalls[0].preset, 'standard');
  assert.deepEqual(ctx.permissionPresets.calls, [
    { session: a.session, preset: 'danger-full-access' },
  ]);
  assert.equal(ctx.permissionPresets.current(a.session), 'danger-full-access');
  assert.deepEqual(create.agentOptions, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });

  const spec = {
    provider: 'spawn',
    agentPreset: 'standard',
    parent: a,
    label: 'task:x',
    prompt: [{ type: 'text', text: 'brief' }],
    signal: new AbortController().signal,
    delivery: 'caller',
    agentOptions: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' },
  };
  const activation = await runtime.startActivation(spec);
  assert.equal(ctx.subagents.startCalls[0], spec);
  assert.equal(activation.childId, 'child-test-1');
  assert.equal((await activation.result).stopReason, 'completed');
  await activation.dispose();
  assert.equal(ctx.subagents.activations[0].disposed, true);
  await runtime.dispose();
  assert.equal(ctx.agents.handles[0].disposed, true);
  assert.equal(ctx.subagents.activations[0].disposed, true);
  await runtime.dispose();
  await assert.rejects(() => runtime.ensureParent(), (error) => error.code === 'RUNTIME_DISPOSED');
});

test('host runtime retries parent creation after a transient failure', async () => {
  const ctx = fakeContext();
  const original = ctx.agents.create;
  let failed = false;
  ctx.agents.create = async (options) => {
    if (!failed) {
      failed = true;
      throw new Error('registry warming up');
    }
    return original(options);
  };
  const runtime = createHostRuntime(ctx, normalizeConfig({}));
  await assert.rejects(() => runtime.ensureParent(), /registry warming up/);
  const parent = await runtime.ensureParent();
  assert.equal(parent.id, 'root-test-1');
  await runtime.dispose();
});

test('plugin exports Host-only Cordis metadata, starts dispatcher and cleans up', async (t) => {
  const { dbPath, dir, cleanup } = tempDb(t);
  const task = seedTask(dbPath);
  const approvalStore = openDispatchStore(dbPath);
  approvalStore.approveTask(task.id, { actor: 'test-owner' });
  approvalStore.close();
  assert.equal(name, 'task-dispatch');
  assert.deepEqual(inject, ['agents', 'subagents', 'agentPresets', 'permissionPresets']);
  const ctx = fakeContext();
  const out = [];
  const dispose = apply(ctx, {
    workspaceRoot: dir,
    dbPath,
    pollIntervalMs: 10,
    maxConcurrent: 1,
    replyDeliveryEnabled: false,
  });
  let store;
  t.after(async () => {
    await dispose?.();
    store?.close();
    cleanup();
  });
  const activation = await waitFor(() => ctx.subagents.activations[0]);
  assert.equal(ctx.subagents.startCalls.length, 1);
  assert.equal(ctx.agents.createCalls.length, 1);
  assert.equal(ctx.subagents.startCalls[0].delivery, 'caller');
  assert.equal(ctx.subagents.startCalls[0].provider, 'spawn');
  assert.equal(ctx.subagents.startCalls[0].agentPreset, 'standard');
  assert.equal(ctx.subagents.startCalls[0].outputSchema.properties.outcome.enum.includes('completed'), true);
  assert.equal(ctx.permissionPresets.current(ctx.agents.handles[0].agent.session), 'danger-full-access');
  assert.deepEqual(ctx.subagents.startCalls[0].agentOptions, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  store = openDispatchStore(dbPath);
  await waitFor(() => store.getTask(task.id).status === 'completed');
  assert.equal(store.listDispatches(task.id)[0].status, 'completed');
  assert.equal(store.listDispatches(task.id)[0].resultJson.structured.outcome, 'completed');
  assert.match(store.getTask(task.id).title, /Задача/);
  assert.equal(activation.disposed, true);
  assert.ok(out.length === 0);
  await ctx.disposer();
  assert.equal(ctx.agents.handles[0].disposed, true);
});

test('CLI explicitly approves a task and prints machine-readable status', (t) => {
  const { dbPath, cleanup } = tempDb(t);
  const task = seedTask(dbPath);
  let store;
  t.after(() => {
    store?.close();
    cleanup();
  });
  const stdout = [];
  const stderr = [];
  const io = {
    stdout: { write: (chunk) => stdout.push(chunk) },
    stderr: { write: (chunk) => stderr.push(chunk) },
    env: {},
  };
  assert.equal(runCli(['approve', task.id, '--db', dbPath, '--actor', 'owner'], io), 0);
  assert.match(stdout.join(''), new RegExp(`подтверждена.*${task.id}|${task.id}.*подтверждена`, 'i'));
  store = openDispatchStore(dbPath);
  assert.equal(store.getTask(task.id).status, 'approved');
  assert.equal(store.getTaskEvents(task.id).at(-1).eventType, 'task_approved');
  assert.equal(store.getTaskEvents(task.id).at(-1).actor, 'owner');

  stdout.length = 0;
  assert.equal(runCli(['status', task.id, '--db', dbPath, '--json'], io), 0);
  const status = JSON.parse(stdout.join(''));
  assert.equal(status.id, task.id);
  assert.equal(status.status, 'approved');
  assert.equal(status.dispatches.length, 0);

  stdout.length = 0;
  assert.equal(runCli(['approve', 'missing-task', '--db', dbPath], io), 1);
  assert.match(stderr.join(''), /\[TASK_NOT_FOUND\]/);
  assert.equal(runCli(['unknown-command'], io), 2);
});
