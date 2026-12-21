import { createHash } from 'node:crypto';

import { normalizeInline } from '../adapters/bitrix-dom.js';
import { IntakeError } from '../errors.js';
import { NOTIFY_DEFAULTS } from './config.js';
import {
  buildNotificationEvent,
  isDeliverableIncomingMessage,
  UNKNOWN_GROUP_AUTHOR,
} from './format.js';
import { MAX_DELIVERED_IDS } from './state-store.js';

/** Стабильная SHA-256 сводка строки «Недавних»: в state не попадают имена и тексты. */
export function digestRecent(item) {
  const snapshot = JSON.stringify({
    name: normalizeInline(item?.name),
    preview: normalizeInline(item?.preview),
    unread: Boolean(item?.unread),
    unreadCount:
      Number.isInteger(item?.unreadCount) && item.unreadCount >= 0 ? item.unreadCount : 0,
    lastActivity: normalizeInline(item?.lastActivity),
  });
  return createHash('sha256').update(snapshot).digest('hex');
}

function validMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.filter(
    (message) =>
      message &&
      typeof message === 'object' &&
      typeof message.id === 'string' &&
      message.id.length > 0,
  );
}

function maximumNumericId(...ids) {
  let max = null;
  for (const id of ids) {
    if (id == null) continue;
    const text = String(id);
    if (!/^\d+$/.test(text)) continue;
    const value = BigInt(text);
    if (max === null || value > max) max = value;
  }
  return max === null ? null : max.toString();
}

function appendDeliveredIds(dialog, ids) {
  const merged = Array.isArray(dialog.deliveredIds) ? [...dialog.deliveredIds] : [];
  const present = new Set(merged);
  for (const id of ids) {
    if (typeof id === 'string' && id && !present.has(id)) {
      merged.push(id);
      present.add(id);
    }
  }
  dialog.deliveredIds = merged.slice(-MAX_DELIVERED_IDS);
}

export function advanceCursorToMessageId(dialog, messageId) {
  if (typeof messageId !== 'string' || !messageId) return;
  dialog.cursorMessageId = messageId;
  dialog.cursorNumeric = maximumNumericId(dialog.cursorNumeric, messageId);
}

/**
 * Кандидаты в новые входящие: сообщения после сохранённого якоря курсора.
 * Если якорь вытеснен из виртуального DOM, используем числовой ID; без него —
 * только id, которых ещё не видели. Уже обработанные id исключаются всегда.
 */
export function selectNewIncomingMessages(messages, dialog) {
  const list = Array.isArray(messages) ? messages : [];
  const seen = new Set(Array.isArray(dialog?.deliveredIds) ? dialog.deliveredIds : []);
  const incoming = list.filter(
    (message) =>
      message &&
      message.direction === 'incoming' &&
      typeof message.id === 'string' &&
      message.id.length > 0 &&
      !seen.has(message.id),
  );
  if (dialog?.cursorMessageId) {
    const index = list.findIndex((message) => message && message.id === dialog.cursorMessageId);
    if (index >= 0) {
      return list
        .slice(index + 1)
        .filter(
          (message) =>
            message &&
            message.direction === 'incoming' &&
            typeof message.id === 'string' &&
            message.id.length > 0 &&
            !seen.has(message.id),
        );
    }
  }
  if (dialog?.cursorNumeric != null && /^\d+$/.test(String(dialog.cursorNumeric))) {
    const cursor = BigInt(dialog.cursorNumeric);
    return incoming.filter((message) => /^\d+$/.test(message.id) && BigInt(message.id) > cursor);
  }
  return incoming;
}

function emptyDialogState(id) {
  return {
    id,
    initialized: false,
    isGroup: false,
    isBot: false,
    cursorMessageId: null,
    cursorNumeric: null,
    deliveredIds: [],
    recentDigest: null,
    baselineAt: null,
    lastSeenAt: null,
    lastAuditAt: null,
    selectedHandled: false,
  };
}

function applyProcessedView(dialog, item, view, nowIso) {
  const messages = validMessages(view.messages);
  const ids = messages.map((message) => message.id);
  if (ids.length > 0) {
    dialog.cursorMessageId = ids[ids.length - 1];
    dialog.cursorNumeric = maximumNumericId(
      dialog.cursorNumeric,
      ...ids.filter((id) => /^\d+$/.test(id)),
    );
  }
  appendDeliveredIds(dialog, ids);
  dialog.recentDigest = digestRecent(item);
  dialog.lastSeenAt = nowIso;
  dialog.lastAuditAt = nowIso;
  dialog.isGroup = Boolean(item.isGroup);
  dialog.isBot = Boolean(dialog.isBot || view.isBot);
  // Открытие диалога само выбирает строку в списке Битрикса. Снимок списка
  // мог быть сделан до открытия, поэтому считаем выбор учтённым: сброс
  // произойдёт на ближайшем тике, когда пользователь реально переключится.
  dialog.selectedHandled = true;
}

function validateView(item, view) {
  if (!view || typeof view !== 'object' || !Array.isArray(view.messages)) {
    throw new IntakeError('DIALOG_READ_INVALID', 'Не удалось прочитать открытый диалог');
  }
  const actualId = view.dialogId ?? view.profileUserId ?? null;
  if (String(actualId ?? '') !== item.id) {
    throw new IntakeError('DIALOG_MISMATCH', 'Открытый диалог не совпал с выбранным');
  }
  if (item.isGroup && String(view.dialogId ?? '') !== item.id) {
    throw new IntakeError('DIALOG_MISMATCH', 'Не удалось подтвердить ID открытой группы');
  }
}

function safeErrorCode(error) {
  if (error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)) {
    return error.code;
  }
  if (error && error.name === 'TimeoutError') return 'BROWSER_TIMEOUT';
  return 'INTERNAL_ERROR';
}

function recordError(ctx, error, fallbackCode) {
  const code =
    error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
      ? error.code
      : fallbackCode || safeErrorCode(error);
  ctx.summary.errors += 1;
  ctx.summary.errorCodes[code] = (ctx.summary.errorCodes[code] || 0) + 1;
  if (!ctx.retryCode) ctx.retryCode = code;
  return code;
}

function normalizeDeliveryResult(result) {
  if (!result || typeof result !== 'object') {
    return {
      ok: false,
      status: 0,
      duplicate: false,
      retryable: true,
      code: 'INGEST_UNAVAILABLE',
    };
  }
  return {
    ok: result.ok === true,
    status: Number(result.status) || 0,
    duplicate: result.duplicate === true,
    retryable: result.retryable !== false,
    code:
      typeof result.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(result.code)
        ? result.code
        : result.ok === true
          ? 'ACCEPTED'
          : 'INGEST_UNAVAILABLE',
  };
}

/**
 * FIFO-отправка outbox. Каждое подтверждение (201 — принято, 200 — дубль)
 * сразу сохраняется, продвигает курсор только подтверждённого сообщения и
 * удаляет запись из pending. При любой ошибке запись остаётся на месте.
 */
async function flushPending(ctx) {
  const { state, store, client, summary, nowIso } = ctx;
  while (state.pending.length > 0) {
    const entry = state.pending[0];
    let rawResult;
    try {
      rawResult = await client.send(entry.event);
    } catch (error) {
      rawResult = {
        ok: false,
        status: 0,
        duplicate: false,
        retryable: true,
        code: /^[A-Z][A-Z0-9_]{1,63}$/.test(String(error?.code || ''))
          ? error.code
          : 'INGEST_UNAVAILABLE',
      };
    }
    const result = normalizeDeliveryResult(rawResult);
    entry.attempts = (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1;
    entry.lastAttemptAt = nowIso;
    if (!result.ok) {
      entry.lastErrorCode = result.code;
      state.updatedAt = nowIso;
      store.save();
      summary.errors += 1;
      summary.errorCodes[result.code] = (summary.errorCodes[result.code] || 0) + 1;
      if (!ctx.retryCode) ctx.retryCode = result.code;
      summary.pendingRemaining = state.pending.length;
      return { ok: false, code: result.code, status: result.status, retryable: result.retryable };
    }
    state.pending.shift();
    if (result.duplicate) summary.duplicates += 1;
    else summary.eventsSent += 1;
    const dialog = state.dialogs[entry.event.dialogId];
    if (dialog) {
      appendDeliveredIds(dialog, [entry.event.messageId]);
      advanceCursorToMessageId(dialog, entry.event.messageId);
      dialog.lastSeenAt = nowIso;
    }
    state.updatedAt = nowIso;
    store.save();
    summary.pendingRemaining = state.pending.length;
  }
  return { ok: true };
}

async function baselineDialog(candidate, ctx) {
  const { adapter, state, store, summary, nowIso } = ctx;
  const { item } = candidate;
  let view;
  try {
    await adapter.openDialog(item.id);
    view = await adapter.readOpenDialogForMonitor();
    validateView(item, view);
  } catch (error) {
    recordError(ctx, error);
    return false;
  }
  const dialog = emptyDialogState(item.id);
  dialog.initialized = true;
  dialog.baselineAt = nowIso;
  applyProcessedView(dialog, item, view, nowIso);
  // Клик по строке сам меняет выбранный диалог. Отмечаем его обработанным,
  // чтобы baseline-открытие не запускало повторную инспекцию на следующем тике.
  dialog.selectedHandled = true;
  state.dialogs[item.id] = dialog;
  state.updatedAt = nowIso;
  store.save();
  summary.baselined += 1;
  if (dialog.isBot) summary.ignoredBots += 1;
  return true;
}

async function inspectCandidate(candidate, ctx) {
  const { adapter, client, state, store, config, summary, nowIso } = ctx;
  const { item } = candidate;
  const dialog = state.dialogs[item.id];
  if (!dialog?.initialized) return;
  summary.inspected += 1;
  let view;
  try {
    await adapter.openDialog(item.id);
    view = await adapter.readOpenDialogForMonitor();
    validateView(item, view);
  } catch (error) {
    recordError(ctx, error);
    return;
  }
  if (view.isBot === true && !dialog.isBot) {
    dialog.isBot = true;
    summary.ignoredBots += 1;
  }
  const isGroup = Boolean(dialog.isGroup || item.isGroup);
  const rowTitle = normalizeInline(item.name);
  const openTitle = normalizeInline(view.title);
  const chatTitle = rowTitle || openTitle;
  const events = [];
  if (view.isBot !== true && !dialog.isBot) {
    const fresh = selectNewIncomingMessages(view.messages, dialog);
    for (const message of fresh) {
      if (!isDeliverableIncomingMessage(message)) continue;
      let event;
      try {
        event = buildNotificationEvent({
          crmUrl: config.crmUrl,
          chatUrlMode: config.chatUrlMode,
          dialogId: item.id,
          isGroup,
          chatTitle,
          sender: isGroup ? message.author : openTitle || rowTitle,
          message,
        });
      } catch (error) {
        recordError(ctx, error, 'EVENT_BUILD_FAILED');
        return;
      }
      if (!event) continue;
      if (isGroup && event.sender === UNKNOWN_GROUP_AUTHOR) summary.authorFallbacks += 1;
      events.push(event);
    }
  }
  const queuedKeys = new Set(state.pending.map((entry) => entry.event.dedupeKey));
  let added = 0;
  for (const event of events) {
    if (queuedKeys.has(event.dedupeKey)) continue;
    queuedKeys.add(event.dedupeKey);
    state.pending.push({
      event,
      attempts: 0,
      lastErrorCode: null,
      enqueuedAt: nowIso,
      lastAttemptAt: null,
    });
    added += 1;
  }
  summary.eventsCreated += added;
  if (added > 0) {
    // Сначала durable outbox, потом сеть: падение после 201 не теряет событие,
    // повтор получит 200 и тот же dedupeKey.
    state.updatedAt = nowIso;
    store.save();
    const delivered = await flushPending(ctx);
    if (!delivered.ok) {
      // Не сдвигаем курсор и digest диалога, пока его события не подтверждены.
      ctx.abort = true;
      return;
    }
  }
  applyProcessedView(dialog, item, view, nowIso);
  state.updatedAt = nowIso;
  store.save();
}

function isAuditDue(dialog, nowMs, auditIntervalMs) {
  const last = Date.parse(dialog.lastAuditAt || '');
  if (!Number.isFinite(last)) return true;
  return nowMs - last >= auditIntervalMs;
}

/**
 * Один тик наблюдателя: сначала досылаем pending, затем читаем «Недавние»,
 * инициализируем новые диалоги baseline без уведомлений, инспектируем
 * изменившиеся/выбранные/непрочитанные и ограниченную порцию планового аудита.
 */
export async function runMonitorTick({ adapter, client, store, config, now = () => new Date() }) {
  const started = now();
  const current = started instanceof Date ? started : new Date(started);
  if (Number.isNaN(current.getTime())) throw new TypeError('now() вернул некорректную дату');
  const nowIso = current.toISOString();
  const nowMs = current.getTime();
  const state = store.load();
  state.updatedAt = state.updatedAt || null;
  const summary = {
    recentCount: 0,
    eligibleCount: 0,
    baselined: 0,
    inspected: 0,
    urgentCandidates: 0,
    auditCandidates: 0,
    eventsCreated: 0,
    eventsSent: 0,
    duplicates: 0,
    pendingRemaining: state.pending.length,
    errors: 0,
    errorCodes: {},
    authorFallbacks: 0,
    ignoredBots: 0,
  };
  const ctx = {
    adapter,
    client,
    store,
    config,
    state,
    summary,
    nowIso,
    nowMs,
    retryCode: null,
    abort: false,
  };
  const finish = () => {
    summary.pendingRemaining = state.pending.length;
    const retry = summary.errors > 0 || state.pending.length > 0;
    return { summary, retry, retryCode: ctx.retryCode };
  };

  // 1. Персистентный outbox важнее нового сканирования: пока голова не
  // подтверждена, список не читаем и курсоры не двигаем.
  if (state.pending.length > 0) {
    const flushed = await flushPending(ctx);
    if (!flushed.ok) return finish();
  }

  // 2. Свежий снимок «Недавних».
  let rows;
  try {
    rows = await adapter.listRecentForMonitor();
    if (!Array.isArray(rows)) {
      throw new IntakeError('RECENT_READ_INVALID', 'Список недавних диалогов прочитан в неверном формате');
    }
  } catch (error) {
    recordError(ctx, error, 'RECENT_READ_FAILED');
    return finish();
  }
  summary.recentCount = rows.length;

  const seenIds = new Set();
  const eligible = [];
  rows.forEach((item, index) => {
    if (!item || typeof item.id !== 'string' || !item.id) return;
    if (seenIds.has(item.id)) return;
    seenIds.add(item.id);
    const isGroup = item.isGroup === true;
    const isPrivate = item.isPrivate === true;
    if (!isGroup && !isPrivate) return;
    if (config.selfDialogId && item.id === String(config.selfDialogId)) return;
    if (item.isBot === true) {
      summary.ignoredBots += 1;
      return;
    }
    eligible.push({ item, index });
  });
  summary.eligibleCount = eligible.length;

  // Выбор пользователя — одноразовый триггер на переключение. Если строка
  // больше не выбрана, снимаем отметку, чтобы вернуться к ней снова.
  const selectedIds = new Set(
    eligible.filter((candidate) => candidate.item.selected === true).map((c) => c.item.id),
  );
  let selectionFlagsChanged = false;
  for (const dialog of Object.values(state.dialogs)) {
    if (!dialog?.initialized || selectedIds.has(dialog.id)) continue;
    if (dialog.selectedHandled) {
      dialog.selectedHandled = false;
      selectionFlagsChanged = true;
    }
  }
  if (selectionFlagsChanged) {
    state.updatedAt = nowIso;
    store.save();
  }

  // 3. Baseline: каждый ранее неизвестный диалог один раз открываем и
  // запоминаем его текущее состояние, не создавая событий.
  const baselinedIds = new Set();
  for (const candidate of eligible) {
    if (state.dialogs[candidate.item.id]?.initialized) continue;
    const ok = await baselineDialog(candidate, ctx);
    if (ok) baselinedIds.add(candidate.item.id);
  }

  // 4. Быстрые триггеры: выбранный, непрочитанный или изменившийся preview.
  const urgent = [];
  const auditDue = [];
  const auditIntervalMs = Math.max(
    0,
    Number.isFinite(config.auditIntervalMs)
      ? config.auditIntervalMs
      : NOTIFY_DEFAULTS.auditIntervalMs,
  );
  const auditBatchSize = Math.max(
    0,
    Number.isInteger(config.auditBatchSize)
      ? config.auditBatchSize
      : NOTIFY_DEFAULTS.auditBatchSize,
  );
  for (const candidate of eligible) {
    const { item, index } = candidate;
    const dialog = state.dialogs[item.id];
    if (!dialog?.initialized) continue;
    if (baselinedIds.has(item.id)) continue;
    if (dialog.isBot) {
      summary.ignoredBots += 1;
      continue;
    }
    const reasons = [];
    if (item.selected === true && dialog.selectedHandled !== true) reasons.push('selected');
    if (item.unread === true || (Number.isInteger(item.unreadCount) && item.unreadCount > 0)) {
      reasons.push('unread');
    }
    if (digestRecent(item) !== dialog.recentDigest) reasons.push('digest_changed');
    if (reasons.length > 0) {
      urgent.push({ item, index, reasons });
    } else if (isAuditDue(dialog, nowMs, auditIntervalMs)) {
      auditDue.push({ item, index, reasons: ['audit'], lastAuditMs: Date.parse(dialog.lastAuditAt || '') });
    }
  }
  const urgentIds = new Set(urgent.map((candidate) => candidate.item.id));
  const dueSorted = auditDue
    .filter((candidate) => !urgentIds.has(candidate.item.id))
    .sort((a, b) => {
      const left = Number.isFinite(a.lastAuditMs) ? a.lastAuditMs : -Infinity;
      const right = Number.isFinite(b.lastAuditMs) ? b.lastAuditMs : -Infinity;
      return left === right ? a.index - b.index : left - right;
    });
  const audit = dueSorted.slice(0, auditBatchSize);
  summary.urgentCandidates = urgent.length;
  summary.auditCandidates = audit.length;

  // 5. Инспекция: сначала быстрые триггеры, затем плановый аудит порциями.
  for (const candidate of [...urgent, ...audit]) {
    if (ctx.abort) break;
    await inspectCandidate(candidate, ctx);
  }
  return finish();
}
