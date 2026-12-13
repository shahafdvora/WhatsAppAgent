import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promptIsStale, promptVersion, withNewPrompt } from '../src/claude.js';

test('a changed prompt is noticed per chat and never drops the conversation', () => {
  const one = promptVersion('one\n');
  const two = promptVersion('two\n');
  const state = { sessions: { a: 's1', b: 's2' }, promptVersions: { a: one, b: two } };
  assert.equal(promptVersion('one\r\n'), one); // line ends differ between PC and server
  assert.equal(promptIsStale(state, 'a', two), true);
  assert.equal(promptIsStale(state, 'b', two), false);
  assert.equal(promptIsStale(state, 'new chat', two), false); // starts with the new prompt anyway
  assert.deepEqual(state.sessions, { a: 's1', b: 's2' });
});

test('state saved before versions were kept per chat', () => {
  const state = { sessions: { a: 's1' }, promptVersion: promptVersion('one') };
  assert.equal(promptIsStale(state, 'a', promptVersion('one')), false);
  assert.equal(promptIsStale(state, 'a', promptVersion('two')), true);
});

test('the message still ends with what the user wrote', () => {
  const out = withNewPrompt('שלום', 'כלל חדש');
  assert.ok(out.includes('כלל חדש'));
  assert.ok(out.endsWith('\nשלום'));
});
