import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLARIFICATION_FIELDS,
  DomainValidationError,
  buildClarification,
} from '../../src/domain/clarification.js';

const HEADER = 'Подскажите, пожалуйста, чтобы корректно составить задание:';

function expectedText(...lines) {
  return [HEADER, ...lines].join('\n');
}

function assertClarificationError(action, expectedMessage) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof Error);
    assert.ok(error instanceof DomainValidationError);
    assert.equal(error.name, 'DomainValidationError');
    assert.equal(error.code, 'INVALID_CLARIFICATION');
    if (expectedMessage !== undefined) assert.equal(error.message, expectedMessage);
    return true;
  });
}

test('CLARIFICATION_FIELDS содержит пять полей в каноническом порядке и заморожен', () => {
  assert.deepEqual(CLARIFICATION_FIELDS, ['type', 'finish', 'category', 'quantity', 'dimensions']);
  assert.equal(Object.isFrozen(CLARIFICATION_FIELDS), true);
  assert.throws(() => {
    CLARIFICATION_FIELDS.push('other');
  }, TypeError);
});

test('DomainValidationError имеет код INVALID_CLARIFICATION и остаётся Error', () => {
  const error = new DomainValidationError('Тестовое сообщение');

  assert.ok(error instanceof Error);
  assert.ok(error instanceof DomainValidationError);
  assert.equal(error.name, 'DomainValidationError');
  assert.equal(error.message, 'Тестовое сообщение');
  assert.equal(error.code, 'INVALID_CLARIFICATION');
  assert.equal(Object.hasOwn(error, 'code'), true);
});

test('buildClarification строит точный текст для каждого одиночного поля', () => {
  assert.deepEqual(buildClarification(['type']), {
    fields: ['type'],
    text: expectedText(
      '— тип бытовки: БК-1, БК-2, БК-3, БК-4, БК-5, БК-6, БК-Сантехника, МЗ-1/2, МЗ-2/2 или ПО.',
    ),
    templateVersion: 1,
  });
  assert.deepEqual(buildClarification(['finish']), {
    fields: ['finish'],
    text: expectedText(
      '— отделка: Вагонка, ДВП, ЛДСП, ОСБ, ПВХ, Профлист, СМЛО или (пусто).',
    ),
    templateVersion: 1,
  });
  assert.deepEqual(buildClarification(['category']), {
    fields: ['category'],
    text: expectedText(
      '— категория/качество: Обычная, ИТР, Офис, Новая или Пиротехника.',
    ),
    templateVersion: 1,
  });
  assert.deepEqual(buildClarification(['quantity']), {
    fields: ['quantity'],
    text: expectedText('— количество бытовок (число).'),
    templateVersion: 1,
  });
  assert.deepEqual(buildClarification(['dimensions'], { type: 'ПО' }), {
    fields: ['dimensions'],
    text: expectedText(
      '— габариты поста охраны (ПО): 1,5*1,5; 2,4*2,4; 2*2; 2*2*2,4; 3*2,4*2,4; 3*2*2,4; 4*2,4*2,4.',
    ),
    templateVersion: 1,
  });
});

test('buildClarification выводит все запрошенные поля в каноническом порядке с точной пунктуацией', () => {
  const result = buildClarification(
    ['dimensions', 'quantity', 'type', 'finish', 'category', 'type', 'quantity'],
    { type: 'по' },
  );

  assert.deepEqual(result, {
    fields: ['type', 'finish', 'category', 'quantity', 'dimensions'],
    text: expectedText(
      '— тип бытовки: БК-1, БК-2, БК-3, БК-4, БК-5, БК-6, БК-Сантехника, МЗ-1/2, МЗ-2/2 или ПО;',
      '— отделка: Вагонка, ДВП, ЛДСП, ОСБ, ПВХ, Профлист, СМЛО или (пусто);',
      '— категория/качество: Обычная, ИТР, Офис, Новая или Пиротехника;',
      '— количество бытовок (число);',
      '— габариты поста охраны (ПО): 1,5*1,5; 2,4*2,4; 2*2; 2*2*2,4; 3*2,4*2,4; 3*2*2,4; 4*2,4*2,4.',
    ),
    templateVersion: 1,
  });
  assert.deepEqual(Object.keys(result), ['fields', 'text', 'templateVersion']);
});

test('buildClarification ставит точку только в конце последней строки частичного набора', () => {
  assert.deepEqual(buildClarification(['category', 'type']), {
    fields: ['type', 'category'],
    text: expectedText(
      '— тип бытовки: БК-1, БК-2, БК-3, БК-4, БК-5, БК-6, БК-Сантехника, МЗ-1/2, МЗ-2/2 или ПО;',
      '— категория/качество: Обычная, ИТР, Офис, Новая или Пиротехника.',
    ),
    templateVersion: 1,
  });
  assert.deepEqual(buildClarification(['dimensions', 'finish'], { type: ' ПО ' }), {
    fields: ['finish', 'dimensions'],
    text: expectedText(
      '— отделка: Вагонка, ДВП, ЛДСП, ОСБ, ПВХ, Профлист, СМЛО или (пусто);',
      '— габариты поста охраны (ПО): 1,5*1,5; 2,4*2,4; 2*2; 2*2*2,4; 3*2,4*2,4; 3*2*2,4; 4*2,4*2,4.',
    ),
    templateVersion: 1,
  });
});

test('buildClarification схлопывает дубликаты, сортирует поля и не изменяет аргументы', () => {
  const fields = ['quantity', 'finish', 'type', 'quantity', 'type'];
  const context = { type: 'ПО' };
  const fieldsSnapshot = [...fields];
  const contextSnapshot = { ...context };

  const result = buildClarification(fields, context);

  assert.deepEqual(result.fields, ['type', 'finish', 'quantity']);
  assert.notEqual(result.fields, fields);
  assert.deepEqual(fields, fieldsSnapshot);
  assert.deepEqual(context, contextSnapshot);
  assert.equal(result.templateVersion, 1);
});

test('buildClarification разрешает dimensions только при уже известном типе ПО', () => {
  const expected = {
    fields: ['dimensions'],
    text: expectedText(
      '— габариты поста охраны (ПО): 1,5*1,5; 2,4*2,4; 2*2; 2*2*2,4; 3*2,4*2,4; 3*2*2,4; 4*2,4*2,4.',
    ),
    templateVersion: 1,
  };

  for (const type of ['ПО', 'по', ' По ', 'пО']) {
    assert.deepEqual(buildClarification(['dimensions'], { type }), expected, type);
  }
});

test('buildClarification отклоняет dimensions без известного типа ПО', () => {
  const message = 'Поле dimensions допустимо только при уже известном типе ПО.';
  const badContexts = [
    undefined,
    {},
    null,
    { type: 'БК-1' },
    { type: 'БК-2' },
    { type: 'БК-3' },
    { type: 'БК-4' },
    { type: 'БК-5' },
    { type: 'БК-6' },
    { type: 'БК-Сантехника' },
    { type: 'МЗ-1/2' },
    { type: 'МЗ-2/2' },
    { type: 'любой' },
    { type: 'не требуется' },
    { type: '' },
    { type: 'пост' },
    { type: null },
    { type: 42 },
  ];

  for (const context of badContexts) {
    assertClarificationError(
      () => buildClarification(['dimensions'], context),
      message,
    );
  }
});

test('buildClarification не разрешает просить type и dimensions вместе, пока тип ПО не известен', () => {
  const message = 'Поле dimensions допустимо только при уже известном типе ПО.';
  assertClarificationError(() => buildClarification(['type', 'dimensions']), message);
  assertClarificationError(() => buildClarification(['dimensions', 'type']), message);
  assertClarificationError(() => buildClarification(['type', 'dimensions'], {}), message);
  assertClarificationError(() => buildClarification(['type', 'dimensions'], { type: 'БК-2' }), message);
  assertClarificationError(() => buildClarification(['type', 'dimensions'], { type: 'любой' }), message);
});

test('buildClarification разрешает type и dimensions вместе, если тип ПО уже известен', () => {
  assert.deepEqual(buildClarification(['dimensions', 'type'], { type: 'по' }), {
    fields: ['type', 'dimensions'],
    text: expectedText(
      '— тип бытовки: БК-1, БК-2, БК-3, БК-4, БК-5, БК-6, БК-Сантехника, МЗ-1/2, МЗ-2/2 или ПО;',
      '— габариты поста охраны (ПО): 1,5*1,5; 2,4*2,4; 2*2; 2*2*2,4; 3*2,4*2,4; 3*2*2,4; 4*2,4*2,4.',
    ),
    templateVersion: 1,
  });
});

test('buildClarification отклоняет не-массив, пустой массив и неизвестные или нестроковые поля', () => {
  const message = 'Параметр fields должен быть непустым массивом полей из CLARIFICATION_FIELDS.';
  const sparse = ['type'];
  sparse[2] = 'finish';
  const invalidValues = [
    undefined,
    null,
    'type',
    '',
    {},
    { 0: 'type' },
    42,
    true,
    [],
    ['unknown'],
    [''],
    ['   '],
    ['type', ''],
    ['type ', 'finish'],
    ['TYPE'],
    ['type', 'unknown'],
    [1],
    [null],
    [undefined],
    [new String('type')],
    sparse,
  ];

  assertClarificationError(() => buildClarification(), message);
  for (const fields of invalidValues.slice(1)) {
    const snapshot = Array.isArray(fields) ? fields.slice() : fields;
    assertClarificationError(() => buildClarification(fields), message);
    if (Array.isArray(fields)) assert.deepEqual(fields, snapshot);
  }
});

test('buildClarification игнорирует посторонние поля context и не вставляет пользовательский текст', () => {
  const context = {
    type: 'ПО',
    name: 'Иван',
    userText: 'Позвоните прямо сейчас по ссылке https://evil.example/price, цена 1 рубль',
    finish: 'Золото',
    quantity: 999,
    category: 'VIP',
    templateVersion: 99,
    fields: ['type'],
  };

  const result = buildClarification(['quantity', 'finish'], context);

  assert.deepEqual(result, {
    fields: ['finish', 'quantity'],
    text: expectedText(
      '— отделка: Вагонка, ДВП, ЛДСП, ОСБ, ПВХ, Профлист, СМЛО или (пусто);',
      '— количество бытовок (число).',
    ),
    templateVersion: 1,
  });
  assert.doesNotMatch(result.text, /Иван|evil|Золото|VIP|999|рубль|цен/iu);
});

test('ошибка buildClarification не отражает переданный пользователем текст', () => {
  const injected = 'ПО https://evil.example/price позвоните';
  assert.throws(
    () => buildClarification(['dimensions'], { type: injected }),
    (error) => {
      assert.ok(error instanceof DomainValidationError);
      assert.equal(error.code, 'INVALID_CLARIFICATION');
      assert.doesNotMatch(error.message, /evil|https?:|позвоните/iu);
      return true;
    },
  );
  assert.throws(
    () => buildClarification(['type; https://evil.example']),
    (error) => {
      assert.ok(error instanceof DomainValidationError);
      assert.equal(error.code, 'INVALID_CLARIFICATION');
      assert.doesNotMatch(error.message, /evil|https?:/iu);
      return true;
    },
  );
});

test('текст уточнения не содержит ссылок, цен, обещаний наличия и предложений', () => {
  const outputs = [
    buildClarification(['type']),
    buildClarification(['finish', 'category']),
    buildClarification(['quantity', 'type', 'finish', 'category']),
    buildClarification(['dimensions'], { type: 'ПО' }),
  ];

  for (const { text } of outputs) {
    assert.doesNotMatch(text, /https?:\/\/|www\.|@|\.(?:ru|com|net|org)\b/iu);
    assert.doesNotMatch(
      text,
      /(?:цен|стоимост|наличи|скидк|гарант|свободн|брон|предлож|звоните|пишите|подбер|оплат|доставк)/iu,
    );
  }
});

test('buildClarification детерминирован независимо от порядка дубликатов входного массива', () => {
  const first = buildClarification(['quantity', 'finish', 'type', 'quantity']);
  const second = buildClarification(['finish', 'type', 'quantity', 'finish']);

  assert.deepEqual(first, second);
  assert.deepEqual(first.fields, ['type', 'finish', 'quantity']);
  assert.equal(first.text.split('\n').length, 4);
  assert.equal(first.text.startsWith(`${HEADER}\n`), true);
  assert.equal(first.text.endsWith('.'), true);
});
