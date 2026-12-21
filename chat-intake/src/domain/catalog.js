export const TYPES = Object.freeze({
  'БК-1': Object.freeze({ hasVestibule: false, replacements: Object.freeze([]) }),
  'БК-2': Object.freeze({ hasVestibule: true, replacements: Object.freeze(['БК-3']) }),
  'БК-3': Object.freeze({ hasVestibule: true, replacements: Object.freeze(['БК-2']) }),
  'БК-4': Object.freeze({ hasVestibule: true, replacements: Object.freeze(['БК-5', 'БК-6']) }),
  'БК-5': Object.freeze({ hasVestibule: true, replacements: Object.freeze(['БК-4', 'БК-6']) }),
  'БК-6': Object.freeze({ hasVestibule: true, replacements: Object.freeze(['БК-4', 'БК-5']) }),
  'БК-Сантехника': Object.freeze({ hasVestibule: false, replacements: Object.freeze([]) }),
  'МЗ-1/2': Object.freeze({ hasVestibule: false, replacements: Object.freeze([]) }),
  'МЗ-2/2': Object.freeze({ hasVestibule: false, replacements: Object.freeze([]) }),
  'ПО': Object.freeze({ hasVestibule: false, replacements: Object.freeze([]) }),
});

export const TYPE_CODES = Object.freeze(Object.keys(TYPES));

export const FINISHES = Object.freeze([
  'Вагонка',
  'ДВП',
  'ЛДСП',
  'ОСБ',
  'ПВХ',
  'Профлист',
  'СМЛО',
  '(пусто)',
]);

export const CATEGORIES = Object.freeze([
  'Обычная',
  'ИТР',
  'Офис',
  'Новая',
  'Пиротехника',
]);

export const PO_DIMENSIONS = Object.freeze([
  '1,5*1,5',
  '2,4*2,4',
  '2*2',
  '2*2*2,4',
  '3*2,4*2,4',
  '3*2*2,4',
  '4*2,4*2,4',
]);

export const ANY_TYPE = 'любой';
export const ANY_FINISH = 'любая';
export const ANY_CATEGORY = 'любая';
export const NOT_REQUIRED = 'не требуется';

export const SELECTION_POLICY = Object.freeze({
  multipleOptions: true,
  priority: Object.freeze(['category', 'finish', 'type']),
  families: Object.freeze([
    Object.freeze(['БК-1', 'БК-2', 'БК-3']),
    Object.freeze(['БК-4', 'БК-5', 'БК-6']),
  ]),
  crossFamilyReplacementsAllowed: false,
  replacementsOnlyFromCatalog: true,
  noReplacementsFor: Object.freeze(['БК-1']),
});

const FINISH_VALUES = Object.freeze([...FINISHES, ANY_FINISH, NOT_REQUIRED]);
const CATEGORY_VALUES = Object.freeze([...CATEGORIES, ANY_CATEGORY, NOT_REQUIRED]);

function normalizeFromList(value, allowedValues) {
  if (typeof value !== 'string') return null;

  const candidate = value.trim().toLowerCase();
  if (candidate.length === 0) return null;

  return allowedValues.find((allowed) => allowed.toLowerCase() === candidate) ?? null;
}

export function normalizeType(value) {
  const canonical = normalizeFromList(value, TYPE_CODES);
  if (canonical !== null) return canonical;

  const special = normalizeFromList(value, [ANY_TYPE]);
  if (special !== null) return special;
  if (typeof value !== 'string') return null;

  const compact = value.trim().toLowerCase();
  const bk = /^бк[\s-]*([1-6])$/u.exec(compact);
  if (bk !== null) return `БК-${bk[1]}`;

  if (/^бк[\s-]*сантехника$/u.test(compact)) return 'БК-Сантехника';

  const mz = /^мз[\s-]*([12])\s*\/\s*2$/u.exec(compact);
  if (mz !== null) return `МЗ-${mz[1]}/2`;

  return null;
}

export function normalizeFinish(value) {
  return normalizeFromList(value, FINISH_VALUES);
}

export function normalizeCategory(value) {
  return normalizeFromList(value, CATEGORY_VALUES);
}

export function normalizeDimension(value) {
  return normalizeFromList(value, PO_DIMENSIONS);
}

export function replacementsFor(type) {
  if (typeof type !== 'string' || !Object.hasOwn(TYPES, type)) return [];
  return [...TYPES[type].replacements];
}

const REQUIREMENT_KEYS = new Set(['items', 'notes']);
const ITEM_KEYS = new Set(['type', 'quantity', 'finish', 'category', 'dimensions']);
const ALLOWED_TYPES = new Set([...TYPE_CODES, ANY_TYPE]);
const ALLOWED_FINISHES = new Set([...FINISHES, ANY_FINISH, NOT_REQUIRED]);
const ALLOWED_CATEGORIES = new Set([...CATEGORIES, ANY_CATEGORY, NOT_REQUIRED]);
const ALLOWED_DIMENSIONS = new Set(PO_DIMENSIONS);
const ALTERNATIVE_TYPES = new Set(TYPE_CODES);
const ALTERNATIVE_FINISHES = new Set(FINISHES);
const ALTERNATIVE_CATEGORIES = new Set(CATEGORIES);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(object, key) {
  return !Object.hasOwn(object, key) || object[key] === undefined;
}

// В требованиях можно явно перечислить несколько допустимых вариантов
// («ЛДСП или ОСБ»). Это именно выбор из канонического справочника, а не
// отсутствие данных: спецзначения «любая/любой/не требуется» в такой список
// не входят, повторы запрещены, входной массив не изменяется.
function isValidExplicitAlternatives(value, allowedValues) {
  if (!Array.isArray(value) || value.length === 0) return false;
  const seen = new Set();
  for (const alternative of value) {
    if (typeof alternative !== 'string') return false;
    if (!allowedValues.has(alternative) || seen.has(alternative)) return false;
    seen.add(alternative);
  }
  return true;
}

function isAllowedFieldValue(value, scalarValues, alternativeValues) {
  return scalarValues.has(value) || isValidExplicitAlternatives(value, alternativeValues);
}

function validateItem(item, index, errors) {
  const path = `items[${index}]`;
  if (!isRecord(item)) {
    errors.push(`${path}: ожидается объект позиции.`);
    return;
  }

  for (const key of Object.keys(item)) {
    if (!ITEM_KEYS.has(key)) errors.push(`${path}.${key}: неизвестное поле.`);
  }

  const type = item.type;
  if (isMissing(item, 'type')) {
    errors.push(`${path}.type: обязательное поле.`);
  } else if (!isAllowedFieldValue(type, ALLOWED_TYPES, ALTERNATIVE_TYPES)) {
    errors.push(`${path}.type: ожидается канонический код типа или «любой».`);
  }

  const quantity = item.quantity;
  if (isMissing(item, 'quantity')) {
    errors.push(`${path}.quantity: обязательное поле.`);
  } else if (
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 1000
  ) {
    errors.push(`${path}.quantity: ожидается целое число от 1 до 1000.`);
  }

  const finish = item.finish;
  if (isMissing(item, 'finish')) {
    errors.push(`${path}.finish: обязательное поле.`);
  } else if (!isAllowedFieldValue(finish, ALLOWED_FINISHES, ALTERNATIVE_FINISHES)) {
    errors.push(`${path}.finish: ожидается значение из списка отделки, «любая» или «не требуется».`);
  }

  const category = item.category;
  if (isMissing(item, 'category')) {
    errors.push(`${path}.category: обязательное поле.`);
  } else if (!isAllowedFieldValue(category, ALLOWED_CATEGORIES, ALTERNATIVE_CATEGORIES)) {
    errors.push(`${path}.category: ожидается значение из списка категорий, «любая» или «не требуется».`);
  }

  const dimensions = item.dimensions;
  const dimensionsMissing = isMissing(item, 'dimensions');
  const typeIncludesPo = type === 'ПО' || (Array.isArray(type) && type.includes('ПО'));
  if (typeIncludesPo) {
    if (dimensionsMissing || dimensions === null) {
      errors.push(`${path}.dimensions: обязательное поле для типа ПО.`);
    } else if (typeof dimensions !== 'string' || !ALLOWED_DIMENSIONS.has(dimensions)) {
      errors.push(`${path}.dimensions: ожидается значение из списка габаритов ПО.`);
    }
  } else if (!dimensionsMissing && dimensions !== null) {
    errors.push(`${path}.dimensions: допустим только для типа ПО.`);
  }
}

export function validateRequirements(requirements) {
  if (!isRecord(requirements)) {
    return ['requirements: ожидается объект с полями items и notes.'];
  }

  const errors = [];
  for (const key of Object.keys(requirements)) {
    if (!REQUIREMENT_KEYS.has(key)) errors.push(`requirements.${key}: неизвестное поле.`);
  }

  if (isMissing(requirements, 'items')) {
    errors.push('requirements.items: обязательное поле — массив от 1 до 20 позиций.');
  } else if (!Array.isArray(requirements.items)) {
    errors.push('requirements.items: ожидается массив от 1 до 20 позиций.');
  } else {
    const { items } = requirements;
    if (items.length < 1 || items.length > 20) {
      errors.push('requirements.items: ожидается от 1 до 20 позиций.');
    }
    for (let index = 0; index < items.length; index += 1) {
      validateItem(items[index], index, errors);
    }
  }

  if (!isMissing(requirements, 'notes')) {
    const { notes } = requirements;
    if (!Array.isArray(notes)) {
      errors.push('requirements.notes: ожидается массив до 50 непустых строк длиной до 500 символов.');
    } else {
      if (notes.length > 50) {
        errors.push('requirements.notes: ожидается не более 50 строк.');
      }
      for (let index = 0; index < notes.length; index += 1) {
        const note = notes[index];
        if (typeof note !== 'string' || note.trim().length === 0 || note.length > 500) {
          errors.push(`requirements.notes[${index}]: ожидается непустая строка длиной до 500 символов.`);
        }
      }
    }
  }

  return errors;
}
