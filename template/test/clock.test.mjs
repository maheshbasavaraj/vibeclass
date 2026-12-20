import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTime, greeting } from '../src/features/clock.js';

test('formatTime formats a known instant in IST', () => {
  // 2026-01-01T00:00:00Z is 05:30:00 in Asia/Kolkata (UTC+5:30).
  assert.equal(formatTime(new Date('2026-01-01T00:00:00Z')), '05:30:00');
  // 2026-01-01T18:29:59Z is 23:59:59 IST.
  assert.equal(formatTime(new Date('2026-01-01T18:29:59Z')), '23:59:59');
});

test('formatTime defaults to now without throwing', () => {
  assert.match(formatTime(), /^\d{2}:\d{2}:\d{2}$/);
});

test('greeting maps IST hours to a friendly line', () => {
  // 03:00 UTC = 08:30 IST -> morning
  assert.equal(greeting(new Date('2026-01-01T03:00:00Z')), 'Good morning');
  // 08:00 UTC = 13:30 IST -> afternoon
  assert.equal(greeting(new Date('2026-01-01T08:00:00Z')), 'Good afternoon');
  // 14:00 UTC = 19:30 IST -> evening
  assert.equal(greeting(new Date('2026-01-01T14:00:00Z')), 'Good evening');
  // 20:00 UTC = 01:30 IST -> late night
  assert.equal(greeting(new Date('2026-01-01T20:00:00Z')), 'Burning the midnight oil');
});
