import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

import { findBrowserExecutable } from '../src/browser/config.js';
import { createBitrixDomAdapter, normalizeMessageText } from '../src/adapters/bitrix-dom.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'bitrix-dialog.html');
const FIXTURE_URL = pathToFileURL(FIXTURE_PATH).href;
const chromePath = findBrowserExecutable();

let browser;
before(async () => {
  if (chromePath) browser = await chromium.launch({ executablePath: chromePath, headless: true });
});
after(async () => {
  await browser?.close();
});

async function fixturePage() {
  const page = await browser.newPage();
  await page.goto(FIXTURE_URL);
  return page;
}

test('listRecent читает новый мессенджер: человек, бот, служебный диалог и группа', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  const adapter = createBitrixDomAdapter(page, { settleMs: 0 });
  const recent = await adapter.listRecent();
  assert.equal(recent.length, 4);
  assert.deepEqual(recent.find((item) => item.id === '101'), {
    id: '101',
    isPrivate: true,
    name: 'Менеджер Аренды',
    unread: true,
    muted: true,
    pinned: true,
    selected: false,
    lastActivity: '10:42',
  });
  assert.equal(recent.find((item) => item.id === '67302').isPrivate, true);
  assert.equal(recent.find((item) => item.id === '67302').unread, false);
  assert.equal(recent.find((item) => item.id === '12').isPrivate, false);
  assert.equal(recent.find((item) => item.id === '12').name, 'Битрикс24 Гид');
  assert.deepEqual(
    recent.find((item) => item.id === 'chat5'),
    {
      id: 'chat5',
      isPrivate: false,
      name: 'Рабочая группа',
      unread: false,
      muted: false,
      pinned: false,
      selected: false,
      lastActivity: '',
    },
  );
  await page.close();
});

test('openDialog + readOpenDialog извлекают даты, направления, текст, цитату и вложение', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  const adapter = createBitrixDomAdapter(page, { settleMs: 0 });
  await adapter.openDialog('101');
  const view = await adapter.readOpenDialog();
  assert.equal(view.title, 'Менеджер Аренды');
  assert.equal(view.profileUserId, '101');
  assert.equal(view.messages.length, 5);
  assert.deepEqual(view.messages[0], {
    id: '800',
    direction: 'system',
    dateLabel: 'Вчера',
    timeLabel: '',
    text: 'Системное сообщение',
    kind: 'text',
    attachment: false,
  });
  assert.deepEqual(view.messages[1], {
    id: '801',
    direction: 'incoming',
    dateLabel: 'Вчера',
    timeLabel: '09:15',
    text: 'Нужна бытовка БК-2\nколичество 2 шт.',
    kind: 'text',
    attachment: false,
    quote: { author: 'Вы', text: 'Какая отделка?' },
  });
  assert.equal(view.messages[2].direction, 'outgoing');
  assert.equal(view.messages[2].text, 'Уточняю детали');
  assert.deepEqual(view.messages[3], {
    id: '803',
    direction: 'incoming',
    dateLabel: 'Вчера',
    timeLabel: '09:21',
    text: '',
    kind: 'attachment',
    attachment: true,
  });
  assert.deepEqual(view.messages[4], {
    id: '804',
    direction: 'incoming',
    dateLabel: 'Вчера',
    timeLabel: '09:22',
    text: '',
    kind: 'deleted',
    attachment: false,
  });
  await page.close();
});

test('openDialog распознаёт «Заметки» по выбранному числовому чату, когда в шапке нет ссылки на профиль', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  await page.evaluate(() => {
    document.querySelector('[data-testid="im-chat-header-profile-link"]').remove();
    const title = document.querySelector('.bx-im-chat-header__title');
    title.className = 'bx-im-chat-title__text';
    title.textContent = 'Заметки';
    const list = document.querySelector('.bx-im-message-list__container');
    list.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'bx-im-message-base__wrap bx-im-message-base__scope --self';
    wrap.dataset.id = '6950381';
    wrap.dataset.testid = 'im-message-base-root';
    wrap.innerHTML =
      '<div class="bx-im-message-base__body"><div class="bx-im-message-base__content-main">' +
      '<div class="bx-im-message-text-content__container">Собственная заметка</div></div></div>';
    list.appendChild(wrap);
    const recentItem = document.querySelector('[data-testid="im-recent-item-67302"]');
    recentItem.remove();
    setTimeout(
      () => document.querySelector('[data-testid="im-messenger"]').appendChild(recentItem),
      250,
    );
  });
  const adapter = createBitrixDomAdapter(page, { settleMs: 0, dialogTimeoutMs: 1500 });
  const opened = await adapter.openDialog('67302');
  assert.equal(opened.profileUserId, '67302');
  assert.equal(opened.title, 'Заметки');
  assert.equal(opened.messages.length, 1);
  assert.equal(opened.messages[0].direction, 'outgoing');
  assert.equal(opened.messages[0].text, 'Собственная заметка');
  await page.close();
});

test('openDialog не принимает чужой открытый диалог', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  await page.evaluate(() => {
    const item = document.querySelector('[data-testid="im-recent-item-101"]').cloneNode(true);
    item.dataset.id = '202';
    item.dataset.testid = 'im-recent-item-202';
    document.querySelector('[data-testid="im-messenger"]').prepend(item);
  });
  const adapter = createBitrixDomAdapter(page, { settleMs: 0, dialogTimeoutMs: 150 });
  await assert.rejects(
    () => adapter.openDialog('202'),
    (error) => error.code === 'DIALOG_MISMATCH',
  );
  await page.close();
});

test('sendClarification вводит текст, отправляет и подтверждает ID нового исходящего', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  const adapter = createBitrixDomAdapter(page, { settleMs: 0, sendTimeoutMs: 1500 });
  await adapter.openDialog('101');
  const text = 'Подскажите, пожалуйста:\n— отделка;\n— количество.';
  const result = await adapter.sendClarification({
    dialogId: '101',
    expectedLastIncomingId: '803',
    text,
  });
  assert.equal(result.sentMessageId, '900');
  assert.equal(await page.evaluate(() => window.__lastSentText), text);
  const view = await adapter.readOpenDialog();
  assert.equal(view.messages.at(-1).id, '900');
  assert.equal(view.messages.at(-1).direction, 'outgoing');
  assert.equal(view.messages.at(-1).text, text);
  assert.equal(await page.locator('[data-testid="im-textarea-input"]').inputValue(), '');
  await page.close();
});

test('sendClarification дожидается кнопки отправки, которая появляется только после ввода', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  await page.evaluate(() => {
    const textarea = document.querySelector('[data-testid="im-textarea-input"]');
    const area = document.querySelector('[data-testid="im-textarea-area"]');
    const button = document.querySelector('[data-testid="im-textarea-send-btn"]');
    button.remove();
    let attached = false;
    textarea.addEventListener('input', () => {
      if (!attached && textarea.value.trim()) {
        area.appendChild(button);
        attached = true;
      }
    });
  });
  const adapter = createBitrixDomAdapter(page, { settleMs: 0, sendTimeoutMs: 1500 });
  await adapter.openDialog('101');
  const text = 'Подскажите, пожалуйста:\n— тип бытовки.';
  const result = await adapter.sendClarification({
    dialogId: '101',
    expectedLastIncomingId: '803',
    text,
  });
  assert.equal(result.sentMessageId, '900');
  assert.equal(await page.locator('[data-testid="im-textarea-input"]').inputValue(), '');
  await page.close();
});

test('sendClarification не трогает непустой черновик владельца', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  await page.locator('[data-testid="im-textarea-input"]').fill('черновик владельца');
  const adapter = createBitrixDomAdapter(page, { settleMs: 0, sendTimeoutMs: 300 });
  await adapter.openDialog('101');
  await assert.rejects(
    () => adapter.sendClarification({ dialogId: '101', expectedLastIncomingId: '803', text: 'Текст уточнения' }),
    (error) => error.code === 'COMPOSER_NOT_EMPTY' && error.details.phase === 'before_click',
  );
  assert.equal(await page.locator('[data-testid="im-textarea-input"]').inputValue(), 'черновик владельца');
  assert.equal(await page.locator('[data-testid="im-message-base-root"]').count(), 5);
  await page.close();
});

test('sendClarification сообщает о неопределённом результате, если сообщение не подтверждено', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  await page.evaluate(() => { window.__NO_APPEND__ = true; });
  const adapter = createBitrixDomAdapter(page, {
    settleMs: 0,
    sendTimeoutMs: 250,
    confirmationTimeoutMs: 250,
    confirmationRefreshAfterMs: 10_000,
  });
  await adapter.openDialog('101');
  await assert.rejects(
    () => adapter.sendClarification({ dialogId: '101', expectedLastIncomingId: '803', text: 'Текст уточнения' }),
    (error) => error.code === 'CLARIFY_UNKNOWN',
  );
  await page.close();
});

test('sendClarification ждёт отложенного появления сообщения дольше sendTimeoutMs', { skip: !chromePath }, async () => {
  const page = await fixturePage();
  await page.evaluate(() => { window.__APPEND_DELAY_MS__ = 1700; });
  const adapter = createBitrixDomAdapter(page, {
    settleMs: 0,
    sendTimeoutMs: 900,
    confirmationTimeoutMs: 5000,
    confirmationRefreshAfterMs: 10_000,
  });
  await adapter.openDialog('101');
  const text = 'Подскажите, пожалуйста:\n— тип бытовки.';
  const result = await adapter.sendClarification({
    dialogId: '101',
    expectedLastIncomingId: '803',
    text,
  });
  assert.equal(result.sentMessageId, '900');
  const view = await adapter.readOpenDialog();
  assert.equal(view.messages.at(-1).text, text);
  await page.close();
});

test('sendClarification перечитывает историю после клика, если DOM не показал сообщение сам', { skip: !chromePath }, async () => {
  const html = fs.readFileSync(FIXTURE_PATH, 'utf8');
  const text = 'Подскажите, пожалуйста:\n— категория/качество.';
  let documentRequests = 0;
  const server = http.createServer((request, response) => {
    let body = html;
    if (request.url === '/') {
      documentRequests += 1;
      if (documentRequests > 1) {
        body = html.replace(
          '</body>',
          '<script>{' +
            "const list=document.querySelector('.bx-im-message-list__container .bx-im-message-list-date-group__container');" +
            "const wrap=document.createElement('div');" +
            "wrap.className='bx-im-message-base__wrap bx-im-message-base__scope --self';" +
            "wrap.dataset.id='900'; wrap.dataset.testid='im-message-base-root';" +
            "wrap.innerHTML='<div class=\"bx-im-message-base__body\"><div class=\"bx-im-message-base__content-main\"><div class=\"bx-im-message-text-content__container\"></div></div></div>';" +
            `wrap.querySelector('.bx-im-message-text-content__container').textContent=${JSON.stringify(text)};` +
            'list.appendChild(wrap);}</script></body>',
        );
      }
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const page = await browser.newPage();
  try {
    await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: 'load' });
    await page.evaluate(() => { window.__NO_APPEND__ = true; });
    const adapter = createBitrixDomAdapter(page, {
      settleMs: 0,
      sendTimeoutMs: 1000,
      confirmationTimeoutMs: 8000,
      confirmationRefreshAfterMs: 300,
    });
    await adapter.openDialog('101');
    const result = await adapter.sendClarification({
      dialogId: '101',
      expectedLastIncomingId: '803',
      text,
    });
    assert.equal(result.sentMessageId, '900');
    assert.equal(documentRequests, 2, 'история должна быть перечитана после клика');
    assert.equal(await page.locator('[data-testid="im-textarea-input"]').inputValue(), '');
  } finally {
    await page.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('normalizeMessageText сохраняет абзацы, но нормализует пробелы и переводы строк', () => {
  assert.equal(normalizeMessageText('  Первая   строка \r\n\r\n— второй\tпункт  '), 'Первая строка\n\n— второй пункт');
  assert.equal(normalizeMessageText(null), '');
});
