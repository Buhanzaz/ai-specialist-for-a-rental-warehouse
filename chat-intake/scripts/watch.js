#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ensureRuntimeDirectories, loadConfig } from '../src/browser/config.js';
import { BrowserLock } from '../src/browser/lock.js';
import {
  createCliScan,
  parseWatcherArgs,
  runWatcher,
} from '../src/watcher/watcher.js';

function writeStatus(statusPath, value) {
  fs.writeFileSync(statusPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const config = loadConfig(env);
  ensureRuntimeDirectories(config);
  const { intervalMs, maxTransientErrors } = parseWatcherArgs(args, env);
  const statusPath = path.join(config.runtimeRoot, 'watcher-status.json');
  const lock = new BrowserLock(path.join(config.runtimeRoot, 'watcher.lock'));
  const startedAt = new Date().toISOString();
  let lockHeld = false;

  const publish = (value) => {
    const status = { pid: process.pid, intervalMs, maxTransientErrors, updatedAt: new Date().toISOString(), ...value };
    writeStatus(statusPath, status);
  };

  try {
    lock.acquire();
    lockHeld = true;
    publish({ state: 'watching', startedAt, scans: 0 });
    console.log(JSON.stringify({ event: 'watching', intervalMs, maxTransientErrors }));

    const result = await runWatcher({
      scan: createCliScan({
        cwd: config.moduleRoot,
        env,
        timeoutMs: Math.max(600_000, config.scanTimeoutMs * 3),
      }),
      intervalMs,
      maxTransientErrors,
      onEvent(event) {
        if (event.event === 'scan_ok') {
          publish({
            state: 'watching',
            startedAt,
            scans: event.scans,
            lastScanAt: new Date().toISOString(),
            pendingCount: 0,
            summary: event.summary,
          });
        } else if (event.event === 'transient_error') {
          publish({
            state: 'retrying',
            startedAt,
            scans: event.scans,
            code: event.code,
            message: event.message,
            consecutiveTransientErrors: event.consecutiveTransientErrors,
            maxTransientErrors: event.maxTransientErrors,
          });
        }
      },
    });

    publish({
      state: result.event === 'scan_errors' ? 'scan_errors' : 'pending_found',
      startedAt,
      result,
    });
    console.log(JSON.stringify(result));
    return 0;
  } catch (error) {
    const code = error?.code || error?.name || 'WATCHER_FAILED';
    const message = error?.message || String(error);
    publish({ state: 'error', startedAt, code, message });
    console.log(JSON.stringify({ event: 'error', code, message }));
    return code === 'LOCKED' ? 2 : 1;
  } finally {
    if (lockHeld) lock.release();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invokedPath === import.meta.url) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const code = error?.code || error?.name || 'WATCHER_FAILED';
      console.log(JSON.stringify({ event: 'error', code, message: error?.message || String(error) }));
      process.exitCode = 1;
    },
  );
}
