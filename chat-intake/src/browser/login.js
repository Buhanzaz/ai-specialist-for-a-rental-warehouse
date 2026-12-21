import path from 'node:path';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { IntakeError } from '../errors.js';
import { ensureRuntimeDirectories } from './config.js';
import { BrowserLock } from './lock.js';
import {
  closeSession,
  inspectLogin,
  isAuthenticatedSnapshot,
  isLoginSnapshot,
  launchSession,
  openCrm,
} from './session.js';

function writeStatus(statusPath, status) {
  fs.mkdirSync(path.dirname(statusPath), { recursive: true });
  const temporary = `${statusPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(status, null, 2));
  fs.renameSync(temporary, statusPath);
}

/**
 * Opens a visible browser so the owner can sign in manually. The command waits
 * for the login form to disappear, lets the session settle, then exits.
 */
export async function runLogin(config, { timeoutMs = 15 * 60_000, logger = () => {} } = {}) {
  ensureRuntimeDirectories(config);
  const lock = new BrowserLock(config.lockPath);
  lock.acquire();
  let session;
  const startedAt = Date.now();
  const status = {
    state: 'starting',
    updatedAt: new Date().toISOString(),
  };
  writeStatus(config.statusPath, status);
  try {
    session = await launchSession(config, { headless: false });
    await openCrm(session, config);
    let loginSeen = false;
    let stableSince = null;
    let lastState = '';

    while (Date.now() - startedAt < timeoutMs) {
      const pages = session.context.pages().filter((page) => !page.isClosed());
      if (!pages.length) {
        throw new IntakeError('AUTH_REQUIRED', 'Окно входа закрыто до завершения авторизации');
      }
      const snapshots = await Promise.all(pages.map((page) => inspectLogin(page)));
      const live = snapshots.filter((snapshot) => !snapshot.closed);
      const onLogin = live.some(isLoginSnapshot);
      const messengerReady = live.some(isAuthenticatedSnapshot);
      if (onLogin) loginSeen = true;

      let state;
      if (!live.length) {
        state = 'starting';
      } else if (onLogin) {
        state = 'login_required';
        stableSince = null;
      } else if (loginSeen || messengerReady) {
        state = 'authenticated_pending';
        if (stableSince === null && messengerReady) {
          stableSince = Date.now();
        }
        if (stableSince !== null && Date.now() - stableSince >= config.loginSettleMs) {
          const finalSnapshots = await Promise.all(
            session.context.pages().filter((page) => !page.isClosed()).map((page) => inspectLogin(page)),
          );
          if (finalSnapshots.some(isAuthenticatedSnapshot)) {
            writeStatus(config.statusPath, {
              state: 'authenticated',
              updatedAt: new Date().toISOString(),
            });
            logger('LOGIN_OK');
            return { ok: true, state: 'authenticated' };
          }
        }
      } else {
        state = 'starting';
      }

      if (state !== lastState) {
        status.state = state;
        status.updatedAt = new Date().toISOString();
        writeStatus(config.statusPath, status);
        logger(state === 'login_required' ? 'LOGIN_REQUIRED' : state.toUpperCase());
        lastState = state;
      }
      await delay(1000);
    }
    throw new IntakeError('LOGIN_TIMEOUT', 'Вход в CRM не завершён за отведённое время');
  } finally {
    await closeSession(session);
    lock.release();
  }
}
