import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TYPES,
  TYPE_CODES,
  FINISHES,
  CATEGORIES,
  PO_DIMENSIONS,
  ANY_TYPE,
  ANY_FINISH,
  ANY_CATEGORY,
  NOT_REQUIRED,
  SELECTION_POLICY,
  normalizeType,
  normalizeFinish,
  normalizeCategory,
  normalizeDimension,
  replacementsFor,
  validateRequirements,
} from '../../src/domain/catalog.js';

test('справочник типов содержит ровно 10 канонических кодов в заданном порядке', () => {
  assert.deepEqual(TYPE_CODES, [
    'БК-1',
    'БК-2',
    'БК-3',
    'БК-4',
    'БК-5',
    'БК-6',
    'БК-Сантехника',
    'МЗ-1/2',
    'МЗ-2/2',
    'ПО',
  ]);
  assert.deepEqual(Object.keys(TYPES), TYPE_CODES);
});

test('каждый тип содержит точные признаки тамбура и допустимых замен', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(TYPES).map(([code, definition]) => [code, definition])),
    {
      'БК-1': { hasVestibule: false, replacements: [] },
      'БК-2': { hasVestibule: true, replacements: ['БК-3'] },
      'БК-3': { hasVestibule: true, replacements: ['БК-2'] },
      'БК-4': { hasVestibule: true, replacements: ['БК-5', 'БК-6'] },
      'БК-5': { hasVestibule: true, replacements: ['БК-4', 'БК-6'] },
      'БК-6': { hasVestibule: true, replacements: ['БК-4', 'БК-5'] },
      'БК-Сантехника': { hasVestibule: false, replacements: [] },
      'МЗ-1/2': { hasVestibule: false, replacements: [] },
      'МЗ-2/2': { hasVestibule: false, replacements: [] },
      'ПО': { hasVestibule: false, replacements: [] },
    },
  );
});

test('справочник типов, его записи и списки замен заморожены', () => {
  assert.equal(Object.isFrozen(TYPES), true);
  for (const code of TYPE_CODES) {
    assert.equal(Object.isFrozen(TYPES[code]), true, `${code}: запись должна быть заморожена`);
    assert.equal(
      Object.isFrozen(TYPES[code].replacements),
      true,
      `${code}: замены должны быть заморожены`,
    );
  }

  assert.throws(() => {
    TYPES['БК-1'].hasVestibule = true;
  }, TypeError);
  assert.throws(() => {
    TYPES['БК-2'].replacements.push('БК-4');
  }, TypeError);
  assert.throws(() => {
    TYPES['БК-7'] = { hasVestibule: true, replacements: [] };
  }, TypeError);
});

test('списки отделки, категорий и габаритов ПО точные и замороженные', () => {
  assert.deepEqual(FINISHES, [
    'Вагонка',
    'ДВП',
    'ЛДСП',
    'ОСБ',
    'ПВХ',
    'Профлист',
    'СМЛО',
    '(пусто)',
  ]);
  assert.deepEqual(CATEGORIES, ['Обычная', 'ИТР', 'Офис', 'Новая', 'Пиротехника']);
  assert.deepEqual(PO_DIMENSIONS, [
    '1,5*1,5',
    '2,4*2,4',
    '2*2',
    '2*2*2,4',
    '3*2,4*2,4',
    '3*2*2,4',
    '4*2,4*2,4',
  ]);
  for (const values of [FINISHES, CATEGORIES, PO_DIMENSIONS]) {
    assert.equal(Object.isFrozen(values), true);
  }
});

test('специальные значения и политика будущего подбора зафиксированы точно', () => {
  assert.equal(ANY_TYPE, 'любой');
  assert.equal(ANY_FINISH, 'любая');
  assert.equal(ANY_CATEGORY, 'любая');
  assert.equal(NOT_REQUIRED, 'не требуется');

  assert.deepEqual(SELECTION_POLICY, {
    multipleOptions: true,
    priority: ['category', 'finish', 'type'],
    families: [
      ['БК-1', 'БК-2', 'БК-3'],
      ['БК-4', 'БК-5', 'БК-6'],
    ],
    crossFamilyReplacementsAllowed: false,
    replacementsOnlyFromCatalog: true,
    noReplacementsFor: ['БК-1'],
  });
  assert.equal(Object.isFrozen(SELECTION_POLICY), true);
  assert.equal(Object.isFrozen(SELECTION_POLICY.priority), true);
  assert.equal(Object.isFrozen(SELECTION_POLICY.families), true);
  for (const family of SELECTION_POLICY.families) {
    assert.equal(Object.isFrozen(family), true);
  }
  assert.equal(Object.isFrozen(SELECTION_POLICY.noReplacementsFor), true);
});

test('replacementsFor возвращает копию замен для каждого канонического типа', () => {
  const expected = {
    'БК-1': [],
    'БК-2': ['БК-3'],
    'БК-3': ['БК-2'],
    'БК-4': ['БК-5', 'БК-6'],
    'БК-5': ['БК-4', 'БК-6'],
    'БК-6': ['БК-4', 'БК-5'],
    'БК-Сантехника': [],
    'МЗ-1/2': [],
    'МЗ-2/2': [],
    'ПО': [],
  };

  for (const [code, replacements] of Object.entries(expected)) {
    const copy = replacementsFor(code);
    assert.deepEqual(copy, replacements, code);
    assert.notEqual(copy, TYPES[code].replacements, `${code}: должна вернуться копия массива`);
    if (copy.length > 0) {
      copy.push('БК-1');
      copy[0] = 'испорчено';
    }
    assert.deepEqual(
      TYPES[code].replacements,
      replacements,
      `${code}: изменение результата не должно менять справочник`,
    );
    assert.deepEqual(replacementsFor(code), replacements, `${code}: повторный вызов`);
  }
});

test('замены не выходят за семейство, не содержат себя и ведут только в известные типы', () => {
  const family123 = ['БК-1', 'БК-2', 'БК-3'];
  const family456 = ['БК-4', 'БК-5', 'БК-6'];

  for (const from of family123) {
    for (const to of family456) {
      assert.equal(replacementsFor(from).includes(to), false, `${from} не заменяется на ${to}`);
      assert.equal(replacementsFor(to).includes(from), false, `${to} не заменяется на ${from}`);
    }
  }

  assert.deepEqual(replacementsFor('БК-1'), []);
  for (const code of ['БК-1', 'БК-Сантехника', 'МЗ-1/2', 'МЗ-2/2', 'ПО']) {
    assert.deepEqual(replacementsFor(code), [], `${code}: замен быть не должно`);
  }

  for (const code of TYPE_CODES) {
    assert.equal(replacementsFor(code).includes(code), false, `${code}: замена на себя запрещена`);
    for (const replacement of replacementsFor(code)) {
      assert.ok(TYPE_CODES.includes(replacement), `${code}: неизвестная замена ${replacement}`);
    }
  }
});

test('replacementsFor не угадывает тип и возвращает пустой массив для неизвестного входа', () => {
  const unknownValues = [
    'БК-7',
    'БК-0',
    'МЗ-1',
    'бк 2',
    'бк-2',
    'по',
    '',
    '  БК-2  ',
    'toString',
    '__proto__',
    null,
    undefined,
    42,
    {},
    ['БК-2'],
  ];

  for (const value of unknownValues) {
    assert.deepEqual(replacementsFor(value), [], `ожидался пустой массив для ${String(value)}`);
  }
});

test('normalizeType распознаёт канонические коды, разумные варианты и спецзначения', () => {
  const cases = [
    ['БК-1', 'БК-1'],
    ['  бк-1  ', 'БК-1'],
    ['БК-2', 'БК-2'],
    ['  БК-2  ', 'БК-2'],
    ['БК2', 'БК-2'],
    ['бк 2', 'БК-2'],
    ['\tБК - 2\n', 'БК-2'],
    ['бк3', 'БК-3'],
    ['БК-4', 'БК-4'],
    ['БК4', 'БК-4'],
    ['бк 5', 'БК-5'],
    ['БК-6', 'БК-6'],
    ['БК6', 'БК-6'],
    ['БК-Сантехника', 'БК-Сантехника'],
    ['  бк-сантехника  ', 'БК-Сантехника'],
    ['БК Сантехника', 'БК-Сантехника'],
    ['бк сантехника', 'БК-Сантехника'],
    ['МЗ-1/2', 'МЗ-1/2'],
    ['мз-1/2', 'МЗ-1/2'],
    ['МЗ 1/2', 'МЗ-1/2'],
    ['  мз 1/2  ', 'МЗ-1/2'],
    ['мз1/2', 'МЗ-1/2'],
    ['МЗ-1 / 2', 'МЗ-1/2'],
    ['МЗ-2/2', 'МЗ-2/2'],
    ['мз 2/2', 'МЗ-2/2'],
    ['мз2/2', 'МЗ-2/2'],
    ['ПО', 'ПО'],
    ['по', 'ПО'],
    ['  По  ', 'ПО'],
    ['любой', ANY_TYPE],
    ['ЛЮБОЙ', ANY_TYPE],
    ['  любой  ', ANY_TYPE],
  ];

  for (const [input, expected] of cases) {
    assert.equal(normalizeType(input), expected, JSON.stringify(input));
  }
});

test('normalizeType возвращает null для нераспознанных и нестроковых значений', () => {
  const invalidValues = [
    undefined,
    null,
    0,
    42,
    true,
    {},
    [],
    ['БК-2'],
    new String('БК-2'),
    '',
    '   ',
    'БК',
    'БК-0',
    'БК-7',
    'БК-02',
    'бк 7',
    'БК--',
    'БК-Сантехника-2',
    'сантехника',
    'МЗ',
    'МЗ 1',
    'МЗ-1/',
    'МЗ 3/2',
    'МЗ 1/3',
    'МЗ 2',
    'МЗ-12/2',
    'МЗ 1/2/2',
    'ПО2',
    'пост',
    'ПО-1',
    'любая',
    'любое',
    'любой!',
    NOT_REQUIRED,
    'НЕ ТРЕБУЕТСЯ',
    '  не требуется  ',
    'не требуется!',
    'нет',
    'не нужно',
  ];

  for (const value of invalidValues) {
    assert.equal(normalizeType(value), null, `ожидался null для ${String(value)}`);
  }
});

test('normalizeFinish распознаёт отделку и допустимые спецзначения без учёта регистра', () => {
  const cases = [
    ['Вагонка', 'Вагонка'],
    ['  вагонка  ', 'Вагонка'],
    ['ДВП', 'ДВП'],
    ['двп', 'ДВП'],
    ['ЛДСП', 'ЛДСП'],
    ['лдсп', 'ЛДСП'],
    ['ОСБ', 'ОСБ'],
    ['осб', 'ОСБ'],
    ['ПВХ', 'ПВХ'],
    ['пвх', 'ПВХ'],
    ['Профлист', 'Профлист'],
    ['профлист', 'Профлист'],
    ['СМЛО', 'СМЛО'],
    ['смло', 'СМЛО'],
    ['(пусто)', '(пусто)'],
    ['  (ПУСТО)  ', '(пусто)'],
    ['любая', ANY_FINISH],
    ['  ЛЮБАЯ  ', ANY_FINISH],
    ['не требуется', NOT_REQUIRED],
    ['НЕ ТРЕБУЕТСЯ', NOT_REQUIRED],
    ['  не требуется  ', NOT_REQUIRED],
  ];

  for (const [input, expected] of cases) {
    assert.equal(normalizeFinish(input), expected, JSON.stringify(input));
  }
});

test('normalizeFinish возвращает null для нераспознанных и нестроковых значений', () => {
  const invalidValues = [
    undefined,
    null,
    1,
    {},
    [],
    new String('Вагонка'),
    '',
    '   ',
    'вагонка2',
    'вагонка дерево',
    'дсп',
    'пусто',
    '(пусто',
    'пусто)',
    'любой',
    'любое',
    'любая отделка',
    'не требуется.',
    'нет',
    'не нужно',
  ];

  for (const value of invalidValues) {
    assert.equal(normalizeFinish(value), null, `ожидался null для ${String(value)}`);
  }
});

test('normalizeCategory распознаёт категории и допустимые спецзначения без учёта регистра', () => {
  const cases = [
    ['Обычная', 'Обычная'],
    ['обычная', 'Обычная'],
    ['  ОБЫЧНАЯ  ', 'Обычная'],
    ['ИТР', 'ИТР'],
    ['итр', 'ИТР'],
    ['Офис', 'Офис'],
    ['офис', 'Офис'],
    ['Новая', 'Новая'],
    ['новая', 'Новая'],
    ['Пиротехника', 'Пиротехника'],
    ['пиротехника', 'Пиротехника'],
    ['любая', ANY_CATEGORY],
    ['  ЛЮБАЯ  ', ANY_CATEGORY],
    ['не требуется', NOT_REQUIRED],
    ['НЕ ТРЕБУЕТСЯ', NOT_REQUIRED],
    ['  не требуется  ', NOT_REQUIRED],
  ];

  for (const [input, expected] of cases) {
    assert.equal(normalizeCategory(input), expected, JSON.stringify(input));
  }
});

test('normalizeCategory возвращает null для нераспознанных и нестроковых значений', () => {
  const invalidValues = [
    undefined,
    null,
    42,
    {},
    [],
    new String('Офис'),
    '',
    '   ',
    'любой',
    'любое',
    'эконом',
    'обычное',
    'итр2',
    'офисная',
    'нова',
    'пиро',
    '(пусто)',
    'пусто',
    'не требуется.',
    'нет',
    'не нужно',
  ];

  for (const value of invalidValues) {
    assert.equal(normalizeCategory(value), null, `ожидался null для ${String(value)}`);
  }
});

test('normalizeDimension распознаёт только канонические габариты ПО с обрезкой внешних пробелов', () => {
  const cases = [
    ['1,5*1,5', '1,5*1,5'],
    ['  1,5*1,5  ', '1,5*1,5'],
    ['2,4*2,4', '2,4*2,4'],
    ['2*2', '2*2'],
    ['\t2*2\n', '2*2'],
    ['2*2*2,4', '2*2*2,4'],
    ['3*2,4*2,4', '3*2,4*2,4'],
    ['3*2*2,4', '3*2*2,4'],
    ['4*2,4*2,4', '4*2,4*2,4'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(normalizeDimension(input), expected, JSON.stringify(input));
  }
});

test('normalizeDimension не угадывает форматы и не принимает спецзначения', () => {
  const invalidValues = [
    undefined,
    null,
    22,
    {},
    [],
    new String('2*2'),
    '',
    '   ',
    '1.5*1.5',
    '1,5 x 1,5',
    '1,5х1,5',
    '2,4 * 2,4',
    '2 * 2',
    '2х2',
    '2*2*',
    '5*5',
    '1,5*1,5;',
    'любой',
    'любая',
    'не требуется',
  ];

  for (const value of invalidValues) {
    assert.equal(normalizeDimension(value), null, `ожидался null для ${String(value)}`);
  }
});

function validItem(overrides = {}) {
  return {
    type: 'БК-2',
    quantity: 2,
    finish: 'Вагонка',
    category: 'Обычная',
    ...overrides,
  };
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

test('validateRequirements принимает минимальные требования для каждого типа', () => {
  const codes = [
    'БК-1',
    'БК-2',
    'БК-3',
    'БК-4',
    'БК-5',
    'БК-6',
    'БК-Сантехника',
    'МЗ-1/2',
    'МЗ-2/2',
  ];

  for (const type of codes) {
    assert.deepEqual(
      validateRequirements({ items: [{ type, quantity: 1, finish: 'Вагонка', category: 'Обычная' }] }),
      [],
      type,
    );
  }

  assert.deepEqual(
    validateRequirements({
      items: [{ type: 'ПО', quantity: 1000, finish: '(пусто)', category: 'Пиротехника', dimensions: '4*2,4*2,4' }],
    }),
    [],
  );
});

test('validateRequirements принимает все канонические отделки и категории, а также спецзначения', () => {
  const finishes = [
    'Вагонка',
    'ДВП',
    'ЛДСП',
    'ОСБ',
    'ПВХ',
    'Профлист',
    'СМЛО',
    '(пусто)',
    'любая',
    'не требуется',
  ];
  const categories = ['Обычная', 'ИТР', 'Офис', 'Новая', 'Пиротехника', 'любая', 'не требуется'];

  for (const finish of finishes) {
    assert.deepEqual(validateRequirements({ items: [validItem({ finish })] }), [], finish);
  }
  for (const category of categories) {
    assert.deepEqual(validateRequirements({ items: [validItem({ category })] }), [], category);
  }
  assert.deepEqual(validateRequirements({ items: [validItem({ type: 'любой' })] }), []);
});

test('validateRequirements принимает все габариты ПО из справочника и только для ПО', () => {
  const dimensions = [
    '1,5*1,5',
    '2,4*2,4',
    '2*2',
    '2*2*2,4',
    '3*2,4*2,4',
    '3*2*2,4',
    '4*2,4*2,4',
  ];

  for (const value of dimensions) {
    assert.deepEqual(validateRequirements({ items: [validItem({ type: 'ПО', dimensions: value })] }), [], value);
  }

  const nonPoTypes = [
    'БК-1',
    'БК-2',
    'БК-3',
    'БК-4',
    'БК-5',
    'БК-6',
    'БК-Сантехника',
    'МЗ-1/2',
    'МЗ-2/2',
    'любой',
  ];
  for (const type of nonPoTypes) {
    assert.deepEqual(validateRequirements({ items: [validItem({ type, dimensions: null })] }), [], `${type}: null`);
    assert.deepEqual(
      validateRequirements({ items: [validItem({ type, dimensions: undefined })] }),
      [],
      `${type}: undefined`,
    );
  }
});

test('validateRequirements принимает допустимые границы количества, числа позиций и заметок', () => {
  assert.deepEqual(validateRequirements({ items: [validItem({ quantity: 1 })] }), []);
  assert.deepEqual(validateRequirements({ items: [validItem({ quantity: 1000 })] }), []);

  const twentyItems = Array.from({ length: 20 }, (_, index) => validItem({ quantity: index + 1 }));
  assert.deepEqual(validateRequirements({ items: twentyItems, notes: [] }), []);

  const fiftyNotes = Array.from({ length: 50 }, (_, index) => `Заметка ${index + 1}`);
  assert.deepEqual(validateRequirements({ items: [validItem()], notes: fiftyNotes }), []);
  assert.deepEqual(
    validateRequirements({ items: [validItem()], notes: ['а'.repeat(500), '  Заметка с пробелами  '] }),
    [],
  );
  assert.deepEqual(validateRequirements({ items: [validItem()], notes: undefined }), []);
});

test('validateRequirements отвергает не-объект верхнего уровня', () => {
  const expected = ['requirements: ожидается объект с полями items и notes.'];
  const invalidValues = [undefined, null, [], 'текст', 42, true, () => {}];

  for (const value of invalidValues) {
    assert.deepEqual(validateRequirements(value), expected, String(value));
  }
});

test('validateRequirements требует items и отвергает неизвестные поля верхнего уровня', () => {
  const missing = ['requirements.items: обязательное поле — массив от 1 до 20 позиций.'];
  assert.deepEqual(validateRequirements({}), missing);
  assert.deepEqual(validateRequirements({ notes: [] }), missing);
  assert.deepEqual(validateRequirements({ items: undefined }), missing);

  assert.deepEqual(validateRequirements({ items: [validItem()], status: 'new' }), [
    'requirements.status: неизвестное поле.',
  ]);
  assert.deepEqual(validateRequirements({ extra: true, items: [validItem()], notes: [''] }), [
    'requirements.extra: неизвестное поле.',
    'requirements.notes[0]: ожидается непустая строка длиной до 500 символов.',
  ]);
});

test('validateRequirements требует массив items от 1 до 20 позиций', () => {
  const notArray = ['requirements.items: ожидается массив от 1 до 20 позиций.'];
  for (const items of [null, 'items', 1, {}, true]) {
    assert.deepEqual(validateRequirements({ items }), notArray, String(items));
  }

  const wrongCount = ['requirements.items: ожидается от 1 до 20 позиций.'];
  assert.deepEqual(validateRequirements({ items: [] }), wrongCount);
  const twentyOneItems = Array.from({ length: 21 }, () => validItem());
  assert.deepEqual(validateRequirements({ items: twentyOneItems }), wrongCount);
});

test('validateRequirements проверяет форму каждой позиции и сообщает её индекс', () => {
  assert.deepEqual(validateRequirements({ items: [null] }), ['items[0]: ожидается объект позиции.']);
  assert.deepEqual(
    validateRequirements({ items: [validItem(), 'БК-2', [], 7, undefined] }),
    [
      'items[1]: ожидается объект позиции.',
      'items[2]: ожидается объект позиции.',
      'items[3]: ожидается объект позиции.',
      'items[4]: ожидается объект позиции.',
    ],
  );
});

test('validateRequirements отвергает неизвестные поля позиции', () => {
  assert.deepEqual(validateRequirements({ items: [validItem({ price: 100 })] }), [
    'items[0].price: неизвестное поле.',
  ]);
  assert.deepEqual(validateRequirements({ items: [validItem({ dimensionss: '2*2', discount: 5 })] }), [
    'items[0].dimensionss: неизвестное поле.',
    'items[0].discount: неизвестное поле.',
  ]);
});

test('validateRequirements требует type, quantity, finish и category в каждой позиции', () => {
  for (const field of ['type', 'quantity', 'finish', 'category']) {
    const missingField = validItem();
    delete missingField[field];
    const expected = [`items[0].${field}: обязательное поле.`];

    assert.deepEqual(validateRequirements({ items: [missingField] }), expected, `${field}: отсутствует`);
    assert.deepEqual(
      validateRequirements({ items: [validItem({ [field]: undefined })] }),
      expected,
      `${field}: undefined`,
    );
  }
});

test('validateRequirements требует строго канонический type или «любой»', () => {
  const invalidTypes = [
    '',
    ' БК-2 ',
    'бк-2',
    'БК2',
    'БК-7',
    'БК-Сантехника ',
    ' ПО ',
    'по',
    'не требуется',
    null,
    5,
    new String('БК-2'),
  ];

  for (const type of invalidTypes) {
    assert.deepEqual(validateRequirements({ items: [validItem({ type })] }), [
      'items[0].type: ожидается канонический код типа или «любой».',
    ], String(type));
  }
});

test('validateRequirements проверяет quantity как целое число от 1 до 1000', () => {
  const invalidQuantities = [0, -1, 1001, 1.5, -0, NaN, Infinity, -Infinity, '1', '2', '', null, true, false, [], {}, 1n];

  for (const quantity of invalidQuantities) {
    assert.deepEqual(validateRequirements({ items: [validItem({ quantity })] }), [
      'items[0].quantity: ожидается целое число от 1 до 1000.',
    ], String(quantity));
  }
});

test('validateRequirements проверяет finish строго по справочнику и допустимым спецзначениям', () => {
  const invalidFinishes = [
    '',
    'вагонка',
    'Вагонка ',
    ' Вагонка',
    'пусто',
    'любой',
    'любое',
    'любая ',
    'не требуется ',
    'нет',
    null,
    5,
  ];

  for (const finish of invalidFinishes) {
    assert.deepEqual(validateRequirements({ items: [validItem({ finish })] }), [
      'items[0].finish: ожидается значение из списка отделки, «любая» или «не требуется».',
    ], String(finish));
  }
});

test('validateRequirements проверяет category строго по справочнику и допустимым спецзначениям', () => {
  const invalidCategories = [
    '',
    'обычная',
    'Обычная ',
    'Обычное',
    'эконом',
    'любой',
    'любая ',
    'не требуется ',
    '(пусто)',
    null,
    5,
  ];

  for (const category of invalidCategories) {
    assert.deepEqual(validateRequirements({ items: [validItem({ category })] }), [
      'items[0].category: ожидается значение из списка категорий, «любая» или «не требуется».',
    ], String(category));
  }
});

test('validateRequirements требует габариты ПО из справочника', () => {
  const missingDimensions = ['items[0].dimensions: обязательное поле для типа ПО.'];
  const po = validItem({ type: 'ПО' });
  assert.deepEqual(validateRequirements({ items: [po] }), missingDimensions);
  assert.deepEqual(validateRequirements({ items: [{ ...po, dimensions: undefined }] }), missingDimensions);
  assert.deepEqual(validateRequirements({ items: [{ ...po, dimensions: null }] }), missingDimensions);

  const invalidDimensions = [
    '',
    ' 2*2 ',
    '2*2 ',
    '2.4*2.4',
    '2*2*',
    '5*5',
    'любой',
    'не требуется',
    22,
    ['2*2'],
  ];
  for (const dimensions of invalidDimensions) {
    assert.deepEqual(validateRequirements({ items: [validItem({ type: 'ПО', dimensions })] }), [
      'items[0].dimensions: ожидается значение из списка габаритов ПО.',
    ], String(dimensions));
  }
});

test('validateRequirements запрещает dimensions для не-ПО, кроме отсутствия или null', () => {
  const nonPoTypes = ['БК-1', 'БК-2', 'БК-Сантехника', 'МЗ-1/2', 'МЗ-2/2', 'любой'];
  const forbidden = ['items[0].dimensions: допустим только для типа ПО.'];

  for (const type of nonPoTypes) {
    assert.deepEqual(
      validateRequirements({ items: [validItem({ type, dimensions: '2*2' })] }),
      forbidden,
      type,
    );
  }
  for (const dimensions of ['', 0, false, 'любой']) {
    assert.deepEqual(
      validateRequirements({ items: [validItem({ type: 'БК-3', dimensions })] }),
      forbidden,
      String(dimensions),
    );
  }
});

test('validateRequirements проверяет notes как массив до 50 непустых строк длиной до 500', () => {
  const containerError = ['requirements.notes: ожидается массив до 50 непустых строк длиной до 500 символов.'];
  for (const notes of [null, 'текст', {}, 42, true]) {
    assert.deepEqual(validateRequirements({ items: [validItem()], notes }), containerError, String(notes));
  }

  const tooMany = Array.from({ length: 51 }, (_, index) => `Заметка ${index + 1}`);
  assert.deepEqual(validateRequirements({ items: [validItem()], notes: tooMany }), [
    'requirements.notes: ожидается не более 50 строк.',
  ]);

  const invalidNotes = ['', '   ', '\n\t', null, 42, {}, 'x'.repeat(501), undefined];
  assert.deepEqual(validateRequirements({ items: [validItem()], notes: invalidNotes }), [
    'requirements.notes[0]: ожидается непустая строка длиной до 500 символов.',
    'requirements.notes[1]: ожидается непустая строка длиной до 500 символов.',
    'requirements.notes[2]: ожидается непустая строка длиной до 500 символов.',
    'requirements.notes[3]: ожидается непустая строка длиной до 500 символов.',
    'requirements.notes[4]: ожидается непустая строка длиной до 500 символов.',
    'requirements.notes[5]: ожидается непустая строка длиной до 500 символов.',
    'requirements.notes[6]: ожидается непустая строка длиной до 500 символов.',
    'requirements.notes[7]: ожидается непустая строка длиной до 500 символов.',
  ]);
});

test('validateRequirements накапливает ошибки в детерминированном порядке', () => {
  const requirements = {
    extraTop: true,
    items: [
      {
        type: 'по',
        quantity: '2',
        finish: 'вагонка',
        category: 'VIP',
        dimensions: '2*2',
        price: 100,
      },
      {
        type: 'ПО',
        quantity: 0,
        finish: 'Вагонка',
        category: 'Обычная',
        dimensions: null,
      },
    ],
    notes: ['нормально', '', 5],
    anotherTop: 'x',
  };

  assert.deepEqual(validateRequirements(requirements), [
    'requirements.extraTop: неизвестное поле.',
    'requirements.anotherTop: неизвестное поле.',
    'items[0].price: неизвестное поле.',
    'items[0].type: ожидается канонический код типа или «любой».',
    'items[0].quantity: ожидается целое число от 1 до 1000.',
    'items[0].finish: ожидается значение из списка отделки, «любая» или «не требуется».',
    'items[0].category: ожидается значение из списка категорий, «любая» или «не требуется».',
    'items[0].dimensions: допустим только для типа ПО.',
    'items[1].quantity: ожидается целое число от 1 до 1000.',
    'items[1].dimensions: обязательное поле для типа ПО.',
    'requirements.notes[1]: ожидается непустая строка длиной до 500 символов.',
    'requirements.notes[2]: ожидается непустая строка длиной до 500 символов.',
  ]);
});

test('validateRequirements не изменяет входные данные и принимает замороженные объекты', () => {
  const valid = deepFreeze({
    items: [validItem({ type: 'ПО', quantity: 1000, finish: '(пусто)', category: 'Новая', dimensions: '2*2' })],
    notes: ['  Заметка без изменений  '],
  });
  assert.deepEqual(validateRequirements(valid), []);

  const invalid = deepFreeze({
    items: [
      validItem({
        type: 'бк 2',
        quantity: '5',
        finish: 'вагонка',
        category: 'обычная',
        dimensions: '2*2',
      }),
    ],
    notes: [' '],
  });
  const snapshot = structuredClone(invalid);
  const errors = validateRequirements(invalid);

  assert.ok(errors.length >= 6);
  assert.deepEqual(invalid, snapshot);
  assert.equal(invalid.items[0].type, 'бк 2');
  assert.equal(invalid.items[0].quantity, '5');
  assert.equal(invalid.items[0].finish, 'вагонка');
  assert.equal(invalid.items[0].category, 'обычная');
});

test('validateRequirements принимает явные альтернативы отделки, категории и типа', () => {
  assert.deepEqual(
    validateRequirements({
      items: [
        validItem({ finish: ['ЛДСП', 'ОСБ'], category: ['Обычная', 'ИТР'] }),
        validItem({ type: ['БК-2', 'БК-3'], finish: '(пусто)', category: 'Офис' }),
      ],
    }),
    [],
  );

  assert.deepEqual(
    validateRequirements({
      items: [
        validItem({
          type: ['ПО', 'БК-2'],
          finish: ['ЛДСП', '(пусто)'],
          category: ['Обычная', 'Новая'],
          dimensions: '3*2,4*2,4',
        }),
      ],
    }),
    [],
  );

  const frozen = deepFreeze({
    items: [validItem({ finish: ['ЛДСП', 'ОСБ'], category: ['Обычная', 'ИТР'] })],
  });
  assert.deepEqual(validateRequirements(frozen), []);
  assert.deepEqual(frozen.items[0].finish, ['ЛДСП', 'ОСБ']);
});

test('validateRequirements отклоняет пустые, повторяющиеся и неканонические альтернативы', () => {
  const cases = [
    ['finish', [], 'items[0].finish:'],
    ['finish', ['ЛДСП', 'ЛДСП'], 'items[0].finish:'],
    ['finish', ['ЛДСП', 'золото'], 'items[0].finish:'],
    ['finish', ['ЛДСП', null], 'items[0].finish:'],
    ['finish', ['любая', 'ЛДСП'], 'items[0].finish:'],
    ['category', [], 'items[0].category:'],
    ['category', ['Обычная', 'Обычная'], 'items[0].category:'],
    ['category', ['Обычная', 'Элит'], 'items[0].category:'],
    ['category', ['не требуется', 'Офис'], 'items[0].category:'],
    ['type', [], 'items[0].type:'],
    ['type', ['БК-2', 'БК-2'], 'items[0].type:'],
    ['type', ['БК-2', 'БК-99'], 'items[0].type:'],
    ['type', ['любой', 'БК-2'], 'items[0].type:'],
  ];

  for (const [field, alternatives, prefix] of cases) {
    const errors = validateRequirements({ items: [validItem({ [field]: alternatives })] });
    assert.ok(
      errors.some((error) => error.startsWith(prefix)),
      `${field}=${JSON.stringify(alternatives)} должен дать ошибку ${prefix}`,
    );
  }
});

test('validateRequirements требует габариты, если среди альтернатив типа есть ПО', () => {
  const missing = validateRequirements({
    items: [validItem({ type: ['БК-2', 'ПО'], finish: 'ЛДСП', category: 'Обычная' })],
  });
  assert.ok(missing.some((error) => error.startsWith('items[0].dimensions:')));

  const wrong = validateRequirements({
    items: [
      validItem({
        type: ['БК-2', 'ПО'],
        finish: 'ЛДСП',
        category: 'Обычная',
        dimensions: '99*99',
      }),
    ],
  });
  assert.ok(wrong.some((error) => error.startsWith('items[0].dimensions:')));
});
