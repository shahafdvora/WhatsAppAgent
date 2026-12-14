import { test } from 'node:test';
import assert from 'node:assert/strict';

import { delayFor, makeBackoff, MAX_MS } from '../src/backoff.js';

// A fixed "random" so the doubling can be asserted exactly.
const mid = () => 0.5;

test('the wait doubles with each attempt', () => {
  assert.equal(delayFor(1, { jitter: mid }), 3000);
  assert.equal(delayFor(2, { jitter: mid }), 6000);
  assert.equal(delayFor(3, { jitter: mid }), 12_000);
  assert.equal(delayFor(4, { jitter: mid }), 24_000);
});

test('it never grows past the cap, however long the fault lasts', () => {
  for (const attempt of [10, 100, 1000]) {
    assert.ok(delayFor(attempt, { jitter: () => 1 }) <= MAX_MS * 1.2);
    assert.ok(delayFor(attempt, { jitter: mid }) === MAX_MS);
  }
});

test('jitter stays within ±20%, so the rhythm is never exact', () => {
  for (let i = 0; i < 200; i += 1) {
    const d = delayFor(3);
    assert.ok(d >= 12_000 * 0.8 && d <= 12_000 * 1.2, `יצא מהטווח: ${d}`);
  }
});

test('a nonsense attempt number is treated as the first', () => {
  for (const bad of [0, -5, 0.5, NaN]) {
    assert.equal(delayFor(bad, { jitter: mid }), 3000);
  }
});

test('a connection that works resets the wait', () => {
  const b = makeBackoff({ jitter: mid });
  b.next();
  b.next();
  b.next();
  assert.equal(b.attempt, 3);

  b.reset();
  assert.equal(b.attempt, 0);
  assert.equal(b.next(), 3000, 'אחרי חיבור מוצלח מתחילים מהתחלה');
});

test('twenty knocks a minute become a handful', () => {
  // The old behaviour was a flat 3s: 20 attempts a minute, forever.
  const b = makeBackoff({ jitter: mid });
  let elapsed = 0;
  let attempts = 0;
  while (elapsed < 60_000) {
    elapsed += b.next();
    attempts += 1;
  }
  assert.ok(attempts <= 6, `עדיין יותר מדי ניסיונות בדקה: ${attempts}`);
});
