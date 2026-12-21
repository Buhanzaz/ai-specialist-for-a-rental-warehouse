import {
  TYPE_CODES,
  FINISHES,
  CATEGORIES,
  PO_DIMENSIONS,
  normalizeType,
} from './catalog.js';

export const CLARIFICATION_FIELDS = Object.freeze([
  'type',
  'finish',
  'category',
  'quantity',
  'dimensions',
]);

export class DomainValidationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'DomainValidationError';
    this.code = 'INVALID_CLARIFICATION';
    if (details !== undefined) this.details = details;
  }
}

const HEADER = 'Подскажите, пожалуйста, чтобы корректно составить задание:';
const INVALID_FIELDS_MESSAGE = 'Параметр fields должен быть непустым массивом полей из CLARIFICATION_FIELDS.';
const INVALID_DIMENSIONS_MESSAGE = 'Поле dimensions допустимо только при уже известном типе ПО.';

function formatChoices(values) {
  return `${values.slice(0, -1).join(', ')} или ${values.at(-1)}`;
}

const FIELD_LINES = Object.freeze({
  type: `— тип бытовки: ${formatChoices(TYPE_CODES)};`,
  finish: `— отделка: ${formatChoices(FINISHES)};`,
  category: `— категория/качество: ${formatChoices(CATEGORIES)};`,
  quantity: '— количество бытовок (число);',
  dimensions: `— габариты поста охраны (ПО): ${PO_DIMENSIONS.join('; ')}.`,
});

export function buildClarification(fields, context = {}) {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new DomainValidationError(INVALID_FIELDS_MESSAGE);
  }

  const requested = new Set();
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (typeof field !== 'string' || !CLARIFICATION_FIELDS.includes(field)) {
      throw new DomainValidationError(INVALID_FIELDS_MESSAGE);
    }
    requested.add(field);
  }

  if (requested.has('dimensions') && normalizeType(context?.type) !== 'ПО') {
    throw new DomainValidationError(INVALID_DIMENSIONS_MESSAGE);
  }

  const selected = CLARIFICATION_FIELDS.filter((field) => requested.has(field));
  const lines = selected.map((field) => FIELD_LINES[field]);
  const lastIndex = lines.length - 1;
  lines[lastIndex] = lines[lastIndex].replace(/;$/, '.');

  return {
    fields: selected,
    text: [HEADER, ...lines].join('\n'),
    templateVersion: 1,
  };
}
