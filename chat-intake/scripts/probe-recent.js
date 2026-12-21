// Read-only DOM structure probe for the recent list and open dialog. It never
// prints message texts, dialog names, avatars or last-message previews.
import fs from 'node:fs';
import path from 'node:path';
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
  const { page } = session;
  await page.locator('[data-testid="im-messenger"]').waitFor({ state: 'visible', timeout: 120_000 });
  await delay(2500);

  const firstPrivate = await page.locator('[data-testid^="im-recent-item-"]').evaluateAll((items) =>
    items
      .filter(
        (item) =>
          /^\d+$/.test(item.getAttribute('data-id') || '') &&
          item.getAttribute('data-id') !== '67302' &&
          !item.querySelector('.bx-im-chat-title__icon.--bot, .bx-im-chat-title__text.--bot'),
      )
      .map((item) => item.getAttribute('data-id') || '')
      .at(0) || '',
  );
  if (firstPrivate) {
    await page.locator(`[data-testid="im-recent-item-${firstPrivate}"]`).click();
    await page.locator('[data-testid="im-content-chat-container"]').waitFor({ state: 'visible', timeout: 30_000 });
    await page.locator('[data-testid="im-message-base-root"]').first().waitFor({ state: 'visible', timeout: 30_000 });
    await delay(3000);
  }

  const result = await page.evaluate(() => {
    const clean = (value, max = 160) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    const ownClasses = (element) => [...element.classList];
    const safeAttrs = (element) =>
      Object.fromEntries(
        [...element.attributes]
          .filter((attr) => !/^(style|src|href|alt|title|aria-label|id)$/.test(attr.name))
          .map((attr) => [attr.name, clean(attr.value)]),
      );
    const branch = (element, depth = 0) => {
      if (depth > 4) return null;
      const container = document.querySelector('[data-testid="im-messenger"]');
      const attrs = safeAttrs(element);
      const dataId = attrs['data-id'];
      const testId = attrs['data-testid'];
      return {
        tag: element.tagName.toLowerCase(),
        cls: ownClasses(element).join(' '),
        ...(dataId ? { 'data-id': dataId } : {}),
        ...(testId ? { 'data-testid': /recent-item-\d+/.test(testId) ? 'im-recent-item-<id>' : testId } : {}),
        ...(attrs['data-viewed'] ? { 'data-viewed': attrs['data-viewed'] } : {}),
        textLen: (element.innerText || '').length,
        inRecent: container?.contains(element) ?? false,
        children: depth < 3 ? [...element.children].slice(0, 12).map((child) => branch(child, depth + 1)) : [],
      };
    };

    const recentRoot = document.querySelector('[data-testid="im-messenger"]');
    const recentItems = [...recentRoot.querySelectorAll('[data-testid^="im-recent-item-"]')];
    const numeric = recentItems.filter((element) => /^\d+$/.test(element.getAttribute('data-id') || ''));
    const privateSummaries = numeric.map((element) => ({
      id: element.getAttribute('data-id'),
      cls: ownClasses(element).filter((name) => name.startsWith('--')).join(' '),
      unread: Boolean((element.querySelector('.bx-im-list-recent-item__counter_number')?.innerText || '').trim()),
      muted: Boolean(element.querySelector('.bx-im-chat-title__muted-icon')),
      selfAuthor: Boolean(element.querySelector('.bx-im-list-recent-item__self_author-icon')),
      pinned: Boolean(element.querySelector('.bx-im-list-recent-item__pinned-icon')),
      testIds: [...new Set([...element.querySelectorAll('[data-testid]')].map((node) => node.getAttribute('data-testid')))],
    }));
    const sample = numeric.find((element) => element.getAttribute('data-id') !== '67302') || numeric[0] || recentItems[0];
    const sampleBranch = sample ? branch(sample) : null;
    const recentClasses = new Map();
    for (const element of recentRoot.querySelectorAll('*')) {
      for (const name of element.classList) recentClasses.set(name, (recentClasses.get(name) || 0) + 1);
    }
    const recentTestIds = {};
    for (const element of recentRoot.querySelectorAll('[data-testid]')) {
      const value = element.getAttribute('data-testid').replace(/im-recent-item-\d+/, 'im-recent-item-<id>');
      recentTestIds[value] = (recentTestIds[value] || 0) + 1;
    }

    const openRoot = document.querySelector('[data-testid="im-content-chat-container"]');
    const header = openRoot?.querySelector('[data-testid="im-chat-header"]');
    const profileHref = header?.querySelector('[data-testid="im-chat-header-profile-link"]')?.getAttribute('href') || '';
    const list = openRoot?.querySelector('.bx-im-message-list__container');
    const groups = list ? [...list.children].map((child) => ({
      tag: child.tagName.toLowerCase(),
      cls: ownClasses(child).join(' '),
      testId: child.getAttribute('data-testid'),
      dataId: child.getAttribute('data-id'),
      childCount: child.children.length,
      wrapCount: child.querySelectorAll('[data-testid="im-message-base-root"]').length,
    })) : [];
    const wraps = list ? [...list.querySelectorAll('[data-testid="im-message-base-root"]')] : [];
    const messages = wraps.map((wrap) => {
      const textElement = wrap.querySelector('.bx-im-message-text-content__container');
      const dateElement = wrap.querySelector('.bx-im-message-status__date');
      const quotes = [...wrap.querySelectorAll('.bx-im-message-quote')];
      return {
        id: wrap.getAttribute('data-id'),
        cls: ownClasses(wrap).filter((name) => /--(self|opponent|system)/.test(name)).join(' '),
        textLen: (textElement?.innerText || '').trim().length,
        wrapTextLen: (wrap.innerText || '').trim().length,
        timeLen: (dateElement?.innerText || '').trim().length,
        quoteCount: quotes.length,
        hasMedia: Boolean(wrap.querySelector('.bx-im-message-media-content__container, [class*="bx-im-message-image__container"]')),
        hasFile: Boolean(wrap.querySelector('.bx-im-message-file-item__container, [class*="bx-im-message-file__"]')),
        testIds: [...new Set([...wrap.querySelectorAll('[data-testid]')].map((element) => element.getAttribute('data-testid')))].filter((id) => !/gallery-item-\d+/.test(id)),
      };
    });
    const dateGroups = list ? [...list.querySelectorAll('.bx-im-message-list-date-group__container')].map((element) => ({
      textLen: (element.innerText || '').trim().length,
      cls: ownClasses(element).join(' '),
    })) : [];
    const composer = openRoot?.querySelector('[data-testid="im-textarea-input"]');
    const send = openRoot?.querySelector('[data-testid="im-textarea-send-btn"]');
    return {
      recent: {
        total: recentItems.length,
        numericCount: numeric.length,
        privateSummaries,
        classSummary: [...recentClasses.entries()].filter(([name]) => /recent|selected|active|unread|counter|date|title|preview|last/.test(name)).slice(0, 60),
        testIds: recentTestIds,
        sampleBranch,
      },
      open: {
        rootAttrs: openRoot ? safeAttrs(openRoot) : null,
        rootClasses: openRoot ? ownClasses(openRoot) : null,
        headerAttrs: header ? safeAttrs(header) : null,
        profileHrefShape: profileHref.replace(/\d+/g, '<n>').slice(0, 160),
        headerChildTestIds: header ? [...header.querySelectorAll('[data-testid]')].map((element) => element.getAttribute('data-testid')).slice(0, 40) : [],
        listClass: list ? ownClasses(list).join(' ') : null,
        groups: groups.slice(0, 18),
        dateGroups: dateGroups.slice(0, 8),
        messages: messages.slice(0, 30),
        composer: composer ? {
          tag: composer.tagName.toLowerCase(),
          cls: ownClasses(composer).join(' '),
          attrs: safeAttrs(composer),
          valueLength: String(composer.value ?? '').length,
        } : null,
        sendButton: send ? {
          cls: ownClasses(send).join(' '),
          disabled: send.disabled,
          attrs: safeAttrs(send),
        } : null,
      },
    };
  });

  const outPath = path.join(config.runtimeRoot, 'probe-recent.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(result, null, 1));
  console.log(JSON.stringify({ phase: 'done', login: await inspectLogin(page), outPath, recent: result.recent.total }));
} finally {
  await closeSession(session);
  lock.release();
}
