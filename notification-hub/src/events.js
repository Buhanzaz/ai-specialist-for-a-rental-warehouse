export const CHAT_KINDS = Object.freeze(['personal_message', 'group_message']);
export const EVENT_KINDS = Object.freeze([...CHAT_KINDS, 'rental_task']);

export const LIMITS = Object.freeze({
  dedupeKey: 256,
  dialogId: 256,
  messageId: 256,
  sender: 256,
  chatTitle: 512,
  chatUrl: 2048,
  text: 12000,
});

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.code = 'VALIDATION_ERROR';
    this.statusCode = 422;
  }
}

function isPlainJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Длины в контракте заданы в символах, поэтому считаем Unicode code points,
// а не UTF-16 code units: один эмодзи — один символ.
function characterLength(value) {
  return [...value].length;
}

function normalizeTimestamp(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return fallback;
  const milliseconds = Date.parse(trimmed);
  if (!Number.isFinite(milliseconds)) return fallback;
  try {
    return new Date(milliseconds).toISOString();
  } catch {
    return fallback;
  }
}

function isValidHttpUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.hostname.length > 0
  );
}

const KNOWN_CHAT_FIELDS = new Set([
  'kind',
  'dedupeKey',
  'dialogId',
  'messageId',
  'sender',
  'chatTitle',
  'text',
  'chatUrl',
  'createdAt',
]);

/**
 * Валидирует и нормализует входящее событие чата от монитора.
 * Бросает ValidationError (HTTP 422) без эха значений и текстов.
 */
export function normalizeChatEvent(input, { receivedAt } = {}) {
  const registrationTime =
    typeof receivedAt === 'string' && receivedAt.length > 0
      ? receivedAt
      : new Date().toISOString();
  if (!isPlainJsonObject(input)) {
    throw new ValidationError('Тело события должно быть JSON-объектом');
  }

  const errors = [];

  let kind = null;
  if (typeof input.kind !== 'string') {
    errors.push('Поле kind должно быть строкой personal_message или group_message');
  } else {
    const candidate = input.kind.trim();
    if (candidate === 'rental_task') {
      errors.push('Вид rental_task нельзя принять через HTTP: он формируется только из очереди задач');
    } else if (!CHAT_KINDS.includes(candidate)) {
      errors.push('Поле kind должно быть personal_message или group_message');
    } else {
      kind = candidate;
    }
  }

  function readRequiredString(field, maxLength) {
    const raw = input[field];
    if (typeof raw !== 'string') {
      errors.push(`Поле ${field} обязательно и должно быть строкой`);
      return null;
    }
    const value = raw.trim();
    if (value.length === 0) {
      errors.push(`Поле ${field} не должно быть пустым`);
      return null;
    }
    if (characterLength(value) > maxLength) {
      errors.push(`Поле ${field} превышает допустимую длину ${maxLength} символов`);
      return null;
    }
    return value;
  }

  const dedupeKey = readRequiredString('dedupeKey', LIMITS.dedupeKey);
  const dialogId = readRequiredString('dialogId', LIMITS.dialogId);
  const messageId = readRequiredString('messageId', LIMITS.messageId);
  const sender = readRequiredString('sender', LIMITS.sender);
  const text = readRequiredString('text', LIMITS.text);
  const chatUrl = readRequiredString('chatUrl', LIMITS.chatUrl);

  if (chatUrl !== null && !isValidHttpUrl(chatUrl)) {
    errors.push('Поле chatUrl должно быть корректным URL со схемой http или https');
  }

  let chatTitle = null;
  const rawChatTitle = input.chatTitle;
  if (rawChatTitle !== undefined && rawChatTitle !== null) {
    if (typeof rawChatTitle !== 'string') {
      errors.push('Поле chatTitle должно быть строкой');
    } else {
      const trimmedTitle = rawChatTitle.trim();
      if (trimmedTitle.length > 0) {
        if (characterLength(trimmedTitle) > LIMITS.chatTitle) {
          errors.push(`Поле chatTitle превышает допустимую длину ${LIMITS.chatTitle} символов`);
        } else {
          chatTitle = trimmedTitle;
        }
      } else if (kind === 'group_message') {
        errors.push('Поле chatTitle обязательно и не должно быть пустым для group_message');
      }
    }
  } else if (kind === 'group_message') {
    errors.push('Поле chatTitle обязательно для group_message');
  }

  if (errors.length > 0) {
    throw new ValidationError(errors.join('; '));
  }

  const createdAt = normalizeTimestamp(input.createdAt, registrationTime);
  const effectiveChatTitle =
    kind === 'personal_message' ? (chatTitle ?? sender) : chatTitle;
  const title = kind === 'personal_message' ? sender : effectiveChatTitle;

  const data = { dialogId, messageId };
  // Дополнительные поля монитора не теряются и попадают в data. Служебные
  // ключи верхнего уровня не копируются, поэтому подменить dialogId нельзя.
  for (const key of Object.keys(input)) {
    if (KNOWN_CHAT_FIELDS.has(key)) continue;
    Object.defineProperty(data, key, {
      value: input[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return {
    dedupeKey,
    kind,
    createdAt,
    receivedAt: registrationTime,
    title,
    body: text,
    sender,
    chatTitle: effectiveChatTitle,
    chatUrl,
    data,
  };
}

/**
 * Собирает запись события аренды из строки tasks. Поля не обрезаются:
 * title/brief уже нормализованы очередью, а текст уведомления должен дойти целиком.
 */
export function buildRentalEvent(row, { receivedAt } = {}) {
  const registrationTime =
    typeof receivedAt === 'string' && receivedAt.length > 0
      ? receivedAt
      : new Date().toISOString();

  let requirements = null;
  if (typeof row.requirements_json === 'string') {
    try {
      requirements = JSON.parse(row.requirements_json);
    } catch {
      requirements = row.requirements_json;
    }
  } else if (row.requirements_json !== undefined) {
    requirements = row.requirements_json;
  }

  const data = {
    taskId: row.id,
    status: row.status,
    requirements,
  };
  if (row.source_dialog_id !== undefined && row.source_dialog_id !== null) {
    data.sourceDialogId = row.source_dialog_id;
  }
  if (row.source_dialog_name !== undefined && row.source_dialog_name !== null) {
    data.sourceDialogName = row.source_dialog_name;
  }

  const title = typeof row.title === 'string' ? row.title : String(row.title ?? '');
  const body = typeof row.brief === 'string' ? row.brief : String(row.brief ?? '');

  return {
    dedupeKey: `rental_task:${row.id}:created`,
    kind: 'rental_task',
    createdAt: normalizeTimestamp(row.created_at, registrationTime),
    receivedAt: registrationTime,
    title,
    body,
    sender: null,
    chatTitle: null,
    chatUrl: null,
    data,
  };
}

/**
 * Новая ревизия уже известной задачи. В отличие от исходного события
 * создания её ключ дедупликации включает состояние задачи и доставки,
 * поэтому терминальный статус и подтверждение ответа не теряются.
 */
export function buildRentalRevisionEvent(row, state = {}, { receivedAt } = {}) {
  const registrationTime =
    typeof receivedAt === 'string' && receivedAt.length > 0
      ? receivedAt
      : new Date().toISOString();
  const status = typeof row.status === 'string' ? row.status : 'unknown';
  const deliveryStatus =
    typeof state.delivery?.status === 'string' ? state.delivery.status : 'none';
  const deliveryUpdatedAt =
    typeof state.delivery?.updated_at === 'string' ? state.delivery.updated_at : '';
  const dispatchMarker = typeof state.dispatch?.finished_at === 'string' ? state.dispatch.finished_at : '';
  const fingerprint = [
    status,
    typeof row.updated_at === 'string' ? row.updated_at : '',
    dispatchMarker,
    deliveryStatus,
    deliveryUpdatedAt,
  ].join(':');
  const reply =
    typeof state.delivery?.text === 'string' && state.delivery.text.trim()
      ? state.delivery.text
      : typeof state.reply === 'string' && state.reply.trim()
        ? state.reply
        : null;
  let requirements = null;
  try {
    requirements = typeof row.requirements_json === 'string' ? JSON.parse(row.requirements_json) : null;
  } catch {
    requirements = null;
  }
  const data = {
    taskId: row.id,
    status,
    requirements,
    revision: fingerprint,
    deliveryStatus,
    ...(reply ? { reply } : {}),
    ...(typeof state.delivery?.last_error_code === 'string'
      ? { deliveryErrorCode: state.delivery.last_error_code }
      : {}),
    ...(row.source_dialog_name != null ? { sourceDialogName: row.source_dialog_name } : {}),
    ...(row.source_dialog_id != null ? { sourceDialogId: row.source_dialog_id } : {}),
  };
  const title = typeof row.title === 'string' ? row.title : String(row.title ?? '');
  let body;
  if (reply) body = reply;
  else if (status === 'failed') body = 'Не удалось выполнить задачу. Подробности — в карточке задачи.';
  else if (status === 'completed') body = 'Задача выполнена. Ответ готовится к отправке в чат.';
  else body = typeof row.brief === 'string' ? row.brief : String(row.brief ?? '');
  return {
    dedupeKey: `rental_task:${row.id}:revision:${fingerprint}`,
    kind: 'rental_task',
    createdAt: normalizeTimestamp(state.delivery?.updated_at ?? row.updated_at, registrationTime),
    receivedAt: registrationTime,
    title,
    body,
    sender: null,
    chatTitle: null,
    chatUrl: null,
    data,
  };
}
