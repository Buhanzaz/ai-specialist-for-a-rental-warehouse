/**
 * Машиночитаемый итог работы субагента. Обычный текст «не смог» больше не
 * считается успешно выполненной задачей: воркер обязан вызвать встроенный
 * structured_output с outcome=completed только после реального выполнения.
 */
export const TASK_RESULT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    outcome: {
      type: 'string',
      enum: ['completed', 'blocked'],
      description: 'completed — задача реально выполнена; blocked — выполнить не удалось.',
    },
    summary: {
      type: 'string',
      description: 'Краткий итог: что фактически проверено/сделано или чего не хватает.',
    },
    performedActions: {
      type: 'array',
      items: { type: 'string' },
      description: 'Фактически выполненные действия; для blocked может быть пустым.',
    },
    reply: {
      type: 'string',
      description:
        'Готовый ответ клиенту в исходный чат: кратко, вежливо, только подтверждённые факты; без технических отчётов, внутренних путей, имён инструментов и обещаний брони.',
    },
  },
  required: ['outcome', 'summary', 'performedActions', 'reply'],
  additionalProperties: false,
});

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Проверяет итог, включая stopReason и структурированный отчёт. Возвращает
 * аргументы для store.finishDispatch; сырой текст сохраняется только для
 * аудита и никогда сам по себе не делает задачу completed.
 */
export function classifySubagentResult(result) {
  const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'error';
  const rawText =
    Array.isArray(result?.output)
      ? result.output
          .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
          .trim()
      : '';
  const diagnostic =
    typeof result?.diagnostic === 'string' && result.diagnostic.trim()
      ? result.diagnostic.trim()
      : undefined;

  if (stopReason !== 'completed') {
    return {
      status: 'failed',
      errorCode:
        stopReason === 'aborted'
          ? 'DISPATCH_CANCELLED'
          : `SUBAGENT_${stopReason.toUpperCase().replaceAll('-', '_')}`,
      errorMessage:
        diagnostic ??
        (stopReason === 'max-tokens'
          ? 'субагент исчерпал лимит токенов до завершения отчёта'
          : `субагент завершился со статусом ${stopReason}`),
      resultText: rawText || null,
      resultJson: { stopReason, ...(diagnostic ? { diagnostic } : {}) },
    };
  }

  const structured = result?.structured;
  if (structured === null || typeof structured !== 'object' || Array.isArray(structured)) {
    return {
      status: 'failed',
      errorCode: 'MISSING_STRUCTURED_RESULT',
      errorMessage: 'субагент не передал обязательный структурированный итог',
      resultText: rawText || null,
      resultJson: { stopReason, structured: null },
    };
  }

  const outcome = structured.outcome;
  const summary = typeof structured.summary === 'string' ? structured.summary.trim() : '';
  const reply = typeof structured.reply === 'string' ? structured.reply.trim() : '';
  const actionsValid =
    Array.isArray(structured.performedActions) &&
    structured.performedActions.every((item) => typeof item === 'string');
  if (
    (outcome !== 'completed' && outcome !== 'blocked') ||
    !summary ||
    !actionsValid ||
    !reply ||
    [...reply].length > 8000
  ) {
    return {
      status: 'failed',
      errorCode: 'INVALID_STRUCTURED_RESULT',
      errorMessage: 'структурированный итог субагента не соответствует контракту',
      resultText: rawText || null,
      resultJson: { stopReason, structured },
    };
  }

  if (outcome === 'blocked') {
    return {
      status: 'failed',
      errorCode: 'TASK_BLOCKED',
      errorMessage: summary,
      resultText: summary,
      resultJson: { stopReason, structured },
      reply,
    };
  }

  return {
    status: 'completed',
    resultText: summary,
    resultJson: { stopReason, structured },
    reply,
  };
}
