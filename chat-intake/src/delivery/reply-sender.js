import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { BitrixDomAdapter } from '../adapters/bitrix-dom.js';
import {
  closeSession,
  inspectLogin,
  isAuthenticatedSnapshot,
  launchSession,
  openCrm,
} from '../browser/session.js';

const PROFILE_SKIP = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'GrShaderCache',
  'ShaderCache',
  'GraphicsLayers',
  'CacheStorage',
  'Crashpad',
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile',
]);

function cloneProfile(source, target) {
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
    throw Object.assign(new Error('authorized Chrome profile not found'), { code: 'PROFILE_NOT_FOUND' });
  }
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, {
    recursive: true,
    force: true,
    errorOnExist: false,
    filter: (entry) => !PROFILE_SKIP.has(path.basename(entry)),
  });
  return target;
}

async function waitForAuth(page, timeoutMs = 35_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await inspectLogin(page);
    if (isAuthenticatedSnapshot(last)) return true;
    if (last.closed) return false;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

/**
 * Реальный исходящий транспорт через тот же авторизованный Bitrix24 и
 * BitrixDomAdapter, которым уже проверена отправка. Профиль-источник только
 * читается при копировании; изменения происходят в одноразовой копии.
 * Повторный вызов после неизвестного исхода работает в reconcile-режиме и
 * никогда не нажимает отправку второй раз.
 */
export async function sendBitrixTaskReply(input) {
  const {
    deliveryId,
    dialogId,
    triggerIds = [],
    text,
    profileDir: sourceProfile,
    stateRoot,
    chromePath,
    crmUrl,
    allowSend = true,
    confirmationTimeoutMs = 45_000,
  } = input;
  const workRoot = path.join(stateRoot, 'work');
  const profileCopy = path.join(workRoot, `${deliveryId}-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(workRoot, { recursive: true });
  let session = null;
  let stage = 'clone';
  try {
    cloneProfile(sourceProfile, profileCopy);
    stage = 'launch';
    session = await launchSession(
      {
        runtimeRoot: workRoot,
        profileDir: profileCopy,
        lockPath: path.join(workRoot, `${deliveryId}.lock`),
        statusPath: path.join(workRoot, `${deliveryId}.status.json`),
        browserLogDir: path.join(workRoot, 'logs'),
        dbPath: path.join(workRoot, 'unused.sqlite3'),
        crmUrl,
        chromePath,
        loginSettleMs: 0,
        scanTimeoutMs: 60_000,
        headless: true,
        blockHeavyAssets: false,
      },
      { headless: true },
    );
    stage = 'auth';
    await openCrm(session, { crmUrl, scanTimeoutMs: 60_000 });
    if (!(await waitForAuth(session.page))) {
      return {
        ok: false,
        classification: 'retryable',
        errorCode: 'BITRIX_AUTH_UNAVAILABLE',
        errorMessage: 'Авторизованная сессия Bitrix24 не подтверждена в одноразовой копии профиля',
      };
    }
    stage = 'dialog';
    const adapter = new BitrixDomAdapter(session.page, {
      confirmationTimeoutMs,
      confirmationRefreshAfterMs: 8_000,
      sendTimeoutMs: 15_000,
      dialogTimeoutMs: 15_000,
      readyTimeoutMs: 90_000,
    });
    await adapter.openDialog(dialogId);
    stage = 'reply';
    const sent = await adapter.sendTaskReply({
      dialogId,
      triggerIds,
      text,
      confirmationTimeoutMs,
      allowSend,
    });
    return {
      ok: true,
      alreadySent: Boolean(sent.alreadySent),
      sentMessageId: String(sent.sentMessageId ?? ''),
      dialogId: String(dialogId),
    };
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'REPLY_TRANSPORT_FAILED';
    const phase = error?.details?.phase ?? '';
    const uncertain =
      !allowSend ||
      phase === 'after_click' ||
      phase === 'after_click_attempt' ||
      phase === 'verification_timeout' ||
      code === 'REPLY_UNKNOWN';
    return {
      ok: false,
      classification: uncertain ? 'unknown' : 'retryable',
      errorCode: String(code).slice(0, 120),
      errorMessage: String(error?.message ?? error).slice(0, 500),
      phase,
      stage,
    };
  } finally {
    if (session) {
      try {
        await closeSession(session);
      } catch {
        // Закрытие временной копии браузера не отменяет уже подтверждённый итог.
      }
    }
    try {
      fs.rmSync(profileCopy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Одноразовый профиль можно убрать позже; это не меняет итог доставки.
    }
  }
}
