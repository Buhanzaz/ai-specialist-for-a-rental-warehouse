import crypto from 'node:crypto';

import { buildClarification } from '../domain/clarification.js';
import { validateRequirements } from '../domain/catalog.js';
import { IntakeError } from '../errors.js';

export function hashClarificationText(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function skipBatch(queue, batchId, reason) {
  return queue.markBatchSkipped(batchId, { reason });
}

export function enqueueDraft(queue, batchId, draft) {
  return queue.enqueueTaskFromBatch(batchId, draft, { validator: validateRequirements });
}

function sameText(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Отправляет уточнение ровно один раз.
 *
 * Намерение сохраняется в SQLite до ввода текста. При известной ошибке до клика
 * оно отменяется; при неопределённом исходе помечается unknown и диалог
 * останавливается. Повторный вызов сначала ищет уже отправленный текст в DOM и
 * только фиксирует найденный id, но никогда не отправляет дубль.
 */
export async function clarifyBatch({
  queue,
  adapter,
  batchId,
  fields,
  context = {},
  replaceDeleted = false,
}) {
  if (typeof replaceDeleted !== 'boolean') {
    throw new IntakeError('INVALID_ARGUMENT', 'replaceDeleted должен быть boolean', {
      field: 'replaceDeleted',
    });
  }
  let batch = queue.getBatch(batchId);
  if (!batch) {
    throw new IntakeError('NOT_FOUND', 'Пакет не найден', { batchId });
  }
  if (batch.status === 'clarification_sent') {
    const clarificationId = batch.outcome?.clarificationId;
    const clarification = clarificationId ? queue.getClarification(clarificationId) : null;
    if (clarification && clarification.status === 'sent') {
      // Обычный повтор идемпотентен. Переоткрытие и повторная отправка возможны
      // только по явному флагу и только после проверки, что старого текста в
      // диалоге уже нет.
      if (!replaceDeleted) return { recovered: true, clarification, batch };
    }
  }
  if (batch.status !== 'pending' && batch.status !== 'clarifying') {
    if (batch.status !== 'clarification_sent' || !replaceDeleted) {
      throw new IntakeError('INVALID_STATE', 'Пакет уже закрыт и не ожидает уточнения', {
        batchId,
        status: batch.status,
      });
    }
  }

  // Сначала проверяем доменные поля: не создаём намерение для заведомо
  // некорректного запроса (например, dimensions без известного типа ПО).
  const built = buildClarification(fields, context);
  const textHash = hashClarificationText(built.text);
  let active = null;
  let oldClarification = null;

  if (batch.status === 'clarifying') {
    active = queue.getActiveClarificationForBatch(batchId);
    if (!active) {
      throw new IntakeError('CLARIFY_UNKNOWN', 'Пакет ожидает уточнения, но намерение не найдено', {
        batchId,
      });
    }
    if (active.textHash !== textHash || !sameText(active.fields, built.fields)) {
      throw new IntakeError('CLARIFY_EXISTS', 'У пакета уже есть другое активное уточнение', {
        batchId,
        clarificationId: active.id,
      });
    }
  } else if (batch.status === 'clarification_sent') {
    oldClarification = queue.getClarification(batch.outcome?.clarificationId);
    if (
      !oldClarification ||
      oldClarification.status !== 'sent' ||
      oldClarification.batchId !== batchId
    ) {
      throw new IntakeError('INVALID_STATE', 'У пакета нет сохранённого отправленного уточнения', {
        batchId,
      });
    }
  }

  // Открытие диалога не меняет БД. Если оно не удалось, новое намерение ещё не
  // создано, а существующее остаётся в прежнем состоянии для повторной попытки.
  await adapter.openDialog(batch.dialogId);

  if (batch.status === 'clarification_sent') {
    const oldStillPresent = await adapter.findSentClarification({
      dialogId: batch.dialogId,
      expectedLastIncomingId: batch.lastTriggerMessageId,
      text: oldClarification.text,
    });
    if (oldStillPresent) {
      if (!oldStillPresent.sentMessageId) {
        throw new IntakeError(
          'CLARIFY_UNKNOWN',
          'Не удалось подтвердить, удалено ли прежнее уточнение; повторная отправка запрещена',
          { batchId, clarificationId: oldClarification.id },
        );
      }
      return { recovered: true, clarification: oldClarification, batch };
    }
    // Адаптер подтвердил, что прежнего исходящего текста после триггера нет.
    // Только теперь снимаем защиту от дубля и создаём новое намерение.
    batch = queue.reopenClarificationBatch(batchId);
  }

  if (active) {
    const found = await adapter.findSentClarification({
      dialogId: batch.dialogId,
      expectedLastIncomingId: batch.lastTriggerMessageId,
      text: active.text,
    });
    if (found && found.sentMessageId) {
      const completed = queue.completeClarification(active.id, {
        sentMessageId: String(found.sentMessageId),
      });
      return { recovered: true, ...completed };
    }
    if (active.status === 'sending') queue.markClarificationUnknown(active.id);
    throw new IntakeError(
      'CLARIFY_UNKNOWN',
      'Отправленное уточнение не найдено в диалоге; автоматическая повторная отправка запрещена',
      { batchId, clarificationId: active.id, status: 'unknown' },
    );
  }

  const { clarification: intent } = queue.createClarificationIntent({
    batchId,
    fields: built.fields,
    text: built.text,
    textHash,
  });

  let sent;
  try {
    sent = await adapter.sendClarification({
      dialogId: batch.dialogId,
      expectedLastIncomingId: batch.lastTriggerMessageId,
      text: intent.text,
    });
  } catch (error) {
    if (error?.details?.phase === 'before_click') {
      // Текст ещё не уходил в чат: возвращаем пакет в pending, чтобы оператор
      // мог освободить черновик и повторить попытку.
      queue.abortClarification(intent.id);
      throw error;
    }
    // Всё, что произошло после клика (или неизвестно на какой фазе), считается
    // неопределённым: нельзя исключать, что сообщение уже видно менеджеру.
    queue.markClarificationUnknown(intent.id);
    throw new IntakeError(
      'CLARIFY_UNKNOWN',
      'Результат отправки не подтверждён; автоматическая повторная отправка запрещена',
      {
        batchId,
        clarificationId: intent.id,
        status: 'unknown',
        reason: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
      },
    );
  }

  // Сообщение уже подтверждено в DOM. Если запись в SQLite не удастся, намерение
  // останется sending; следующий вызов найдёт отправленный текст и завершит его.
  const completed = queue.completeClarification(intent.id, {
    sentMessageId: String(sent.sentMessageId),
  });
  return { recovered: false, ...completed };
}
