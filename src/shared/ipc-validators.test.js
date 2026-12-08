'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  noArgs,
  isPlainObject,
  requiredObject,
  optionalObject,
  requiredString,
  optionalString,
} = require('./ipc-validators');

test('noArgs normalizes any argument list to zero arguments', () => {
  assert.deepEqual(noArgs([]), []);
  assert.deepEqual(noArgs([1, 'extra', {}]), []);
});

test('isPlainObject accepts only plain and null-prototype objects', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject(undefined), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject('str'), false);
  assert.equal(isPlainObject(42), false);
  assert.equal(isPlainObject(new Date()), false);
  assert.equal(isPlainObject(new Map()), false);
});

test('requiredObject and optionalObject validate plain object arguments', () => {
  const payload = { ok: true };
  assert.deepEqual(requiredObject([payload, 'ignored']), [payload]);
  assert.throws(() => requiredObject([]), /expected a plain object argument/);
  assert.throws(() => requiredObject([null]), /expected a plain object argument/);
  assert.throws(() => requiredObject([[]]), /expected a plain object argument/);

  assert.deepEqual(optionalObject([]), [undefined]);
  assert.deepEqual(optionalObject([undefined]), [undefined]);
  assert.deepEqual(optionalObject([payload]), [payload]);
  assert.throws(() => optionalObject([null]), /expected a plain object argument/);
  assert.throws(() => optionalObject(['nope']), /expected a plain object argument/);
});

test('requiredString and optionalString validate string type and size ceiling', () => {
  const maxStr = 'a'.repeat(128 * 1024);
  const tooLong = 'a'.repeat(128 * 1024 + 1);

  assert.deepEqual(requiredString(['']), ['']);
  assert.deepEqual(requiredString(['hello', 'ignored']), ['hello']);
  assert.deepEqual(requiredString([maxStr]), [maxStr]);
  assert.throws(() => requiredString([]), /expected a string argument/);
  assert.throws(() => requiredString([123]), /expected a string argument/);
  assert.throws(() => requiredString([tooLong]), /expected a string argument/);

  assert.deepEqual(optionalString([]), [undefined]);
  assert.deepEqual(optionalString([undefined]), [undefined]);
  assert.deepEqual(optionalString(['ok']), ['ok']);
  assert.deepEqual(optionalString([maxStr]), [maxStr]);
  assert.throws(() => optionalString([null]), /expected a string argument/);
  assert.throws(() => optionalString([tooLong]), /expected a string argument/);
});
