import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { audioOf, createTranscriber } from '../src/voice.js';
import { privateDetail, takeWebQuestions } from '../src/web.js';

// Stands in for transcribe.py: echoes the audio back, fails on "bad", dies on "die".
const fake = `
console.log('{"ready":true}');
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const { id, audio } = JSON.parse(l);
  const t = Buffer.from(audio, 'base64').toString();
  if (t === 'die') process.exit(3);
  if (t === 'hang') return;
  console.log(JSON.stringify(t === 'bad' ? { id, error: 'bad file' } : { id, text: t }));
});`;

test('transcriber: answers, survives a bad file, and restarts after dying or hanging', async () => {
  let starts = 0;
  let child;
  const t = createTranscriber(() => (starts++, (child = spawn(process.execPath, ['-e', fake]))), 1500);
  const say = (s) => t.transcribe(Buffer.from(s));
  assert.deepEqual(await Promise.all([say('שלום'), say('כן תאשר')]), ['שלום', 'כן תאשר']);
  await assert.rejects(say('bad'), /bad file/);
  assert.equal(starts, 1);
  await assert.rejects(say('die'), /code 3/);
  assert.equal(await say('שוב'), 'שוב');
  await assert.rejects(say('hang'), /timed out/);
  await new Promise((r) => child.on('close', r));
  assert.equal(await say('חי'), 'חי');
  assert.equal(starts, 3);
  child.kill();
});

test('finds audio, also in a disappearing-message chat', () => {
  const a = { seconds: 3 };
  assert.equal(audioOf({ audioMessage: a }), a);
  assert.equal(audioOf({ ephemeralMessage: { message: { audioMessage: a } } }), a);
  assert.equal(audioOf({ conversation: 'x' }), null);
  assert.equal(audioOf(null), null);
});

test('web questions are taken out of the reply, at most two', () => {
  const r = takeWebQuestions('בודק ברשת.\n[[WEB: כמה חלבון\nביום?]]\n[[WEB: ב]]\n[[WEB: ג]]');
  assert.deepEqual(r, { text: 'בודק ברשת.', questions: ['כמה חלבון ביום?', 'ב'] });
  assert.deepEqual(takeWebQuestions('רגיל').questions, []);
});

test('a phone, ID or email never goes to the web; ordinary numbers do', () => {
  for (const q of ['מי זה 050-123 4567', 'של +972 50 123 4567', 'a@b.co', '123456789', 'x'.repeat(301)]) {
    assert.ok(privateDetail(q), q);
  }
  for (const q of ['1.6-2.2 גרם חלבון לק"ג ב-2026', 'מחקרים מ-2019 עד 2026', '3 סטים של 8-12']) {
    assert.equal(privateDetail(q), null, q);
  }
});
