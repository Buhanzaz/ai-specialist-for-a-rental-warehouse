import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.js';

test('normalizeConfig defaults to the working test queue and low-effort V4.1 Flash', () => {
  const config = normalizeConfig({}, { env: {} });
  assert.equal(config.provider, 'opencode-go');
  assert.equal(config.model, 'deepseek-v4.1-flash');
  assert.equal(config.reasoningEffort, 'low');
  assert.equal(config.subagentProvider, 'spawn');
  assert.equal(config.agentPreset, 'standard');
  assert.equal(config.permissionPreset, 'danger-full-access');
  assert.equal(config.pollIntervalMs, 1000);
  assert.equal(config.maxConcurrent, 1);
  assert.match(config.dbPath.replaceAll('\\', '/'), /\.runtime\/queue-test\/tasks\.sqlite3$/);
  assert.equal(DEFAULT_CONFIG.reasoningEffort, 'low');
});

test('normalizeConfig accepts explicit paths and validates finite positive settings', () => {
  const config = normalizeConfig({
    workspaceRoot: 'C:/work/project',
    dbPath: '.runtime/queue-test/tasks.sqlite3',
    pollIntervalMs: 250,
    maxConcurrent: 3,
  });
  assert.equal(config.dbPath, 'C:\\work\\project\\.runtime\\queue-test\\tasks.sqlite3');
  assert.equal(config.pollIntervalMs, 250);
  assert.equal(config.maxConcurrent, 3);
  assert.throws(() => normalizeConfig({ maxConcurrent: 0 }), /maxConcurrent/);
  assert.throws(() => normalizeConfig({ maxConcurrent: 9 }), /maxConcurrent/);
  assert.throws(() => normalizeConfig({ pollIntervalMs: -1 }), /pollIntervalMs/);
  assert.throws(() => normalizeConfig({ reasoningEffort: '' }), /reasoningEffort/);
  assert.throws(() => normalizeConfig({ provider: 'other' }), /provider/);
  assert.throws(() => normalizeConfig({ agentPreset: '../unsafe' }), /agentPreset/);
  assert.throws(() => normalizeConfig({ permissionPreset: 'workspace-write' }), /permissionPreset/);
});
