import { createHash } from 'node:crypto';

import { normalizeInline, normalizeMessageText } from '../adapters/bitrix-dom.js';
import { IntakeError } from '../errors.js';

/** Лимиты совпадают с notification-hub/src/events.js (длина в code points). */
export const NOTIFY_LIMITS = Object.freeze({
  dedupeKey: 256,
  dialogId: 256,
  messageId: 256,
  sender: 256,
  chatTitle: 512,
  chatUrl: 2048,
  text: 12_000,
});

export const UNKNOWN_GROUP_AUTHOR = 'Участник чата';
export const ATTACHMENT_BODY = 'Вложение';

export function truncateChars(value, max) {
  const text = String(value ?? '');
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max <= 0) return '';
  return `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * Ключ идемпотентности не зависит от текста, времени или позиции в DOM.
 * Для штатных коротких id это читаемая строка; для аномально длинных —
 * стабильный SHA-256, чтобы не обрезать ключ и не получить коллизию.
 */
export function buildDedupeKey(dialogId, messageId) {
  const dialog = truncateChars(normalizeInline(dialogId), NOTIFY_LIMITS.dialogId);
  const message = truncateChars(normalizeInline(messageId), NOTIFY_LIMITS.messageId);
  const plain = `bitrix24:message:${dialog}:${message}`;
  if (Array.from(plain).length <= NOTIFY_LIMITS.dedupeKey) return plain;
  // Хэшируем полные идентификаторы: обрезанные префиксы длинных id могли бы
  // совпасть у разных сообщений и дать ложный дубль.
  const digest = createHash('sha256')
    .update(normalizeInline(dialogId))
    .update('\0')
    .update(normalizeInline(messageId))
    .digest('hex');
  return `bitrix24:message:sha256:${digest}`;
}

/**
 * deep: <origin>/online/?IM_DIALOG=<recentId> (recentId группы — chatN).
 *       Переход по этой ссылке проверен lead на тестовом портале для
 *       числового и группового чата 2026-12-21.
 * base: настроенный CHAT_INTAKE_CRM_URL без изменений и без hash.
 */
export function buildChatUrl(crmUrl, dialogId, mode = 'deep') {
  let base;
  try {
    base = new URL(String(crmUrl));
  } catch {
    throw new IntakeError('NOTIFY_CONFIG_INVALID', 'URL CRM для ссылки на чат некорректен');
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new IntakeError('NOTIFY_CONFIG_INVALID', 'URL CRM для ссылки на чат должен быть http/https');
  }
  base.hash = '';
  if (mode === 'base') return assertChatUrlLimit(base.href);
  if (mode !== 'deep') {
    throw new IntakeError('NOTIFY_CONFIG_INVALID', 'Неизвестный режим ссылки на чат');
  }
  const url = new URL('/online/', base.origin);
  url.searchParams.set('IM_DIALOG', String(dialogId));
  return assertChatUrlLimit(url.href);
}

function assertChatUrlLimit(href) {
  if (Array.from(href).length > NOTIFY_LIMITS.chatUrl) {
    throw new IntakeError('NOTIFY_CONFIG_INVALID', 'Ссылка на чат превышает лимит ingest');
  }
  return href;
}

export function isDeliverableIncomingMessage(message) {
  if (!message || message.direction !== 'incoming') return false;
  if (message.bot === true) return false;
  if (message.kind === 'deleted') return false;
  if (typeof message.id !== 'string' || message.id.length === 0) return false;
  return normalizeMessageText(message.text).length > 0 || message.attachment === true;
}

/**
 * Собирает payload POST /internal/events строго по контракту ingest.
 * Возвращает null для исходящих, служебных, удалённых и ботовых сообщений.
 */
export function buildNotificationEvent({
  crmUrl,
  chatUrlMode = 'deep',
  dialogId,
  isGroup,
  chatTitle,
  sender,
  message,
}) {
  if (!isDeliverableIncomingMessage(message)) return null;
  const dialog = truncateChars(normalizeInline(dialogId), NOTIFY_LIMITS.dialogId);
  const messageId = truncateChars(normalizeInline(message.id), NOTIFY_LIMITS.messageId);
  if (!dialog || !messageId) {
    throw new IntakeError('EVENT_INVALID', 'Не удалось определить идентификаторы диалога или сообщения');
  }
  const title = truncateChars(normalizeInline(chatTitle), NOTIFY_LIMITS.chatTitle);
  if (!title) {
    throw new IntakeError('CHAT_META_MISSING', 'Не удалось определить название чата');
  }
  let from = truncateChars(normalizeInline(sender), NOTIFY_LIMITS.sender);
  if (!from) {
    if (!isGroup) throw new IntakeError('CHAT_META_MISSING', 'Не удалось определить имя собеседника');
    from = truncateChars(UNKNOWN_GROUP_AUTHOR, NOTIFY_LIMITS.sender);
  }
  const messageText = normalizeMessageText(message.text);
  const body = messageText || (message.attachment === true ? ATTACHMENT_BODY : '');
  if (!body) return null;
  const text = truncateChars(body, NOTIFY_LIMITS.text);
  const chatUrl = buildChatUrl(crmUrl, dialog, chatUrlMode);
  return {
    kind: isGroup ? 'group_message' : 'personal_message',
    dedupeKey: buildDedupeKey(dialog, messageId),
    dialogId: dialog,
    messageId,
    sender: from,
    chatTitle: title,
    text,
    chatUrl,
  };
}
