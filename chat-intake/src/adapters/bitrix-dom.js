import { setTimeout as delay } from 'node:timers/promises';

import { IntakeError } from '../errors.js';

/**
 * DOM-dependent code in this file was verified against the live Bitrix24
 * messenger of the owner's portal. Keep all browser-side code self-contained:
 * Playwright serializes it into the page, so it cannot close over Node values.
 */

function extractRecentInPage() {
  const root =
    document.querySelector('[data-testid="im-messenger"]') ||
    document.querySelector('[data-testid="im-list-recent"]');
  if (!root) return [];
  const cleanInline = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  return [...root.querySelectorAll('[data-testid^="im-recent-item-"]')].map((item) => {
    const testId = item.getAttribute('data-testid') || '';
    const testIdSuffix = testId.startsWith('im-recent-item-')
      ? testId.slice('im-recent-item-'.length)
      : '';
    // Ссылка и открытие диалога используют суффикс testid (для групп — chatN).
    // В probe он совпадает с data-id; суффикс первичен, data-id — запасной.
    const id = testIdSuffix || item.getAttribute('data-id') || '';
    const counter = item.querySelector('.bx-im-list-recent-item__counter_number');
    const wrapperClass = typeof item.className === 'string' ? item.className : '';
    const isBot = Boolean(
      item.querySelector(
        [
          '.bx-im-chat-title__icon.--bot',
          '.bx-im-chat-title__text.--bot',
          '.bx-im-chat-title__icon.--copilot',
          '.bx-im-chat-title__text.--copilot',
          '[class*="--copilot"]',
        ].join(', '),
      ),
    );
    const canBeGroup = testId === `im-recent-item-${id}` && /^chat\d+$/.test(id) && !isBot;
    const counterText = cleanInline(counter?.innerText || '');
    const unreadCount = Math.max(
      0,
      Number.parseInt((counterText.match(/\d+/) || ['0'])[0], 10) || 0,
    );
    const preview = cleanInline(
      item.querySelector('.bx-im-list-recent-item__message_text')?.innerText ||
        item.querySelector('[data-testid="recent-item-subtitle"]')?.innerText ||
        '',
    );
    return {
      id,
      isPrivate: /^\d+$/.test(id) && testId === `im-recent-item-${id}` && !isBot && !canBeGroup,
      isGroup: canBeGroup,
      isBot,
      name: cleanInline(item.querySelector('.bx-im-chat-title__text')?.innerText || ''),
      preview,
      unread: counterText.length > 0,
      unreadCount,
      muted: Boolean(item.querySelector('.bx-im-chat-title__muted-icon')),
      pinned: Boolean(item.querySelector('.bx-im-list-recent-item__pinned-icon')),
      selected: /(?:^|\s)--selected(?:\s|$)/.test(wrapperClass),
      lastActivity: cleanInline(item.querySelector('[data-testid="recent-item-date"]')?.innerText || ''),
    };
  });
}

function extractOpenDialogInPage() {
  const root = document.querySelector('[data-testid="im-content-chat-container"]');
  if (!root) return null;
  const cleanInline = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const hasClass = (source, name) =>
    new RegExp(`(?:^|\\s)${name}(?:\\s|$)`).test(typeof source === 'string' ? source : '');
  const selectedItems = [
    ...document.querySelectorAll(
      '[data-testid="im-messenger"] [data-testid^="im-recent-item-"], [data-testid="im-list-recent"] [data-testid^="im-recent-item-"]',
    ),
  ];
  const selected = selectedItems.find((item) =>
    /(?:^|\s)--selected(?:\s|$)/.test(typeof item.className === 'string' ? item.className : ''),
  );
  const selectedTestId = selected?.getAttribute('data-testid') || '';
  const selectedDialogId = selected
    ? selectedTestId.startsWith('im-recent-item-')
      ? selectedTestId.slice('im-recent-item-'.length) || selected.getAttribute('data-id') || null
      : selected.getAttribute('data-id') || null
    : null;

  const header = root.querySelector('[data-testid="im-chat-header"]');
  const profileLink = root.querySelector('[data-testid="im-chat-header-profile-link"]');
  const userIdMatch = /\/personal\/user\/(\d+)\/?/i.exec(profileLink?.getAttribute('href') || '');
  const title = cleanInline(
    header?.querySelector('.bx-im-chat-title__text')?.innerText ||
      header?.querySelector('.bx-im-chat-header__title')?.innerText ||
      '',
  );
  // «Заметки» (личный чат с самим собой) не имеют ссылки на профиль в шапке.
  // Как и прежде, отличаем их по выбранному числовому пункту и названию.
  let selectedSelfUserId = null;
  if (!profileLink) {
    const selectedId = /^im-recent-item-(\d+)$/.exec(selectedTestId)?.[1] || null;
    const selectedTitle = cleanInline(
      selected?.querySelector('.bx-im-chat-title__text')?.innerText || '',
    );
    if (selectedId && title && title === selectedTitle) selectedSelfUserId = selectedId;
  }
  // Персональный AI-ассистент (Copilot) в списке неотличим от группы chatN:
  // его маркеры видны только в открытом диалоге.
  const isAiAssistant = Boolean(
    root.querySelector(
      [
        '[data-testid="aiassistant-personal-limit-badge"]',
        '[data-testid="im-copilot-header-add-btn"]',
        '[data-testid="copilot-mode-chip"]',
      ].join(', '),
    ),
  );

  const list = root.querySelector('.bx-im-message-list__container');
  const items = [];
  let currentDate = '';
  const nestedNoiseSelector = [
    '.bx-im-message-quote',
    '.bx-im-message-quote__wrap',
    '[data-testid="im-message-header-forward-root"]',
    '.bx-im-message-deleted__container',
  ].join(', ');
  const attachmentSelectors = [
    '.bx-im-message-media-content__container',
    '.bx-im-message-image__container',
    '.bx-im-message-file-item__container',
    '[data-testid="im-message-file-item"]',
    '.bx-im-message-audio-content__container',
    '.bx-im-message-video-content__container',
    '.bx-im-message-base-file__container',
    '.bx-im-base-file-item__container',
    '.bx-im-message-file-collection__container',
    '.bx-im-message-file-collection__items',
    '[class*="bx-im-message-file__"]',
    '[class*="bx-im-message-attach__"]',
  ].join(', ');

  const ownWithin = (scope, selector) =>
    [...scope.querySelectorAll(selector)].filter((element) => !element.closest(nestedNoiseSelector));

  const authorCandidatesIn = (scope, wrap) => {
    const selectors = [
      '[data-testid="im-message-author-title"]',
      '.bx-im-message-author-title__container',
      '.bx-im-message-header__author-name',
      '.bx-im-message-base__author-name',
      '.bx-im-message-author__name',
      '.bx-im-message-author-name',
      '[data-testid="im-message-author-name"]',
    ];
    for (const selector of selectors) {
      for (const element of scope.querySelectorAll(selector)) {
        if (element.closest(nestedNoiseSelector)) continue;
        if (element.closest('[data-testid="im-message-base-root"], .bx-im-message-base__wrap') !== wrap) {
          continue;
        }
        const text = cleanInline(element.innerText || element.textContent || '');
        if (!text) continue;
        const copilot = Boolean(
          element.matches?.('[class*="--copilot"]') ||
            element.querySelector?.('[class*="--copilot"]'),
        );
        return { text, copilot };
      }
    }
    // Иногда имя автора завёрнуто в тот же .bx-im-chat-title__text, но только
    // внутри контейнера автора (не в цитате, файловой подборке или шапке).
    for (const element of scope.querySelectorAll('.bx-im-chat-title__text')) {
      if (element.closest(nestedNoiseSelector)) continue;
      if (
        !element.closest(
          '[data-testid="im-message-author-title"], .bx-im-message-author-title__container, .bx-im-message-header__author-name',
        )
      ) {
        continue;
      }
      if (element.closest('[data-testid="im-message-base-root"], .bx-im-message-base__wrap') !== wrap) {
        continue;
      }
      const text = cleanInline(element.innerText || element.textContent || '');
      if (!text) continue;
      return { text, copilot: hasClass(element.className, '--copilot') };
    }
    return null;
  };

  const groupAuthorFor = (group, wrap) => {
    if (!group) return null;
    const selectors = [
      '.bx-im-message-list-author-group__author-name',
      '.bx-im-message-list-author-group__author',
      '.bx-im-message-list-author-group__title-text',
      '[data-testid="im-message-list-author-name"]',
      '[data-testid="im-message-list-author-title"]',
    ];
    for (const selector of selectors) {
      for (const element of group.querySelectorAll(selector)) {
        if (element.closest(nestedNoiseSelector)) continue;
        const owner = element.closest('[data-testid="im-message-base-root"], .bx-im-message-base__wrap');
        if (owner && owner !== wrap) continue;
        const text = cleanInline(element.innerText || element.textContent || '');
        if (text) return text;
      }
    }
    return null;
  };

  const pushMessage = (wrap, dateLabel) => {
    const id = wrap.getAttribute('data-id') || '';
    if (!id) return;
    const wrapClass = typeof wrap.className === 'string' ? wrap.className : '';
    const authorGroup = wrap.closest('.bx-im-message-list-author-group__container');
    const groupClass = typeof authorGroup?.className === 'string' ? authorGroup.className : '';
    let direction = 'unknown';
    if (hasClass(wrapClass, '--system')) direction = 'system';
    else if (hasClass(wrapClass, '--self')) direction = 'outgoing';
    else if (hasClass(wrapClass, '--opponent')) direction = 'incoming';
    else if (hasClass(groupClass, '--system')) direction = 'system';
    else if (hasClass(groupClass, '--self')) direction = 'outgoing';
    else if (hasClass(groupClass, '--opponent')) direction = 'incoming';

    const textElement = wrap.querySelector('.bx-im-message-text-content__container');
    const rawText = textElement ? (textElement.innerText ?? textElement.textContent ?? '') : '';
    const attachment = ownWithin(wrap, attachmentSelectors).length > 0;
    const quoteRoot = wrap.querySelector('.bx-im-message-quote');
    const quoteText = quoteRoot?.querySelector('.bx-im-message-quote__text')?.innerText ?? '';
    const quoteAuthor = quoteRoot?.querySelector('.bx-im-message-quote__name-text')?.innerText ?? '';
    const quote =
      quoteText || quoteAuthor
        ? {
            author: cleanInline(quoteAuthor),
            text: quoteText,
          }
        : null;
    const authorInfo = direction === 'incoming' ? authorCandidatesIn(wrap, wrap) : null;
    let author = authorInfo?.text || '';
    if (!author && direction === 'incoming') {
      author = groupAuthorFor(authorGroup, wrap) || '';
    }
    const copilotAuthor = Boolean(
      authorInfo?.copilot ||
        [...wrap.querySelectorAll('.bx-im-chat-title__icon.--copilot, .bx-im-chat-title__text.--copilot')].some(
          (element) => !element.closest(nestedNoiseSelector),
        ),
    );
    const bot = Boolean(
      hasClass(wrapClass, '--bot') ||
        hasClass(groupClass, '--bot') ||
        wrapClass.includes('bx-im-message-ai-assistant-v2-base-message__container') ||
        copilotAuthor,
    );

    items.push({
      id,
      direction,
      dateLabel,
      timeLabel: cleanInline(wrap.querySelector('.bx-im-message-status__date')?.innerText || ''),
      rawText: String(rawText),
      attachment,
      deleted: Boolean(wrap.querySelector('.bx-im-message-deleted__container')),
      quote,
      author,
      bot,
      copilot: copilotAuthor || wrapClass.includes('bx-im-message-ai-assistant-v2-base-message__container'),
    });
  };

  if (list) {
    for (const child of [...list.children]) {
      const childClass = typeof child.className === 'string' ? child.className : '';
      if (childClass.includes('bx-im-message-list-date-group__container')) {
        const dateTitle = cleanInline(
          child.querySelector('.bx-im-message-list-date-group-title__text')?.innerText || '',
        );
        if (dateTitle) currentDate = dateTitle;
        for (const wrap of child.querySelectorAll(
          '.bx-im-message-base__wrap[data-testid="im-message-base-root"]',
        )) {
          pushMessage(wrap, currentDate);
        }
      } else if (
        child.matches?.('.bx-im-message-base__wrap[data-testid="im-message-base-root"]')
      ) {
        pushMessage(child, currentDate);
      } else {
        for (const wrap of child.querySelectorAll(
          '.bx-im-message-base__wrap[data-testid="im-message-base-root"]',
        )) {
          pushMessage(wrap, currentDate);
        }
      }
    }
  }

  return {
    title,
    profileUserId: userIdMatch ? userIdMatch[1] : selectedSelfUserId,
    selectedDialogId,
    isAiAssistant,
    messages: items,
  };
}

function checkComposerInPage() {
  const root = document.querySelector('[data-testid="im-content-chat-container"]');
  if (!root) return { open: false, hasDraftAttachment: false };
  const panel =
    root.querySelector('[data-testid="im-textarea-panel"]') ||
    root.querySelector('[data-testid="im-textarea-area"]');
  if (!panel) return { open: true, hasDraftAttachment: false };
  const hasDraftAttachment = Boolean(
    panel.querySelector(
      [
        'img[src^="blob:"]',
        '[class*="upload-preview"]',
        '[class*="attachment-preview"]',
        '[class*="uploading"]',
        '[data-testid*="upload-preview"]',
      ].join(', '),
    ),
  );
  return { open: true, hasDraftAttachment };
}

export function normalizeInline(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeMessageText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .trim();
}

/**
 * Playwright DOM adapter for private Bitrix24 chats. It only reads visible DOM
 * and never calls CRM REST endpoints. Mutations happen solely in
 * sendClarification, which is called after the intent is persisted.
 */
export class BitrixDomAdapter {
  constructor(page, options = {}) {
    this.page = page;
    this.settleMs = options.settleMs ?? 250;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 120_000;
    this.dialogTimeoutMs = options.dialogTimeoutMs ?? 15_000;
    this.sendTimeoutMs = options.sendTimeoutMs ?? 15_000;
    // После клика сообщение уже нельзя отправлять повторно. Даём серверу и
    // интерфейсу время на подтверждение и при необходимости перечитываем
    // историю диалога, не нажимая кнопку отправки снова.
    this.confirmationTimeoutMs = options.confirmationTimeoutMs ?? 90_000;
    this.confirmationRefreshAfterMs = options.confirmationRefreshAfterMs ?? 8_000;
  }

  async listRecent() {
    await this.page
      .locator('[data-testid="im-messenger"]')
      .waitFor({ state: 'visible', timeout: this.readyTimeoutMs });
    const raw = await this.page.evaluate(extractRecentInPage);
    return raw.map((item) => ({
      id: item.id,
      isPrivate: item.isPrivate,
      name: item.name,
      unread: item.unread,
      muted: item.muted,
      pinned: item.pinned,
      selected: item.selected,
      lastActivity: item.lastActivity,
    }));
  }

  async listRecentForMonitor() {
    await this.page
      .locator('[data-testid="im-messenger"]')
      .waitFor({ state: 'visible', timeout: this.readyTimeoutMs });
    const raw = await this.page.evaluate(extractRecentInPage);
    return raw.map((item) => ({
      id: String(item.id ?? ''),
      isPrivate: Boolean(item.isPrivate),
      isGroup: Boolean(item.isGroup),
      isBot: Boolean(item.isBot),
      name: normalizeInline(item.name),
      preview: normalizeInline(item.preview),
      unread: Boolean(item.unread),
      unreadCount:
        Number.isInteger(item.unreadCount) && item.unreadCount >= 0
          ? item.unreadCount
          : item.unread
            ? 1
            : 0,
      muted: Boolean(item.muted),
      pinned: Boolean(item.pinned),
      selected: Boolean(item.selected),
      lastActivity: normalizeInline(item.lastActivity),
    }));
  }

  async openDialog(dialogId) {
    const id = String(dialogId);
    if (!/^\d+$/.test(id) && !/^chat\d+$/.test(id)) {
      throw new IntakeError(
        'DIALOG_NOT_FOUND',
        'Ожидается числовой ID личного диалога или chat<число> группового чата',
        { dialogId: id },
      );
    }
    const isGroup = /^chat\d+$/.test(id);
    const item = this.page.locator(`[data-testid="im-recent-item-${id}"]`);
    // Список недавних может перерисоваться сразу после загрузки мессенджера:
    // ждём ровно один пункт, а не считаем кратковременное отсутствие ответом.
    const itemDeadline = Date.now() + Math.min(this.dialogTimeoutMs, 5_000);
    let itemCount = await item.count();
    while (itemCount !== 1 && Date.now() < itemDeadline) {
      await delay(100);
      itemCount = await item.count();
    }
    if (itemCount !== 1) {
      throw new IntakeError('DIALOG_NOT_FOUND', 'Диалог не найден в списке недавних', {
        dialogId: id,
      });
    }
    let expectedTitle = '';
    if (isGroup) {
      expectedTitle = normalizeInline(
        await item
          .locator('.bx-im-chat-title__text')
          .first()
          .innerText({ timeout: 1_000 })
          .catch(() => ''),
      );
    }
    await item.click({ timeout: 10_000 });

    const deadline = Date.now() + this.dialogTimeoutMs;
    let sawOtherId = null;
    let sawSelectedId = null;
    let opened = false;
    while (Date.now() < deadline) {
      const state = await this.page
        .evaluate(extractOpenDialogInPage)
        .catch(() => null);
      if (state) {
        if (state.selectedDialogId) sawSelectedId = state.selectedDialogId;
        if (!isGroup) {
          if (state.profileUserId === id) {
            opened = true;
            break;
          }
          if (state.profileUserId) sawOtherId = state.profileUserId;
        } else {
          const openedTitle = normalizeInline(state.title || '');
          if (state.selectedDialogId === id) {
            if (
              openedTitle &&
              (expectedTitle ? openedTitle === expectedTitle : !state.profileUserId)
            ) {
              opened = true;
              break;
            }
          } else if (state.selectedDialogId) {
            sawOtherId = state.selectedDialogId;
          }
        }
      }
      await delay(100);
    }
    if (!opened) {
      const mismatchId =
        sawOtherId || (sawSelectedId && sawSelectedId !== id ? sawSelectedId : null);
      throw new IntakeError(
        mismatchId ? 'DIALOG_MISMATCH' : 'DIALOG_NOT_OPENED',
        mismatchId
          ? 'Открылся другой диалог вместо выбранного'
          : 'Не удалось подтвердить открытие выбранного диалога',
        isGroup
          ? { dialogId: id, openedDialogId: mismatchId }
          : { dialogId: id, openedProfileUserId: sawOtherId },
      );
    }

    const list = this.page.locator('[data-testid="im-content-chat-container"] .bx-im-message-list__container');
    await list.waitFor({ state: 'visible', timeout: 10_000 });
    await this.page
      .locator(
        '[data-testid="im-content-chat-container"] .bx-im-message-base__wrap[data-testid="im-message-base-root"]',
      )
      .first()
      .waitFor({ state: 'visible', timeout: 8_000 })
      .catch(() => {});
    if (this.settleMs > 0) await delay(this.settleMs);
    return this.readOpenDialog();
  }

  async readOpenDialog() {
    const raw = await this.page.evaluate(extractOpenDialogInPage);
    if (!raw) {
      return { title: '', profileUserId: null, messages: [] };
    }
    return {
      title: normalizeInline(raw.title),
      profileUserId: raw.profileUserId,
      messages: raw.messages.map((message) => {
        const deleted = Boolean(message.deleted);
        const text = deleted ? '' : normalizeMessageText(message.rawText);
        const quoteText = normalizeMessageText(message.quote?.text || '');
        const quoteAuthor = normalizeInline(message.quote?.author || '');
        const quote = quoteText || quoteAuthor ? { author: quoteAuthor, text: quoteText } : undefined;
        return {
          id: message.id,
          direction: message.direction,
          dateLabel: normalizeInline(message.dateLabel),
          timeLabel: normalizeInline(message.timeLabel),
          text,
          kind: deleted ? 'deleted' : text ? 'text' : message.attachment ? 'attachment' : 'other',
          attachment: deleted ? false : Boolean(message.attachment),
          ...(quote ? { quote } : {}),
        };
      }),
    };
  }

  /**
   * Форма для наблюдателя: добавляет dialogId (включая группы chatN),
   * автора и признаки бота/Copilot на уровне сообщения и диалога. Полностью
   * игнорирует AI-ассистента, даже если его строка в «Недавних» выглядит как
   * обычная группа chatN. Цитата в события не входит и здесь не нужна.
   */
  async readOpenDialogForMonitor() {
    const raw = await this.page.evaluate(extractOpenDialogInPage);
    if (!raw) {
      return {
        title: '',
        profileUserId: null,
        dialogId: null,
        isGroup: false,
        isBot: false,
        messages: [],
      };
    }
    const dialogId = raw.selectedDialogId ?? raw.profileUserId ?? null;
    const isBot = Boolean(raw.isAiAssistant);
    return {
      title: normalizeInline(raw.title),
      profileUserId: raw.profileUserId ?? null,
      dialogId: dialogId == null ? null : String(dialogId),
      isGroup: typeof dialogId === 'string' && /^chat\d+$/.test(dialogId),
      isBot,
      messages: raw.messages.map((rawMessage) => {
        const deleted = Boolean(rawMessage.deleted);
        const text = deleted ? '' : normalizeMessageText(rawMessage.rawText);
        return {
          id: rawMessage.id,
          direction: rawMessage.direction,
          dateLabel: normalizeInline(rawMessage.dateLabel),
          timeLabel: normalizeInline(rawMessage.timeLabel),
          text,
          kind: deleted ? 'deleted' : text ? 'text' : rawMessage.attachment ? 'attachment' : 'other',
          attachment: deleted ? false : Boolean(rawMessage.attachment),
          author: normalizeInline(rawMessage.author),
          bot: Boolean(rawMessage.bot) || Boolean(rawMessage.copilot) || isBot,
        };
      }),
    };
  }

  async findSentClarification({ dialogId, expectedLastIncomingId, text }) {
    const expected = normalizeMessageText(text);
    const view = await this.readOpenDialog();
    if (view.profileUserId !== String(dialogId)) {
      throw new IntakeError('DIALOG_MISMATCH', 'Открыт не тот диалог', {
        dialogId,
        openedProfileUserId: view.profileUserId,
      });
    }
    const triggerIndex = view.messages.findIndex((message) => message.id === expectedLastIncomingId);
    if (triggerIndex < 0) return null;
    const after = view.messages.slice(triggerIndex + 1);
    const sent = after.find(
      (message) =>
        message.direction === 'outgoing' &&
        message.kind === 'text' &&
        message.text === expected,
    );
    return sent ? { sentMessageId: sent.id, text: expected } : null;
  }

  confirmationInView(view, { dialogId, expectedLastIncomingId, beforeIds, expected }) {
    if (!view || view.profileUserId !== String(dialogId)) return null;
    const triggerIndex = view.messages.findIndex(
      (message) => message.id === expectedLastIncomingId,
    );
    const candidates =
      triggerIndex >= 0
        ? view.messages.slice(triggerIndex + 1)
        : view.messages.filter((message) => !beforeIds.has(message.id));
    const sent = candidates.find(
      (message) =>
        message.direction === 'outgoing' &&
        message.kind === 'text' &&
        message.text === expected,
    );
    return sent ? { sentMessageId: sent.id, text: expected } : null;
  }

  /**
   * Перечитывает историю уже открытого диалога. Это только чтение: reload не
   * повторяет отправку и не трогает черновик владельца.
   */
  async resyncOpenDialog(dialogId) {
    await this.page.reload({
      waitUntil: 'domcontentloaded',
      timeout: Math.min(this.readyTimeoutMs, 30_000),
    });
    await this.page
      .locator('[data-testid="im-messenger"]')
      .waitFor({ state: 'visible', timeout: Math.min(this.readyTimeoutMs, 30_000) });
    return this.openDialog(dialogId);
  }

  /**
   * Находит уже отправленный системой ответ после сообщения-триггера.
   * Используется и перед первой отправкой, и при повторной проверке после
   * неопределённого результата: кнопка отправки повторно не нажимается.
   */
  findOutboundReply(view, { expected, triggerIds = [], beforeIds = null }) {
    if (!view || !Array.isArray(view.messages)) return null;
    const messages = view.messages;
    let afterIndex = -1;
    for (const triggerId of triggerIds) {
      const index = messages.findIndex(
        (message) => message.id === triggerId && message.direction === 'incoming',
      );
      if (index > afterIndex) afterIndex = index;
    }
    const candidates = afterIndex >= 0
      ? messages.slice(afterIndex + 1)
      : beforeIds
        ? messages.filter((message) => !beforeIds.has(message.id))
        : [];
    if (candidates.length === 0) return null;
    const sent = candidates
      .find(
        (message) =>
          message.direction === 'outgoing' &&
          message.kind === 'text' &&
          normalizeMessageText(message.text) === expected,
      );
    return sent ? { sentMessageId: sent.id, text: expected } : null;
  }

  /**
   * Отправляет готовый ответ клиенту в уже открытый исходный диалог.
   * Поддерживает личные диалоги и группы. Ошибки до клика можно безопасно
   * повторить; ошибка после клика всегда имеет outcome "unknown", чтобы
   * верхний уровень не отправил сообщение второй раз.
   */
  async sendTaskReply({ dialogId, triggerIds = [], text, confirmationTimeoutMs, allowSend = true }) {
    const expected = normalizeMessageText(text);
    if (!expected) {
      throw new IntakeError('INVALID_REPLY', 'Пустой текст ответа', { phase: 'before_click' });
    }
    const timeoutMs =
      Number.isFinite(confirmationTimeoutMs) && confirmationTimeoutMs > 0
        ? Math.min(confirmationTimeoutMs, 180_000)
        : this.confirmationTimeoutMs;
    const beforeView = await this.readOpenDialogForMonitor();
    if (String(beforeView.dialogId) !== String(dialogId)) {
      throw new IntakeError('DIALOG_MISMATCH', 'Перед отправкой открыт не тот диалог', {
        dialogId,
        openedDialogId: beforeView.dialogId,
        phase: 'before_click',
      });
    }
    const already = this.findOutboundReply(beforeView, { expected, triggerIds });
    if (already) return { ...already, alreadySent: true };
    if (!allowSend) {
      throw new IntakeError('REPLY_NOT_FOUND', 'Ранее отправленный ответ в диалоге не подтверждён', {
        phase: 'reconcile',
      });
    }

    const composer = this.page.locator(
      '[data-testid="im-content-chat-container"] [data-testid="im-textarea-input"]',
    );
    const sendButton = this.page.locator(
      '[data-testid="im-content-chat-container"] [data-testid="im-textarea-send-btn"]',
    );
    if ((await composer.count()) !== 1) {
      throw new IntakeError('COMPOSER_NOT_FOUND', 'Не найдено поле ввода', { phase: 'before_click' });
    }
    const existingDraft = await composer.inputValue();
    if (existingDraft.trim().length > 0) {
      throw new IntakeError('COMPOSER_NOT_EMPTY', 'В поле ввода уже есть черновик владельца', {
        phase: 'before_click',
      });
    }
    const beforeIds = new Set(beforeView.messages.map((message) => message.id));
    try {
      await composer.fill(expected, { timeout: Math.min(this.sendTimeoutMs, 8_000) });
      const filled = normalizeMessageText(await composer.inputValue());
      if (filled !== expected) {
        throw new IntakeError('COMPOSER_NOT_READY', 'Текст в поле ввода не совпал с ответом', {
          phase: 'before_click',
        });
      }
      await this.page.waitForFunction(
        (selector) => {
          const button = document.querySelector(selector);
          return Boolean(
            button &&
              !button.disabled &&
              !button.classList.contains('--disabled') &&
              button.getAttribute('aria-busy') !== 'true',
          );
        },
        '[data-testid="im-content-chat-container"] [data-testid="im-textarea-send-btn"]',
        { timeout: Math.min(this.sendTimeoutMs, 8_000) },
      );
      if ((await sendButton.count()) !== 1) {
        throw new IntakeError('COMPOSER_NOT_FOUND', 'Не найдена кнопка отправки', {
          phase: 'before_click',
        });
      }
    } catch (error) {
      try {
        const current = normalizeMessageText(await composer.inputValue());
        if (current === expected) await composer.fill('');
      } catch {
        // Исходная ошибка до клика полезнее ошибки очистки.
      }
      if (error instanceof IntakeError) throw error;
      throw new IntakeError('COMPOSER_NOT_READY', 'Поле ввода не готово к отправке', {
        phase: 'before_click',
        reason: String(error?.message || error).slice(0, 180),
      });
    }

    try {
      await sendButton.click({ timeout: Math.min(this.sendTimeoutMs, 10_000) });
    } catch (error) {
      throw new IntakeError('REPLY_UNKNOWN', 'Не удалось подтвердить нажатие кнопки отправки', {
        phase: 'after_click_attempt',
        reason: String(error?.message || error).slice(0, 180),
      });
    }

    const started = Date.now();
    const deadline = started + timeoutMs;
    let nextRefreshAt = started + Math.min(this.confirmationRefreshAfterMs, 8_000);
    let lastError = '';
    while (true) {
      try {
        const view = await this.readOpenDialogForMonitor();
        if (String(view.dialogId) === String(dialogId)) {
          const sent = this.findOutboundReply(view, { expected, triggerIds, beforeIds });
          if (sent) return { ...sent, alreadySent: false };
        }
      } catch (error) {
        lastError = String(error?.message || error).slice(0, 120);
      }
      const now = Date.now();
      if (now >= deadline) break;
      if (now >= nextRefreshAt) {
        nextRefreshAt = Number.POSITIVE_INFINITY;
        try {
          await this.page.reload({ waitUntil: 'domcontentloaded', timeout: Math.min(this.readyTimeoutMs, 30_000) });
          await this.page
            .locator('[data-testid="im-messenger"]')
            .waitFor({ state: 'visible', timeout: Math.min(this.readyTimeoutMs, 30_000) });
          await this.openDialog(dialogId);
        } catch (error) {
          lastError = `refresh: ${String(error?.message || error).slice(0, 120)}`;
        }
      }
      await delay(Math.min(400, Math.max(0, deadline - Date.now())));
    }
    throw new IntakeError(
      'REPLY_UNKNOWN',
      'Нажатие отправки выполнено, но сообщение пока не подтверждено',
      { phase: 'after_click', reason: lastError || 'sent_reply_not_found' },
    );
  }

  async sendClarification({ dialogId, expectedLastIncomingId, text }) {
    const expected = normalizeMessageText(text);
    if (!expected) {
      throw new IntakeError('INVALID_CLARIFICATION', 'Пустой текст уточнения', { phase: 'before_click' });
    }
    const beforeView = await this.readOpenDialog();
    if (beforeView.profileUserId !== String(dialogId)) {
      throw new IntakeError('DIALOG_MISMATCH', 'Перед отправкой открыт не тот диалог', {
        dialogId,
        openedProfileUserId: beforeView.profileUserId,
      });
    }
    const triggerIndex = beforeView.messages.findIndex(
      (message) => message.id === expectedLastIncomingId,
    );
    if (triggerIndex < 0) {
      throw new IntakeError('BATCH_STALE', 'Последнее входящее сообщение пакета не найдено в чате', {
        reason: 'trigger_not_found',
        phase: 'before_click',
      });
    }
    if (beforeView.messages[triggerIndex].direction !== 'incoming') {
      throw new IntakeError('BATCH_STALE', 'Последнее сообщение пакета не является входящим', {
        reason: 'trigger_not_incoming',
        phase: 'before_click',
      });
    }
    const newerMessages = beforeView.messages
      .slice(triggerIndex + 1)
      .filter((message) => message.kind !== 'deleted');
    if (newerMessages.length > 0) {
      throw new IntakeError('BATCH_STALE', 'После сообщения-триггера уже появились другие сообщения', {
        reason: 'newer_messages_present',
        phase: 'before_click',
      });
    }

    const composerCheck = await this.page.evaluate(checkComposerInPage);
    if (!composerCheck.open) {
      throw new IntakeError('DIALOG_MISMATCH', 'Поле ввода диалога недоступно', {
        phase: 'before_click',
      });
    }
    if (composerCheck.hasDraftAttachment) {
      throw new IntakeError('COMPOSER_NOT_EMPTY', 'В поле ввода есть незавершённое вложение', {
        phase: 'before_click',
      });
    }
    const composer = this.page.locator(
      '[data-testid="im-content-chat-container"] [data-testid="im-textarea-input"]',
    );
    const sendButton = this.page.locator(
      '[data-testid="im-content-chat-container"] [data-testid="im-textarea-send-btn"]',
    );
    if ((await composer.count()) !== 1) {
      throw new IntakeError('COMPOSER_NOT_FOUND', 'Не найдено поле ввода', {
        phase: 'before_click',
      });
    }
    const existingDraft = await composer.inputValue();
    if (existingDraft.trim().length > 0) {
      throw new IntakeError('COMPOSER_NOT_EMPTY', 'В поле ввода уже есть черновик владельца', {
        phase: 'before_click',
      });
    }

    const beforeIds = new Set(beforeView.messages.map((message) => message.id));
    try {
      await composer.fill(expected, { timeout: Math.min(this.sendTimeoutMs, 8_000) });
      const filled = normalizeMessageText(await composer.inputValue());
      if (filled !== expected) {
        throw new IntakeError('COMPOSER_NOT_READY', 'Текст в поле ввода не совпал с уточнением', {
          phase: 'before_click',
        });
      }
      await this.page.waitForFunction(
        (selector) => {
          const button = document.querySelector(selector);
          return Boolean(
            button &&
              !button.disabled &&
              !button.classList.contains('--disabled') &&
              button.getAttribute('aria-busy') !== 'true',
          );
        },
        '[data-testid="im-content-chat-container"] [data-testid="im-textarea-send-btn"]',
        { timeout: Math.min(this.sendTimeoutMs, 8_000) },
      );
      if ((await sendButton.count()) !== 1) {
        throw new IntakeError('COMPOSER_NOT_FOUND', 'Не найдена кнопка отправки', {
          phase: 'before_click',
        });
      }
    } catch (error) {
      // The click has not been dispatched. Remove only our own normalized text.
      try {
        const current = normalizeMessageText(await composer.inputValue());
        if (current === expected) await composer.fill('');
      } catch {
        // The original pre-click failure is the useful error.
      }
      if (error instanceof IntakeError) throw error;
      throw new IntakeError('COMPOSER_NOT_READY', 'Поле ввода не готово к отправке', {
        phase: 'before_click',
        reason: String(error?.message || error).slice(0, 180),
      });
    }

    try {
      await sendButton.click({ timeout: Math.min(this.sendTimeoutMs, 10_000) });
    } catch (error) {
      throw new IntakeError(
        'CLARIFY_UNKNOWN',
        'Не удалось подтвердить нажатие кнопки отправки',
        { phase: 'after_click_attempt', reason: String(error?.message || error).slice(0, 180) },
      );
    }

    const confirmationStart = Date.now();
    const deadline = confirmationStart + this.confirmationTimeoutMs;
    let nextRefreshAt = confirmationStart + this.confirmationRefreshAfterMs;
    let lastError = '';
    while (true) {
      try {
        const view = await this.readOpenDialog();
        const sent = this.confirmationInView(view, {
          dialogId,
          expectedLastIncomingId,
          beforeIds,
          expected,
        });
        if (sent) return sent;
      } catch (error) {
        lastError = String(error?.message || error).slice(0, 120);
      }
      const now = Date.now();
      if (now >= deadline) break;
      if (now >= nextRefreshAt) {
        nextRefreshAt = Number.POSITIVE_INFINITY;
        try {
          const refreshed = await this.resyncOpenDialog(dialogId);
          const sent = this.confirmationInView(refreshed, {
            dialogId,
            expectedLastIncomingId,
            beforeIds,
            expected,
          });
          if (sent) return sent;
        } catch (error) {
          lastError = `refresh: ${String(error?.message || error).slice(0, 120)}`;
        }
      }
      await delay(Math.min(200, Math.max(0, deadline - Date.now())));
    }
    throw new IntakeError(
      'CLARIFY_UNKNOWN',
      'Сообщение отправлено или могло отправиться, но его появление не подтверждено',
      { phase: 'verification_timeout', reason: lastError || 'sent_message_not_found' },
    );
  }
}

export function createBitrixDomAdapter(page, options = {}) {
  return new BitrixDomAdapter(page, options);
}
