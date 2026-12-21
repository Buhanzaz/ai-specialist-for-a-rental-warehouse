import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { IntakeError } from '../errors.js';

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readOwner(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * One browser profile can only serve one process at a time. The lock lives
 * beside the profile and contains only a pid, a random owner id and a time.
 */
export class BrowserLock {
  constructor(lockPath, { ownerId = randomUUID(), now = () => new Date().toISOString() } = {}) {
    this.lockPath = lockPath;
    this.ownerId = ownerId;
    this.now = now;
    this.held = false;
  }

  acquire() {
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx');
        try {
          fs.writeSync(
            fd,
            JSON.stringify({ pid: process.pid, ownerId: this.ownerId, startedAt: this.now() }),
          );
        } finally {
          fs.closeSync(fd);
        }
        this.held = true;
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = readOwner(this.lockPath);
        if (owner && processAlive(owner.pid)) {
          throw new IntakeError('LOCKED', 'Профиль браузера уже занят другим процессом', {
            pid: owner.pid,
          });
        }
        try {
          fs.unlinkSync(this.lockPath);
        } catch (unlinkError) {
          if (unlinkError.code !== 'ENOENT') {
            throw new IntakeError('LOCKED', 'Не удалось освободить устаревшую блокировку');
          }
        }
      }
    }
    throw new IntakeError('LOCKED', 'Не удалось захватить блокировку браузера');
  }

  release() {
    if (!this.held) return;
    const current = readOwner(this.lockPath);
    if (current?.ownerId === this.ownerId) {
      try {
        fs.unlinkSync(this.lockPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    this.held = false;
  }
}
