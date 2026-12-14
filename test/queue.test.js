import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fullNotice, makeQueue, MAX_WAITING, waitNotice } from '../src/queue.js';

const defer = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

test('work runs one at a time, in the order it arrived', async () => {
  const q = makeQueue();
  const order = [];
  const gates = [defer(), defer()];

  q.add(async () => { order.push('a-start'); await gates[0].promise; order.push('a-end'); });
  q.add(async () => { order.push('b-start'); await gates[1].promise; order.push('b-end'); });

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['a-start'], 'השני לא מתחיל לפני שהראשון נגמר');

  gates[0].resolve();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start']);

  gates[1].resolve();
});

test('the caller is told how many are ahead of it', async () => {
  const q = makeQueue();
  const gate = defer();
  assert.deepEqual(q.add(() => gate.promise), { queued: true, ahead: 0 });
  assert.deepEqual(q.add(async () => {}), { queued: true, ahead: 1 });
  assert.deepEqual(q.add(async () => {}), { queued: true, ahead: 2 });
  gate.resolve();
});

test('past the cap a message is refused, not silently swallowed', async () => {
  const q = makeQueue({ max: 2 });
  const gate = defer();
  q.add(() => gate.promise);
  q.add(() => gate.promise);
  assert.equal(q.full, true);

  const refused = q.add(async () => { throw new Error('לא אמור לרוץ'); });
  assert.equal(refused.queued, false);
  assert.equal(refused.ahead, 2);
  gate.resolve();
});

test('a job that throws does not stop the ones behind it', async () => {
  const q = makeQueue();
  const done = [];
  q.add(async () => { throw new Error('נפל'); });
  q.add(async () => { done.push('הבא רץ'); });

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(done, ['הבא רץ']);
  assert.equal(q.waiting, 0, 'המונה חוזר לאפס גם אחרי שגיאה');
});

test('the counter empties out, so the queue cannot fill up forever', async () => {
  const q = makeQueue({ max: 2 });
  q.add(async () => {});
  q.add(async () => {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(q.waiting, 0);
  assert.equal(q.full, false);
  assert.equal(q.add(async () => {}).queued, true);
});

test('nothing is said when the message is next in line', () => {
  assert.equal(waitNotice(0), null);
  assert.equal(waitNotice(-1), null);
});

test('one ahead reads differently from several', () => {
  assert.match(waitNotice(1), /הודעה אחת לפניך/);
  assert.match(waitNotice(4), /4 הודעות לפניך/);
});

test('the refusal says what to do about it', () => {
  assert.match(fullNotice(MAX_WAITING), new RegExp(String(MAX_WAITING)));
  assert.match(fullNotice(), /שלח שוב/);
});
