// Read-only diagnostic for discovering the messenger DOM structure.
// Prints structural markers only: no message texts, names, avatars or URLs with query strings.
import { loadConfig } from '../src/browser/config.js';
import { BrowserLock } from '../src/browser/lock.js';
import { inspectLogin, launchSession, openCrm, closeSession } from '../src/browser/session.js';
import { setTimeout as delay } from 'node:timers/promises';

const config = loadConfig();
const lock = new BrowserLock(config.lockPath);
lock.acquire();
let session;
try {
  session = await launchSession(config, { headless: true });
  await openCrm(session, config);
  await delay(Number(process.env.PROBE_WAIT_MS || 8000));
  const { page, context } = session;
  console.log(JSON.stringify({ phase: 'login', pages: context.pages().length, ...(await inspectLogin(page)) }));
  const result = await page.evaluate(() => {
    const clean = (value, max = 160) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    const pathOf = (element) => {
      const parts = [];
      let current = element;
      for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
        let part = current.tagName.toLowerCase();
        if (current.id) part += `#${clean(current.id, 60)}`;
        const classes = typeof current.className === 'string' ? current.className.split(/\s+/).filter(Boolean).slice(0, 3) : [];
        if (classes.length) part += `.${classes.map((item) => clean(item, 60)).join('.')}`;
        parts.unshift(part);
      }
      return parts.join(' > ');
    };
    const describe = (element, withPath) => {
      const attrs = {};
      for (const attr of element.attributes || []) {
        if (!/^(data-|role$|aria-|contenteditable|placeholder|type|href|src|title|name)/.test(attr.name)) continue;
        if (attr.name === 'href' || attr.name === 'src') continue;
        attrs[attr.name] = clean(attr.value, 100);
      }
      return {
        ...(withPath ? { path: pathOf(element) } : { tag: element.tagName.toLowerCase(), id: element.id || undefined }),
        cls: clean(typeof element.className === 'string' ? element.className : '', 180) || undefined,
        attrs,
        textLen: (element.innerText || '').length,
        children: element.childElementCount,
      };
    };

    const all = [...document.querySelectorAll('*')];
    const classCounts = new Map();
    for (const element of all) {
      if (typeof element.className !== 'string') continue;
      for (const name of element.className.split(/\s+/).filter(Boolean)) {
        classCounts.set(name, (classCounts.get(name) || 0) + 1);
      }
    }
    const interestingClasses = [...classCounts.entries()]
      .filter(([name]) => /chat|dialog|message|messenger|conversation|bile|im-|sidebar|search|scope|scroll|textarea|editable|send|attach/i.test(name))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 120);

    const roleNodes = [...document.querySelectorAll('[role], [contenteditable="true"], textarea, input')]
      .slice(0, 160)
      .map((element) => describe(element, false));

    const dataIdNodes = [...document.querySelectorAll('[data-id], [data-dialog-id], [data-chat-id], [data-message-id], [data-testid]')]
      .slice(0, 100)
      .map((element) => describe(element, true));

    const landmarks = all
      .filter((element) => {
        const signature = `${element.id} ${typeof element.className === 'string' ? element.className : ''}`;
        return /main|messenger|chat|dialog|sidebar|search|history|message|textarea|editable|send|scroll|list/i.test(signature);
      })
      .slice(0, 140)
      .map((element) => describe(element, true));

    return {
      titleMarkers: {
        hasChatsWord: /Чаты/i.test(document.body?.innerText || ''),
        hasMessengerWord: /Мессенджер/i.test(document.body?.innerText || ''),
        hasSearchWord: /Поиск/i.test(document.body?.innerText || ''),
      },
      counts: { elements: all.length, roles: document.querySelectorAll('[role]').length, contenteditable: document.querySelectorAll('[contenteditable="true"]').length },
      interestingClasses,
      roleNodes,
      dataIdNodes,
      landmarks,
    };
  });
  console.log(JSON.stringify(result, null, 1));
} finally {
  await closeSession(session);
  lock.release();
}
