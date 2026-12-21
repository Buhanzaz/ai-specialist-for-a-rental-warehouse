import assert from 'node:assert/strict';
import test from 'node:test';

import { isAuthenticatedSnapshot, isLoginSnapshot, inspectLogin } from '../../src/browser/session.js';

test('загрузочная страница без мессенджера не считается завершённым входом', () => {
  const snapshot = { closed: false, passwordInput: false, loginWords: false, path: '/online/', messengerReady: false, bodyLength: 4000 };
  assert.equal(isLoginSnapshot(snapshot), false);
  assert.equal(isAuthenticatedSnapshot(snapshot), false);
});

test('вход подтверждается только видимым мессенджером нового портала', () => {
  const snapshot = { closed: false, passwordInput: false, loginWords: false, path: '/online/', messengerReady: true, bodyLength: 200 };
  assert.equal(isAuthenticatedSnapshot(snapshot), true);
  assert.equal(isAuthenticatedSnapshot({ ...snapshot, passwordInput: true }), false);
  assert.equal(isAuthenticatedSnapshot({ ...snapshot, messengerReady: false }), false);
  assert.equal(isAuthenticatedSnapshot({ ...snapshot, closed: true }), false);
});

test('inspectLogin проверяет наличие im-messenger, а не только длину текста страницы', async () => {
  const previousDocument = globalThis.document;
  const previousLocation = globalThis.location;
  try {
    globalThis.location = { pathname: '/online/', origin: 'https://example.invalid' };
    globalThis.document = {
      querySelector: () => null,
      body: { innerText: 'Загрузка портала '.repeat(100) },
    };
    const snapshot = await inspectLogin({ async evaluate(callback) { return callback(); } });
    assert.equal(snapshot.messengerReady, false);
    assert.equal(isAuthenticatedSnapshot(snapshot), false);

    globalThis.document.querySelector = (selector) =>
      selector === '[data-testid="im-messenger"]' ? {} : null;
    const ready = await inspectLogin({ async evaluate(callback) { return callback(); } });
    assert.equal(ready.messengerReady, true);
    assert.equal(isAuthenticatedSnapshot(ready), true);
  } finally {
    globalThis.document = previousDocument;
    globalThis.location = previousLocation;
  }
});
