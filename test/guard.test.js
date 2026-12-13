import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSendLimiter, reconnectDelay, stopReason } from '../src/guard.js';

test('logout, ban and a second copy stop the bot; network trouble does not', () => {
  for (const code of [401, 402, 403, 406, 411, 440]) assert.ok(stopReason(code), String(code));
  for (const code of [408, 428, 500, 503, 515, undefined]) assert.equal(stopReason(code), null);
});

test('reconnect waits double up to five minutes', () => {
  assert.deepEqual([0, 1, 2, 3].map(reconnectDelay), [3000, 6000, 12000, 24000]);
  assert.equal(reconnectDelay(7), 300000);
  assert.equal(reconnectDelay(5000), 300000);
});

test('limiter blocks at the cap and opens when the oldest message ages out', () => {
  let t = 1_000_000;
  const l = createSendLimiter({ limits: [{ max: 2, ms: 1000 }], now: () => t });
  l.record();
  t += 100;
  assert.equal(l.blockedUntil(), 0);
  l.record();
  assert.equal(l.blockedUntil(), 1_001_000);
  t = 1_001_000;
  assert.equal(l.blockedUntil(), 0);
});

test('the longer window also blocks, and the count survives a restart', () => {
  let t = 1_000_000;
  let saved = [];
  const limits = [{ max: 2, ms: 1000 }, { max: 3, ms: 10_000 }];
  const l = createSendLimiter({ limits, save: (s) => (saved = s), now: () => t });
  for (let i = 0; i < 3; i++) {
    l.record();
    t += 2000;
  }
  const restarted = createSendLimiter({ times: saved, limits, now: () => t });
  assert.equal(restarted.blockedUntil(), 1_010_000);
});
