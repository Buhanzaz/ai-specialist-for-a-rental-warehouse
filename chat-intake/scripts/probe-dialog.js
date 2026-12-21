// Read-only DOM structure probe for one dialog. Never prints message texts or names.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { loadConfig } from '../src/browser/config.js';
import { BrowserLock } from '../src/browser/lock.js';
import { inspectLogin, launchSession, openCrm, closeSession } from '../src/browser/session.js';

const config = loadConfig();
// По умолчанию — личный диалог тестового портала; другой можно задать явно.
const dialogId = process.env.PROBE_DIALOG_ID || '14';
const lock = new BrowserLock(config.lockPath);
lock.acquire();
let session;
try {
  session = await launchSession(config, { headless: true });
  await openCrm(session, config);
  const { page } = session;
  const waitStarted = Date.now();
  let ready = 0;
  while (Date.now() - waitStarted < 120_000) {
    ready = await page.locator('[data-testid="im-messenger"]').count().catch(() => 0);
    if (ready > 0) break;
    await delay(2000);
  }
  if (!ready) {
    const diagnostics = await page.evaluate(() => ({
      title: document.title,
      textLength: (document.body?.innerText || '').length,
      hasPassword: Boolean(document.querySelector('input[type="password"]')),
      testIds: [...new Set([...document.querySelectorAll('[data-testid]')].map((element) => element.getAttribute('data-testid')).filter((id) => /im-|messenger/.test(id)))].slice(0, 20),
      bodyChildren: [...(document.body?.children || [])].slice(0, 8).map((element) => `${element.tagName.toLowerCase()}#${element.id}.${String(element.className || '').split(/\s+/).slice(0, 2).join('.')}:${(element.innerText || '').length}`),
    })).catch((error) => ({ error: String(error.message).slice(0, 200) }));
    console.log(JSON.stringify({ phase: 'not-ready', login: await inspectLogin(page), diagnostics }));
    throw new Error('Messenger list did not become ready');
  }
  console.log(JSON.stringify({ phase: 'list-ready', elapsedMs: Date.now() - waitStarted }));
  await delay(2500);
  const before = await inspectLogin(page);
  const recentSelector = `[data-testid="im-recent-item-${dialogId}"]`;
  const exists = (await page.locator(recentSelector).count()) > 0;
  if (!exists) throw new Error(`Recent item ${dialogId} not found`);
  await page.locator(recentSelector).click();
  await delay(5000);

  const result = await page.evaluate(() => {
    const clean = (value, max = 180) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    const pathOf = (element, levels = 5) => {
      const parts = [];
      let current = element;
      for (let depth = 0; current && depth < levels; depth += 1, current = current.parentElement) {
        let part = current.tagName.toLowerCase();
        if (current.id) part += `#${clean(current.id, 50)}`;
        const classes = typeof current.className === 'string' ? current.className.split(/\s+/).filter(Boolean).slice(0, 4) : [];
        if (classes.length) part += `.${classes.map((item) => clean(item, 70)).join('.')}`;
        parts.unshift(part);
      }
      return parts.join(' > ');
    };
    const describe = (element, { withPath = true, withAttrs = true } = {}) => ({
      tag: element.tagName.toLowerCase(),
      ...(withPath ? { path: pathOf(element) } : {}),
      cls: clean(typeof element.className === 'string' ? element.className : '', 240) || undefined,
      attrs: withAttrs
        ? Object.fromEntries(
            [...element.attributes]
              .filter((attr) => !/^(style|src|href|alt|title)$/.test(attr.name))
              .map((attr) => [attr.name, clean(attr.value, 160)]),
          )
        : undefined,
      textLen: (element.innerText || '').length,
      children: element.childElementCount,
    });

    const root = document.querySelector('[data-testid="im-messenger"]') || document;
    const all = [...root.querySelectorAll('*')];
    const testIds = new Map();
    for (const element of all) {
      const id = element.getAttribute('data-testid');
      if (!id) continue;
      const item = testIds.get(id) || { count: 0, tag: element.tagName.toLowerCase(), cls: clean(element.className, 160) };
      item.count += 1;
      testIds.set(id, item);
    }
    const classCounts = new Map();
    for (const element of all) {
      if (typeof element.className !== 'string') continue;
      for (const name of element.className.split(/\s+/).filter(Boolean)) classCounts.set(name, (classCounts.get(name) || 0) + 1);
    }
    const messageClasses = [...classCounts.entries()]
      .filter(([name]) => /message|dialog|chat|textarea|editable|send|attach|author|date|separator|read|status|input|voice|file|quote|reply|context|history|scroll|empty|placeholder/i.test(name))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

    const editable = [...root.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"], input')]
      .filter((element) => !/search/i.test(element.getAttribute('placeholder') || element.getAttribute('data-testid') || ''))
      .map((element) => describe(element, { withPath: true, withAttrs: true }));

    const buttons = [...root.querySelectorAll('button, [role="button"]')]
      .filter((element) => {
        const signature = `${element.getAttribute('data-testid') || ''} ${element.getAttribute('aria-label') || ''} ${element.className || ''}`;
        return /send|attach|file|voice|micro|smile|emoji|record|composer|input|menu|more|send-btn|send_button/i.test(signature);
      })
      .slice(0, 80)
      .map((element) => describe(element, { withPath: false, withAttrs: true }));

    const messageSamples = [...root.querySelectorAll('[data-testid*="message"], [class*="message"]')]
      .filter((element) => {
        const cls = typeof element.className === 'string' ? element.className : '';
        return /message-(item|base|list|content|bubble|container|wrap|text|author|self|opponent|out|in|status)/i.test(cls);
      })
      .slice(0, 80)
      .map((element) => describe(element, { withPath: true, withAttrs: true }));

    const dialogRoots = [...root.querySelectorAll('[class*="content"], [class*="dialog"], [class*="chat"], [data-testid*="chat"], [data-testid*="dialog"]')]
      .filter((element) => {
        const cls = typeof element.className === 'string' ? element.className : '';
        return /bx-im-(content|chat|dialog|message-list|message-base|textarea|text-field|input|composer|editor)/i.test(cls);
      })
      .slice(0, 90)
      .map((element) => describe(element, { withPath: true, withAttrs: true }));

    return {
      messageClasses,
      testIds: Object.fromEntries([...testIds.entries()].sort((a, b) => b[1].count - a[1].count)),
      editable,
      buttons,
      dialogRoots,
      messageSamples,
    };
  });

  const outPath = path.join(config.runtimeRoot, 'probe-dialog.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(result, null, 1));
  console.log(JSON.stringify({ login: before, dialogId, outPath, counts: {
    messageClasses: result.messageClasses.length,
    testIds: Object.keys(result.testIds).length,
    editable: result.editable.length,
    buttons: result.buttons.length,
    dialogRoots: result.dialogRoots.length,
    messageSamples: result.messageSamples.length,
  } }));
} finally {
  await closeSession(session);
  lock.release();
}
