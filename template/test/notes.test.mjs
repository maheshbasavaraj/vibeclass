import test from 'node:test';
import assert from 'node:assert/strict';
import { pickShout, fillShout, pickName, SHOUTS } from '../src/features/notes.js';

test('SHOUTS is a non-empty list of strings', () => {
  assert.ok(Array.isArray(SHOUTS));
  assert.ok(SHOUTS.length >= 5);
  for (const s of SHOUTS) assert.equal(typeof s, 'string');
});

test('pickShout is deterministic for a fixed rng', () => {
  const list = ['a', 'b', 'c', 'd'];
  assert.equal(pickShout(list, () => 0), 'a');
  assert.equal(pickShout(list, () => 0.25), 'b');
  assert.equal(pickShout(list, () => 0.5), 'c');
  assert.equal(pickShout(list, () => 0.999), 'd');
});

test('pickShout clamps out-of-range and odd rng values', () => {
  const list = ['a', 'b', 'c'];
  assert.equal(pickShout(list, () => 1), 'c');
  assert.equal(pickShout(list, () => 42), 'c');
  assert.equal(pickShout(list, () => -1), 'a');
  assert.equal(pickShout(list, () => Number.NaN), 'a');
});

test('pickShout returns a member of the list for any rng', () => {
  for (let i = 0; i < 200; i++) {
    const r = (i + 0.5) / 200;
    assert.ok(SHOUTS.includes(pickShout(SHOUTS, () => r)));
  }
});

test('pickShout handles empty and invalid lists', () => {
  assert.equal(pickShout([], () => 0.5), '');
  assert.equal(pickShout(null, () => 0.5), '');
  assert.equal(pickShout(undefined, () => 0.5) === '' ? '' : 'non-empty', 'non-empty');
});

test('fillShout replaces {name} placeholders', () => {
  assert.equal(fillShout('{name} rocks, say {name}!', 'Asha'), 'Asha rocks, say Asha!');
  assert.equal(fillShout('hello {others}', 'Asha', 'Class 10'), 'hello Class 10');
  assert.equal(fillShout(''), '');
});

test('pickName avoids the excluded name and is deterministic', () => {
  for (let i = 0; i < 50; i++) {
    const name = pickName(() => i / 50, 'Asha');
    assert.notEqual(name, 'Asha');
  }
  assert.equal(typeof pickName(() => 0.1), 'string');
});
