import fs from 'node:fs';
import { chromium } from 'playwright-core';

import { IntakeError } from '../errors.js';
import { ensureRuntimeDirectories } from './config.js';

const HEAVY_ASSET_URL = /\.(?:png|jpe?g|gif|webp|bmp|ico|mp4|webm|mov|mp3|wav)(?:[?#].*)?$/i;

/**
 * Opens the dedicated, persistent Chrome profile. No storage state, cookies or
 * traces are exported: authentication stays inside the local profile directory.
 */
export async function launchSession(config, { headless = config.headless } = {}) {
  ensureRuntimeDirectories(config);
  if (!config.chromePath || !fs.existsSync(config.chromePath)) {
    throw new IntakeError('BROWSER_NOT_FOUND', 'Не найден установленный Chrome для Playwright');
  }

  const context = await chromium.launchPersistentContext(config.profileDir, {
    executablePath: config.chromePath,
    headless,
    locale: 'ru-RU',
    viewport: { width: 1440, height: 900 },
    acceptDownloads: false,
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-mode',
      '--disable-session-crashed-bubble',
    ],
  });

  // Screenshots/video are never requested, and heavy media is not downloaded.
  // Только тяжёлые медиафайлы; JS/XHR/HTML не проходят через перехватчик.
  if (config.blockHeavyAssets === true) {
    await context.route(HEAVY_ASSET_URL, (route) => route.abort());
  }

  let page = context.pages().find((candidate) => !candidate.isClosed());
  if (!page) page = await context.newPage();
  context.setDefaultTimeout(20_000);
  return { context, page };
}

export async function openCrm(session, config) {
  try {
    await session.page.goto(config.crmUrl, {
      waitUntil: 'commit',
      timeout: Math.min(config.scanTimeoutMs, 60_000),
    });
  } catch (error) {
    throw new IntakeError('NAVIGATION_FAILED', 'Не удалось открыть CRM в браузере', {
      reason: String(error?.message || error).slice(0, 200),
    });
  }
}

export async function inspectLogin(page) {
  try {
    const snapshot = await page.evaluate(() => {
      const text = document.body?.innerText || '';
      const passwordInput = Boolean(document.querySelector('input[type="password"]'));
      const loginWords = /Войти в Битрикс24|Забыли свой пароль\?/i.test(text);
      return {
        passwordInput,
        loginWords,
        messengerReady: Boolean(
          document.querySelector('[data-testid="im-messenger"]'),
        ),
        path: location.pathname,
        origin: location.origin,
        bodyLength: text.trim().length,
      };
    });
    return { ...snapshot, closed: false };
  } catch {
    return {
      closed: true,
      passwordInput: false,
      loginWords: false,
      messengerReady: false,
      bodyLength: 0,
    };
  }
}

export function isLoginSnapshot(snapshot) {
  if (snapshot.closed) return false;
  return snapshot.passwordInput || snapshot.loginWords || /(?:^|\/)login(?:\/|$)/i.test(snapshot.path || '');
}

export function isAuthenticatedSnapshot(snapshot) {
  return Boolean(
    snapshot &&
      !snapshot.closed &&
      !isLoginSnapshot(snapshot) &&
      snapshot.messengerReady === true,
  );
}

export async function closeSession(session) {
  if (!session?.context) return;
  try {
    await session.context.close();
  } catch {
    // Closing an already-closed browser is harmless.
  }
}
