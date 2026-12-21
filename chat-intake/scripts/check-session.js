import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../src/browser/config.js';
import { BrowserLock } from '../src/browser/lock.js';
import { closeSession, inspectLogin, launchSession, openCrm } from '../src/browser/session.js';

const config = loadConfig();
const lock = new BrowserLock(config.lockPath);
lock.acquire();
let session;
try {
  session = await launchSession(config, { headless: true });
  await openCrm(session, config);
  const waitMs = Number(process.env.CHECK_WAIT_MS || 10000);
  const startedAt = Date.now();
  while (Date.now() - startedAt < waitMs) {
    await delay(2000);
    const ready = await session.page.locator('[data-testid="im-messenger"]').count().catch(() => 0);
    if (ready > 0) break;
  }
  const snapshot = await inspectLogin(session.page);
  const counts = await session.page.evaluate(() => ({
    messenger: document.querySelectorAll('[data-testid="im-messenger"]').length,
      recent: document.querySelectorAll('[data-testid="im-messenger"]').length,
    recentItems: document.querySelectorAll('[data-testid^="im-recent-item-"]').length,
    password: document.querySelectorAll('input[type="password"]').length,
    bodyLength: (document.body?.innerText || '').length,
    titleMarkers: {
      chats: /Чаты/.test(document.body?.innerText || ''),
      login: /Вход|Войти|Забыли свой пароль/.test(document.body?.innerText || ''),
    },
    readyState: document.readyState,
    landmarks: [...document.body.children].slice(0, 20).map((element) => `${element.tagName.toLowerCase()}#${element.id}.${String(element.className || '').split(/\s+/).slice(0, 3).join('.')}:${(element.innerText || '').length}`),
  })).catch((error) => ({ evaluateError: String(error.message).slice(0, 120) }));
  console.log(JSON.stringify({ snapshot, counts, pages: session.context.pages().length }));
} finally {
  await closeSession(session);
  lock.release();
}
