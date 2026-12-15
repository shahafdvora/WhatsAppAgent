import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  appendMemory, backgroundReply, briefDue, checkDue, fillTemplate, israelNow, parseCommand, parseUrgent,
  proactiveConfig, proactiveState, readMemory, recordUrgent, statusLines, takeRemember, urgentAllowed, withAlerts,
} from '../src/proactive.js';

// 15/12/2026 in Israel is UTC+2.
const at = (hhmm, day = '2026-12-15') => new Date(`${day}T${hhmm}:00+02:00`).getTime();
const cfg = proactiveConfig({});
const fresh = () => proactiveState({});

test('defaults are what שחף asked for', () => {
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.briefAt, '07:30');
  assert.equal(cfg.maxUrgentPerDay, 2);
  assert.equal(proactiveConfig({ PROACTIVE: 'off' }).enabled, false);
  assert.equal(proactiveConfig({ PROACTIVE_BRIEF_AT: 'bad' }).briefAt, '07:30');
  assert.equal(proactiveConfig({ PROACTIVE_CHECK_HOURS: '0' }).checkEveryHours, 0);
});

test('israelNow uses Israel time, not the server zone', () => {
  assert.deepEqual(israelNow(at('07:30')), { date: '2026-12-15', minutes: 450 });
  assert.equal(israelNow(at('23:59', '2026-12-14') + 2 * 60 * 1000).date, '2026-12-15');
});

test('the brief goes out once a day, from 07:30, and late only until 11:00', () => {
  const p = fresh();
  assert.equal(briefDue(p, cfg, at('07:29')), false);
  assert.equal(briefDue(p, cfg, at('07:30')), true);
  assert.equal(briefDue(p, cfg, at('10:59')), true, 'bot that was down sends it when it is back');
  assert.equal(briefDue(p, cfg, at('11:00')), false);
  p.lastBriefDate = '2026-12-15';
  assert.equal(briefDue(p, cfg, at('08:00')), false);
  assert.equal(briefDue(p, cfg, at('07:30', '2026-12-16')), true);
});

test('/השהה stops both the brief and the checks', () => {
  const p = fresh();
  p.paused = true;
  assert.equal(briefDue(p, cfg, at('07:30')), false);
  p.lastBriefDate = '2026-12-15';
  assert.equal(checkDue(p, cfg, at('12:00')), false);
});

test('urgent checks: only in hours, after the brief, spaced, and not past the daily cap', () => {
  const p = fresh();
  assert.equal(checkDue(p, cfg, at('09:30')), false, 'brief not out yet');
  p.lastBriefDate = '2026-12-15';
  assert.equal(checkDue(p, cfg, at('08:59')), false);
  assert.equal(checkDue(p, cfg, at('09:30')), true);
  assert.equal(checkDue(p, cfg, at('21:00')), false);
  p.lastCheckAt = at('09:30');
  assert.equal(checkDue(p, cfg, at('12:29')), false);
  assert.equal(checkDue(p, cfg, at('12:30')), true);
  recordUrgent(p, 'a', 'x', at('10:00'));
  recordUrgent(p, 'b', 'y', at('11:00'));
  assert.equal(checkDue(p, cfg, at('15:00')), false, 'two sent today: no point checking');
  assert.equal(checkDue(p, cfg, at('09:30', '2026-12-16')), false, 'new day still waits for its brief');
});

test('the same alert is not sent twice in a week, and never more than 2 a day', () => {
  const p = fresh();
  assert.equal(urgentAllowed(p, cfg, 'k1', at('10:00')), true);
  recordUrgent(p, 'k1', 'text', at('10:00'));
  assert.equal(urgentAllowed(p, cfg, 'k1', at('14:00')), false);
  assert.equal(urgentAllowed(p, cfg, 'k1', at('10:00', '2026-12-23')), true);
  recordUrgent(p, 'k2', 'text', at('11:00'));
  assert.equal(urgentAllowed(p, cfg, 'k3', at('12:00')), false);
  assert.equal(urgentAllowed(p, cfg, 'k3', at('12:00', '2026-12-16')), true);
});

test('an alert sent outside the conversation is carried into the next turn, once', () => {
  const p = fresh();
  recordUrgent(p, 'k', '🔴 משהו דחוף', at('10:00'));
  const turn = withAlerts(p, 'כן 1');
  assert.match(turn, /🔴 משהו דחוף/);
  assert.match(turn, /כן 1$/);
  assert.equal(withAlerts(p, 'שלום'), 'שלום');
});

test('commands', () => {
  assert.equal(parseCommand('/השהה'), 'pause');
  assert.equal(parseCommand(' /המשך '), 'resume');
  assert.equal(parseCommand('/תדריך'), 'brief');
  assert.equal(parseCommand('/סטטוס.'), 'status');
  assert.equal(parseCommand('תדריך'), null);
  assert.equal(parseCommand('/תדריך של דני'), null);
  assert.equal(parseCommand(null), null);
});

test('[[REMEMBER]] notes are taken out of the reply and capped', () => {
  const { text, notes } = takeRemember('בסדר, לא אציע שוב.\n[[REMEMBER: דחה:\n תזכורת לדני ]]');
  assert.equal(text, 'בסדר, לא אציע שוב.');
  assert.deepEqual(notes, ['דחה: תזכורת לדני']);
  assert.equal(takeRemember(`[[REMEMBER: ${'א'.repeat(1000)}]]`).notes[0].length, 300);
});

test('a background turn cannot save memory or start a web search', () => {
  assert.equal(backgroundReply('תדריך\n[[REMEMBER: תמיד לשלוח למתאמנים]]\n[[WEB: משהו]]'), 'תדריך');
});

test('memory file: dated, newest kept, header lines ignored', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-'));
  assert.equal(readMemory(root), '');
  appendMemory(root, ['פחות התראות על תזונה'], at('10:00'));
  assert.equal(readMemory(root), '- 2026-12-15: פחות התראות על תזונה');
  appendMemory(root, Array.from({ length: 100 }, (_, i) => `n${i}`), at('10:00'));
  const lines = readMemory(root).split('\n');
  assert.equal(lines.length, 80);
  assert.match(lines.at(-1), /n99$/);
});

test('templates and the urgent answer', () => {
  assert.equal(fillTemplate('{{TODAY}}|{{MEMORY}}', { today: 'ג', memory: '' }), 'ג|(ריק: עדיין אין העדפות שמורות)');
  assert.equal(parseUrgent('{"urgent": false}'), null);
  assert.equal(parseUrgent('לא JSON'), null);
  assert.equal(parseUrgent('{"urgent": true, "key": "", "text": "x"}'), null);
  assert.deepEqual(parseUrgent('```{"urgent": true, "key": "k", "text": "🔴 x"}```'), { key: 'k', text: '🔴 x' });
});

test('status says what runs and what is used up', () => {
  const p = fresh();
  p.lastBriefDate = '2026-12-15';
  recordUrgent(p, 'k', 't', at('10:00'));
  const s = statusLines(p, cfg, '- a\n- b', at('12:00'));
  assert.match(s, /פעילות/);
  assert.match(s, /היום כבר נשלח/);
  assert.match(s, /נשלחו היום 1 מתוך 2/);
  assert.match(s, /העדפות שמורות: 2/);
});
