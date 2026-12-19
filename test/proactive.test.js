import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  addJob, addOpen, addTask, appendMemory, backgroundReply, briefDue, cancelTask, checkDue, closeOpen, dueTask,
  fillTemplate, finishJob, israelNow, openBlock, parseCommand, parseUrgent, proactiveConfig, proactiveState,
  readMemory, recordUrgent, statusLines, takeMarkers, takeRemember, taskRan, tasksList, urgentAllowed, validateTask,
  weekActivity, weeklyDue, whenLabel, withAlerts,
} from '../src/proactive.js';

// 15/12/2026 in Israel is UTC+2.
const at = (hhmm, day = '2026-12-15') => new Date(`${day}T${hhmm}:00+02:00`).getTime();
const cfg = proactiveConfig({});
const fresh = () => proactiveState({});

test('defaults are what שחף asked for', () => {
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.briefAt, '07:30');
  assert.equal(cfg.maxUrgentPerDay, 5);
  assert.equal(cfg.checkEveryHours, 6);
  assert.equal(cfg.checkTo, '22:00');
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
  assert.equal(checkDue(p, cfg, at('21:59')), true);
  assert.equal(checkDue(p, cfg, at('22:00')), false);
  p.lastCheckAt = at('09:30');
  assert.equal(checkDue(p, cfg, at('15:29')), false, 'about every 6 hours');
  assert.equal(checkDue(p, cfg, at('15:30')), true);
  for (const k of ['a', 'b', 'c', 'd', 'e']) recordUrgent(p, k, 'x', at('10:00'));
  assert.equal(checkDue(p, cfg, at('15:30')), false, 'five sent today: no point checking');
  assert.equal(checkDue(p, cfg, at('09:30', '2026-12-16')), false, 'new day still waits for its brief');
});

test('the same alert is not sent twice in a week, and never more than 5 a day', () => {
  const p = fresh();
  assert.equal(urgentAllowed(p, cfg, 'k1', at('10:00')), true);
  recordUrgent(p, 'k1', 'text', at('10:00'));
  assert.equal(urgentAllowed(p, cfg, 'k1', at('14:00')), false);
  assert.equal(urgentAllowed(p, cfg, 'k1', at('10:00', '2026-12-23')), true);
  for (const k of ['k2', 'k3', 'k4']) recordUrgent(p, k, 'text', at('11:00'));
  assert.equal(urgentAllowed(p, cfg, 'k5', at('12:00')), true, 'fifth still allowed');
  recordUrgent(p, 'k5', 'text', at('12:00'));
  assert.equal(urgentAllowed(p, cfg, 'k6', at('13:00')), false);
  assert.equal(urgentAllowed(p, cfg, 'k6', at('12:00', '2026-12-16')), true);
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
  assert.match(s, /נשלחו היום 1 מתוך 5/);
  assert.match(s, /העדפות שמורות: 2/);
});

test('/משימות is a command', () => {
  assert.equal(parseCommand('/משימות'), 'tasks');
});

test('all bridge markers come out of the reply; background turns keep none', () => {
  const reply = 'בסדר.\n[[OPEN: לבדוק עם דני | 2026-12-20]]\n[[CLOSED: #3]]\n'
    + '[[SCHEDULE: {"title":"סיכום","prompt":"p","time":"08:00","days":[0]}]]\n[[CANCEL_TASK: 2]]\n[[JOB: נתח את כולם]]';
  const m = takeMarkers(reply);
  assert.equal(m.text, 'בסדר.');
  assert.deepEqual(m.open, ['לבדוק עם דני | 2026-12-20']);
  assert.deepEqual(m.closed, [3]);
  assert.deepEqual(m.cancel, [2]);
  assert.deepEqual(m.jobs, ['נתח את כולם']);
  assert.equal(JSON.parse(m.schedule[0]).days[0], 0);
  assert.equal(backgroundReply(reply), 'בסדר.');
});

test('open items: numbered, optional date, closed ones move to the closed list', () => {
  const p = fresh();
  const a = addOpen(p, 'לחכות לתשובה מדני | 2026-12-20', at('10:00'));
  const b = addOpen(p, 'להזמין משקולות', at('10:00'));
  assert.deepEqual([a.id, a.due, b.id, b.due], [1, '2026-12-20', 2, undefined]);
  assert.equal(addOpen(p, ' | 2026-12-20'), null);
  assert.equal(closeOpen(p, 1, at('11:00')).text, 'לחכות לתשובה מדני');
  assert.equal(closeOpen(p, 1), null);
  const block = openBlock(p);
  assert.match(block, /#2 להזמין משקולות/);
  assert.match(block, /<נסגרו_לאחרונה>\n#1 לחכות לתשובה מדני \(נסגר 2026-12-15\)/);
});

test('scheduled tasks are checked before they are kept', () => {
  const ok = validateTask('{"title":"סיכום שבועי","prompt":"תסכם","time":"08:00","days":[0, 0]}', at('10:00'));
  assert.deepEqual(ok.task, { title: 'סיכום שבועי', prompt: 'תסכם', time: '08:00', days: [0] });
  assert.match(validateTask('not json').error, /לקרוא/);
  assert.match(validateTask({ title: 't', prompt: 'p', time: '25:00' }).error, /שעה/);
  assert.match(validateTask({ title: 't', prompt: 'p', time: '08:00', days: [7] }).error, /ימים/);
  assert.match(validateTask({ title: 't', prompt: 'p', time: '08:00', date: '2026-12-14' }, at('10:00')).error, /עבר/);
  assert.ok(validateTask({ title: 't', prompt: 'p', time: '18:00', date: '2026-12-15' }, at('10:00')).task);
});

test('a weekly task runs on its day, once, and up to 3 hours late', () => {
  const p = fresh();
  const { task } = addTask(p, { title: 'סיכום', prompt: 'p', time: '08:00', days: [0] }); // Sunday
  const sunday = '2026-12-20';
  assert.equal(dueTask(p, cfg, at('07:59', sunday)), null);
  assert.equal(dueTask(p, cfg, at('08:00', sunday)).id, task.id);
  assert.equal(dueTask(p, cfg, at('11:00', sunday)), null);
  assert.equal(dueTask(p, cfg, at('08:00', '2026-12-21')), null, 'Monday');
  taskRan(p, task, at('08:00', sunday));
  assert.equal(dueTask(p, cfg, at('09:00', sunday)), null);
  p.paused = true;
  assert.equal(dueTask(p, cfg, at('08:00', '2026-12-27')), null, 'paused');
});

test('a one-time task runs once and is gone', () => {
  const p = fresh();
  const { task } = addTask(p, { title: 'מעקב', prompt: 'p', time: '18:00', date: '2026-12-16' });
  assert.equal(whenLabel(task), 'ב-16/12 ב-18:00');
  assert.equal(dueTask(p, cfg, at('18:00', '2026-12-15')), null);
  assert.equal(dueTask(p, cfg, at('18:00', '2026-12-16')).id, task.id);
  taskRan(p, task, at('18:00', '2026-12-16'));
  assert.equal(p.tasks.length, 0);
});

test('task list, labels and cancel', () => {
  const p = fresh();
  assert.equal(tasksList(p), 'אין משימות מתוזמנות.');
  addTask(p, { title: 'א', prompt: 'p', time: '07:00' });
  addTask(p, { title: 'ב', prompt: 'p', time: '08:00', days: [0, 4] });
  assert.match(tasksList(p), /#1 א: כל יום ב-07:00\n#2 ב: כל יום ראשון, חמישי ב-08:00/);
  assert.equal(cancelTask(p, 1).title, 'א');
  assert.equal(cancelTask(p, 1), null);
  for (let i = 0; i < 19; i++) addTask(p, { title: 'x', prompt: 'p', time: '08:00' });
  assert.match(addTask(p, { title: 'y', prompt: 'p', time: '08:00' }).error, /20/);
});

test('jobs are numbered and removed when finished', () => {
  const p = fresh();
  const a = addJob(p, 'א');
  const b = addJob(p, 'ב');
  finishJob(p, a.id);
  assert.deepEqual(p.jobs.map((j) => j.id), [b.id]);
});

test('templates fill any named value, even one with $ in it', () => {
  assert.equal(fillTemplate('#{{ID}} {{TASK}} {{OPEN}}', { today: '', memory: '', open: 'O', id: 3, task: 'עלות $1' }), '#3 עלות $1 O');
});

test('an alert from mail counts toward the cap but is not carried into the session', () => {
  const p = fresh();
  recordUrgent(p, 'mail-t1', '🔴📧 מייל', at('10:00'), { carry: false });
  assert.equal(p.urgent.count, 1);
  assert.equal(withAlerts(p, 'שלום'), 'שלום');
  assert.equal(backgroundReply('x [[MAIL: q]]'), 'x');
});

test('the weekly summary: Friday from 08:00, up to 3 hours late, once, not when paused', () => {
  const p = fresh();
  const friday = '2026-12-18';
  assert.equal(cfg.weeklyDay, 5);
  assert.equal(weeklyDue(p, cfg, at('07:59', friday)), false);
  assert.equal(weeklyDue(p, cfg, at('08:00', friday)), true);
  assert.equal(weeklyDue(p, cfg, at('11:00', friday)), false);
  assert.equal(weeklyDue(p, cfg, at('08:00', '2026-12-17')), false, 'Thursday');
  p.lastWeeklyDate = friday;
  assert.equal(weeklyDue(p, cfg, at('09:00', friday)), false);
  const q = fresh();
  q.paused = true;
  assert.equal(weeklyDue(q, cfg, at('08:00', friday)), false);
  assert.equal(proactiveConfig({ PROACTIVE_WEEKLY_DAY: '0', PROACTIVE_WEEKLY_AT: '19:00' }).weeklyAt, '19:00');
  assert.equal(parseCommand('/שבועי'), 'weekly');
});

test('the week as the bot saw it: closed items and decisions of the last 7 days only', () => {
  const p = fresh();
  addOpen(p, 'ישן', at('10:00', '2026-12-01'));
  addOpen(p, 'חדש', at('10:00', '2026-12-14'));
  addOpen(p, 'עדיין פתוח', at('10:00', '2026-12-14'));
  closeOpen(p, 1, at('10:00', '2026-12-05'));
  closeOpen(p, 2, at('10:00', '2026-12-16'));
  recordUrgent(p, 'k', 't', at('10:00', '2026-12-16'));
  const memory = '- 2026-12-01: ישנה\n- 2026-12-15: פחות התראות תזונה';
  const week = weekActivity(p, memory, at('08:00', '2026-12-18'));
  assert.match(week, /#2 חדש \(נסגר 2026-12-16\)/);
  assert.doesNotMatch(week, /#1 ישן/);
  assert.match(week, /פחות התראות תזונה/);
  assert.doesNotMatch(week, /ישנה/);
  assert.match(week, /התראות דחופות שנשלחו השבוע: 1\. פריטים פתוחים: 1\./);
});

import { selfDescription } from '../src/proactive.js';

test('the agent is told the real schedule, so "when is the brief?" has an answer', () => {
  const cfg = proactiveConfig({ PROACTIVE_BRIEF_AT: '07:30', PROACTIVE_WEEKLY_DAY: '5', PROACTIVE_WEEKLY_AT: '08:00' });
  const p = proactiveState({});
  const text = selfDescription(p, cfg, { mail: true, drive: true, defaultAccount: 'me@x.com', otherAccounts: ['biz@x.com', 'me@x.com'] });
  assert.match(text, /תדריך בוקר: כל יום ב-07:30/);
  assert.match(text, /כל 6 שעות בין 09:00 ל-22:00/);
  assert.match(text, /כל יום שישי ב-08:00/);
  assert.match(text, /מייל שמחכה לתשובה/);
  assert.match(text, /מהחשבון me@x\.com\. biz@x\.com רק כששחף מבקש/);
  assert.match(text, /אין משימות מתוזמנות/);
  assert.equal(selfDescription(p, cfg), selfDescription(p, cfg), 'the same settings give the same text, so the prompt is not resent');
  p.paused = true;
  assert.match(selfDescription(p, cfg), /מושהה/);
  assert.match(selfDescription(p, proactiveConfig({ PROACTIVE: 'off' })), /כבוי/);
  assert.doesNotMatch(selfDescription(proactiveState({}), cfg), /מייל/, 'no Google link: no mail promised');
});

test('the agent is told everything it can do, from what is really connected', () => {
  const cfg = proactiveConfig({});
  const text = selfDescription(proactiveState({}), cfg, {
    mail: true, drive: true, editing: true, defaultAccount: 'me@x.com', otherAccounts: ['biz@x.com', 'me@x.com'],
    servers: ['shahaf-fit-agent', 'mentally-coach'], skills: [{ name: 'add-food-product', about: 'הוספת מוצר' }],
  });
  for (const part of [/כל מה שאתה יודע לעשות/, /יומן Google/, /mentally-coach/, /הודעות קוליות/, /חיפוש ברשת/,
    /מייל: קריאה בלבד.*me@x\.com; biz@x\.com רק כששחף מבקש/, /כן ע<מספר>/, /add-food-product \(הוספת מוצר\)/,
    /אל תענה "אני לא יודע"/, /תדריך בוקר: כל יום ב-07:30/]) assert.match(text, part);
  const bare = selfDescription(proactiveState({}), cfg, { servers: [] });
  assert.doesNotMatch(bare, /יומן Google|מייל:|דרייב:|סקילים/, 'nothing promised that is not connected');
  assert.match(selfDescription(proactiveState({}), proactiveConfig({ PROACTIVE: 'off' }), { servers: ['mentally-coach'] }), /כל מה שאתה יודע[\s\S]*כבוי/);
});

test('a failed brief: retry after the usage limit resets, else in half an hour, never at night', async () => {
  const { nextBriefRetry, limitResetMinutes, briefRetryDue, israelClock, BRIEF_RETRIES } = await import('../src/proactive.js');
  // 07:30 in Israel on 17/12/2026 (UTC+2)
  const at0730 = Date.UTC(2026, 11, 17, 5, 30);
  const limit = "You've hit your weekly limit · resets 5pm (Asia/Jerusalem)";
  assert.equal(limitResetMinutes(limit), 17 * 60);
  assert.equal(limitResetMinutes('resets 5:30 pm'), 17 * 60 + 30);
  assert.equal(limitResetMinutes('resets 9am'), 9 * 60);
  assert.equal(limitResetMinutes('Connection Closed'), null);
  assert.equal(israelClock(nextBriefRetry(limit, { now: at0730 })), '17:05', 'a few minutes after the limit resets');
  assert.equal(israelClock(nextBriefRetry('timeout', { now: at0730 })), '08:00', 'anything else: half an hour');
  assert.equal(nextBriefRetry('timeout', { now: at0730, tries: BRIEF_RETRIES + 1 }), null, 'tries run out');
  assert.equal(nextBriefRetry('resets 11pm', { now: at0730 }), null, 'not after 21:00');
  assert.equal(nextBriefRetry('timeout', { now: Date.UTC(2026, 11, 17, 18, 45) }), null, '20:45 + 30 min is past 21:00');

  const cfg = proactiveConfig({});
  const p = proactiveState({});
  p.briefRetry = { date: '2026-12-17', at: at0730 + 30 * 60e3, tries: 1, parts: ['brief'] };
  assert.equal(briefRetryDue(p, cfg, at0730), false, 'not yet');
  assert.equal(briefRetryDue(p, cfg, at0730 + 31 * 60e3), true);
  assert.equal(briefRetryDue(p, cfg, at0730 + 24 * 3600e3), false, 'a retry from yesterday is dropped');
  p.paused = true;
  assert.equal(briefRetryDue(p, cfg, at0730 + 31 * 60e3), false, 'paused means no retry');
  assert.equal(briefRetryDue(proactiveState({}), cfg, at0730), false);
  assert.equal(briefRetryDue(p, proactiveConfig({ PROACTIVE: 'off' }), at0730 + 31 * 60e3), false);
});

test('a pending retry shows in /סטטוס and the agent knows retries exist', () => {
  const cfg = proactiveConfig({});
  const p = proactiveState({});
  p.briefRetry = { date: '2026-12-17', at: Date.UTC(2026, 11, 17, 15, 5), tries: 1, parts: ['brief'] };
  assert.match(String(statusLines(p, cfg, '', Date.UTC(2026, 11, 17, 6))), /נכשל, ניסיון חוזר ב-17:05/);
  assert.match(selfDescription(p, cfg, {}), /ניסיונות חוזרים באותו יום/);
});
