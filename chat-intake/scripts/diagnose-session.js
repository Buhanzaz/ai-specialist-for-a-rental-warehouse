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
  const page = session.page;
  const events = [];
  const failed = new Map();
  const badResponses = [];
  const remember = (line) => {
    events.push(line);
    if (events.length > 24) events.shift();
  };
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) remember(`nav ${frame.url().replace(/\?.*$/, '?…')}`);
  });
  page.on('response', (response) => {
    if (response.request().resourceType() === 'document') {
      remember(`doc ${response.status()} ${response.url().replace(/\?.*$/, '?…')}`);
    }
    if (response.status() >= 400) {
      badResponses.push(`${response.status()} ${response.request().resourceType()} ${response.url().replace(/\?.*$/, '?…')}`);
    }
  });
  page.on('requestfailed', (request) => {
    const type = request.resourceType();
    failed.set(type, (failed.get(type) || 0) + 1);
    if (type !== 'image') {
      remember(`fail ${type} ${String(request.failure()?.errorText).slice(0, 80)} ${request.url().replace(/\?.*$/, '?…').slice(0, 230)}`);
    }
  });
  page.on('pageerror', (error) => remember(`pageerror ${String(error.message).slice(0, 100)}`));
  const started = Date.now();
  await openCrm(session, config);
  let tick = 0;
  let reloaded = false;
  while (Date.now() - started < 70_000) {
    await delay(5_000);
    tick += 1;
    const probe = await page.evaluate(() => ({
      url: location.href.replace(/\?.*$/, '?…'),
      readyState: document.readyState,
      body: document.body?.innerText?.trim().length ?? -1,
      recent: document.querySelectorAll('[data-testid="im-messenger"]').length,
      messenger: document.querySelectorAll('[data-testid="im-messenger"]').length,
      password: document.querySelectorAll('input[type="password"]').length,
      scripts: document.scripts.length,
      excerpt: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240),
    })).catch((error) => ({ evaluateError: String(error.message).slice(0, 100) }));
    const login = await inspectLogin(page);
    console.log(JSON.stringify({ seconds: Math.round((Date.now() - started) / 1000), tick, probe, login }));
    if (probe.recent > 0 || login.passwordInput) break;
    if (!reloaded && Date.now() - started > 20_000) {
      reloaded = true;
      console.log(JSON.stringify({ reload: true, afterSeconds: Math.round((Date.now() - started) / 1000) }));
      await page.reload({ waitUntil: 'commit', timeout: 30_000 }).catch((error) => remember(`reloadFailed ${String(error.message).slice(0, 100)}`));
    }
  }
  console.log(JSON.stringify({ failed: Object.fromEntries(failed), badResponses: badResponses.slice(-20), events }));
} finally {
  await closeSession(session);
  lock.release();
}
