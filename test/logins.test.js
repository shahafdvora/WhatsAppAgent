// "X signed in": once a day per trainee, never on the first look, never lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { applyLogins, fitAgent, loginsDue, loginsLine, loginState, loginText, newLogins } from '../src/logins.js';
import { proactiveConfig, proactiveState, takeMarkers } from '../src/proactive.js';

const at = (iso) => Date.parse(`${iso}+02:00`);
const now = at('2026-12-28T12:00:00');
const row = (id, time, name = id) => ({ id, name, at: at(time) });

function seenOnce(rows) {
  const p = proactiveState({});
  const first = newLogins(p, rows, now);
  assert.deepEqual(first.fresh, [], 'the first look only learns');
  first.commit();
  return p;
}

test('a new sign-in is told once a day, and tomorrow again', () => {
  const p = seenOnce([row('א', '2026-12-27T10:00:00')]);
  const a = newLogins(p, [row('א', '2026-12-28T11:58:00')], now);
  assert.equal(loginText(a.fresh, now), '🟢 א: כניסה לאפליקציה ב-11:58');
  a.commit();
  const later = newLogins(p, [row('א', '2026-12-28T15:00:00')], at('2026-12-28T15:01:00'));
  assert.equal(later.fresh.length, 0);
  later.commit();
  assert.equal(newLogins(p, [row('א', '2026-12-29T09:00:00')], at('2026-12-29T09:01:00')).fresh.length, 1);
});

test('what was not sent is told again', () => {
  const p = seenOnce([row('א', '2026-12-27T10:00:00')]);
  const rows = [row('א', '2026-12-28T11:58:00')];
  newLogins(p, rows, now); // the send failed: no commit
  assert.equal(newLogins(p, rows, now).fresh.length, 1);
});

test('a sign-in at night is told in the morning, with the day', () => {
  const cfg = proactiveConfig({});
  const p = seenOnce([row('א', '2026-12-27T10:00:00')]);
  assert.ok(!loginsDue(p, cfg, at('2026-12-27T23:10:00')) && loginsDue(p, cfg, at('2026-12-28T08:00:00')));
  const { fresh } = newLogins(p, [row('א', '2026-12-27T23:10:00')], at('2026-12-28T08:00:00'));
  assert.equal(loginText(fresh, at('2026-12-28T08:00:00')), '🟢 א: כניסה לאפליקציה אתמול ב-23:10');
});

test('שחף can silence one trainee, or all of it, from the chat', () => {
  const p = seenOnce([row('1', '2026-12-27T10:00:00', 'דני כהן')]);
  const [marker] = takeMarkers('בסדר\n[[LOGINS: ignore דני  כהן]]').logins;
  assert.match(applyLogins(p, marker), /דני כהן/);
  assert.match(loginsLine(p), /בלי התראה על: דני כהן/);
  const rows = [row('1', '2026-12-28T11:00:00', 'דני כהן')];
  assert.equal(newLogins(p, rows, now).fresh.length, 0);
  applyLogins(p, 'watch דני כהן');
  assert.equal(newLogins(p, rows, now).fresh.length, 1);
  applyLogins(p, 'off');
  assert.ok(!loginsDue(p, proactiveConfig({}), now));
  applyLogins(p, 'on');
  assert.equal(loginState(p).seen, null, 'what happened while off is not news');
  assert.match(applyLogins(p, 'ignore'), /⚠️/);
});

test('/השהה stops it too', () => {
  const p = proactiveState({});
  p.paused = true;
  assert.ok(!loginsDue(p, proactiveConfig({}), now));
});

test('the fit-agent folder comes from mcp.json, and CLI placeholders are not passed on', () => {
  const json = JSON.stringify({ mcpServers: { 'shahaf-fit-agent': { args: ['../SC/src/index.js'], env: { A: '1', B: '${B:-}' } } } });
  const got = fitAgent('/home/u/WhatsAppAgent', { readFile: () => json });
  assert.equal(got.dir, path.resolve('/home/u/SC'));
  assert.deepEqual(got.env, { A: '1' });
  assert.equal(fitAgent('/nowhere'), null);
});
