import crypto from 'node:crypto';

import { IntakeError } from '../errors.js';

const CONTEXT_MESSAGE_LIMIT = 60;

/**
 * Стабильный id пакета по диалогу и конкретным новым сообщениям.
 * Позволяет повторному запуску распознать уже созданный пакет, а не плодить дубли.
 */
export function makeBatchId(dialogId, triggerMessageIds) {
  const hash = crypto.createHash('sha256');
  hash.update('bitrix24_chat\0');
  hash.update(String(dialogId));
  for (const messageId of triggerMessageIds) {
    hash.update('\0');
    hash.update(String(messageId));
  }
  return `batch_${hash.digest('hex').slice(0, 40)}`;
}

/**
 * Возвращает сообщения после курсора.
 *
 * Основной путь — курсор ещё присутствует в DOM. Если окно истории сдвинулось и
 * старый id вытеснен, сравниваем числовые id (в Bitrix24 id сообщений растут).
 * При нечисловом отсутствующем курсоре ничего не считаем новым, чтобы не
 * превратить всю видимую историю в ложное новое задание.
 */
export function messagesAfterCursor(messages, cursorMessageId) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  if (cursorMessageId === null || cursorMessageId === undefined || cursorMessageId === '') {
    return [];
  }
  const cursor = String(cursorMessageId);
  const index = messages.findIndex((message) => String(message.id) === cursor);
  if (index >= 0) return messages.slice(index + 1);

  if (!/^\d+$/.test(cursor)) return [];
  const threshold = BigInt(cursor);
  return messages.filter((message) => {
    if (!/^\d+$/.test(String(message.id))) return false;
    return BigInt(message.id) > threshold;
  });
}

function buildContext(messages, triggerIds) {
  let start = Math.max(0, messages.length - CONTEXT_MESSAGE_LIMIT);
  const firstTriggerIndex = messages.findIndex((message) =>
    triggerIds.includes(String(message.id)),
  );
  // Все новые сообщения должны быть в контексте, даже если их больше лимита
  // или они начинаются раньше последних 60 реплик.
  if (firstTriggerIndex >= 0) start = Math.min(start, firstTriggerIndex);
  return messages.slice(start);
}

/**
 * Один проход по личным диалогам из списка «Недавние».
 *
 * Первый увиденный диалог только получает baseline (последний id), чтобы
 * многолетняя история не превратилась в задания. Последующие проходы создают
 * один pending-пакет на диалог, пока агент не вынес решение. Задачи и
 * уточнения здесь не создаются и ничего в Битрикс не отправляется.
 */
export async function scanInbox({ adapter, queue, config = {}, now = () => new Date().toISOString() }) {
  if (!adapter || typeof adapter.listRecent !== 'function' || typeof adapter.openDialog !== 'function') {
    throw new IntakeError('CONFIG_ERROR', 'Для scan нужен Bitrix-адаптер');
  }
  if (!queue || typeof queue.getDialogState !== 'function') {
    throw new IntakeError('CONFIG_ERROR', 'Для scan нужна очередь');
  }

  const selfDialogId = config.selfDialogId == null ? null : String(config.selfDialogId);
  const requestedLimit = Number(config.scanLimit);
  const scanLimit =
    config.scanLimit != null && Number.isFinite(requestedLimit) && requestedLimit >= 0
      ? Math.floor(requestedLimit)
      : Infinity;

  const recent = await adapter.listRecent();
  const personal = recent.filter(
    (item) => item && item.isPrivate === true && String(item.id) !== selfDialogId,
  );
  const targets = personal.slice(0, scanLimit);

  const summary = {
    dialogsScanned: 0,
    baselined: 0,
    batchesCreated: 0,
    batchesExisting: 0,
    errors: [],
    startedAt: now(),
  };
  const pending = [];
  const openBatches = [];

  for (const item of targets) {
    const dialogId = String(item.id);
    summary.dialogsScanned += 1;
    try {
      await adapter.openDialog(dialogId);
      const view = await adapter.readOpenDialog();
      if (view.profileUserId && String(view.profileUserId) !== dialogId) {
        throw new IntakeError('DIALOG_MISMATCH', 'Открыт другой диалог', { dialogId });
      }
      const messages = Array.isArray(view.messages) ? view.messages : [];
      const meaningfulMessages = messages.filter((message) => message.kind !== 'deleted');
      const dialogName = String(view.title ?? item.name ?? '').trim() || null;
      const state = queue.getDialogState(dialogId);

      if (!state || !state.lastProcessedMessageId) {
        // У пустого диалога (в DOM нет сообщений) фиксируем курсор 0:
        // первое же реальное сообщение с положительным id станет новым.
        queue.setDialogBaseline({
          dialogId,
          dialogName,
          lastMessageId:
            messages.length > 0 ? String(messages[messages.length - 1].id) : '0',
        });
        summary.baselined += 1;
        continue;
      }

      // Новые исходящие сообщения (например, только что отправленное нами
      // уточнение) — не запрос менеджера и не повод создавать пакет. Ждём
      // именно входящий ответ; он попадёт в контекст вместе с нашим вопросом.
      const newer = messagesAfterCursor(messages, state.lastProcessedMessageId).filter(
        (message) => message.direction === 'incoming' && message.kind !== 'deleted',
      );
      if (newer.length === 0) continue;

      const existing = queue.getOpenBatchForDialog(dialogId);
      if (existing) {
        openBatches.push({ id: existing.id, dialogId, status: existing.status });
        if (existing.status === 'pending') {
          summary.batchesExisting += 1;
          pending.push(existing);
        }
        continue;
      }

      const triggerMessageIds = newer.map((message) => String(message.id));
      const batchId = makeBatchId(dialogId, triggerMessageIds);
      const { batch, created } = queue.createPendingBatch({
        id: batchId,
        dialogId,
        dialogName,
        triggerMessageIds,
        lastTriggerMessageId: triggerMessageIds[triggerMessageIds.length - 1],
        lastTriggerAt: now(),
        messages: buildContext(meaningfulMessages, triggerMessageIds),
      });
      openBatches.push({ id: batch.id, dialogId, status: batch.status });
      if (created) {
        summary.batchesCreated += 1;
        pending.push(batch);
      } else {
        summary.batchesExisting += 1;
        if (batch.status === 'pending') pending.push(batch);
      }
    } catch (error) {
      // В summary не попадают имена, тексты сообщений или сырой message ошибки:
      // результат scan можно безопасно показывать и сохранять в журнал.
      summary.errors.push({
        dialogId,
        code: error && typeof error.code === 'string' ? error.code : 'SCAN_FAILED',
        message: 'Не удалось прочитать диалог',
      });
    }
  }

  summary.finishedAt = now();
  return { summary, pending, openBatches };
}
