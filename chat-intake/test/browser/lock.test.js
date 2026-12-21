import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BrowserLock } from '../../src/browser/lock.js';

function tempLockPath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-intake-lock-')), 'browser.lock');
}

test('a held browser lock rejects a second holder in the same runtime directory', () => {
  const lockPath = tempLockPath();
  const first = new BrowserLock(lockPath);
  const second = new BrowserLock(lockPath);

  first.acquire();
  try {
    assert.throws(() => second.acquire(), (error) => error.code === 'LOCKED');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  } finally {
    first.release();
    second.release();
  }
  assert.equal(fs.existsSync(lockPath), false);
});

test('a stale lock from a dead process is replaced, and release never removes someone else lock', () => {
  const lockPath = tempLockPath();
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483646, startedAt: '2000-01-01T00:00:00.000Z' }));
  const first = new BrowserLock(lockPath);
  first.acquire();
  const original = fs.readFileSync(lockPath, 'utf8');

  const foreign = new BrowserLock(lockPath, { ownerId: 'foreign-owner' });
  try {
    assert.throws(() => foreign.acquire(), (error) => error.code === 'LOCKED');
  } finally {
    foreign.release();
  }
  assert.equal(fs.readFileSync(lockPath, 'utf8'), original);
  first.release();
});
