// The proactive side of the bot: a morning brief, and a rare urgent alert in
// between. Everything here is decisions and text, with no WhatsApp socket and
// no Claude call, so it can be tested on its own. index.js does the sending.
//
// The rules שחף set (15/12/2026):
// • One brief a day, at 07:30. Nothing else during the day unless it is truly
//   urgent, and then at most 5 a day (raised from 2 the same day).
// • The agent only reads and prepares. Anything that sends, writes, deletes or
//   costs money waits for "כן <מספר>" from him. That is enforced twice: the
//   background turns run with read-only tools only, and prompt.md tells the
//   agent the same for the turns that do have write tools.
// • His preferences and decisions are kept in a memory file the background
//   turns read every time.

import fs from 'node:fs';
import path from 'node:path';

export const TZ = 'Asia/Jerusalem';
const DAY = 24 * 60 * 60 * 1000;

/** Settings from .env, with the defaults שחף asked for. */
export function proactiveConfig(env = process.env) {
  const time = (v, d) => (/^\d{1,2}:\d{2}$/.test(String(v || '').trim()) ? String(v).trim() : d);
  const num = (v, d) => {
    const n = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
  };
  return {
    enabled: !/^(off|false|0|no)$/i.test(String(env.PROACTIVE || '').trim()),
    briefAt: time(env.PROACTIVE_BRIEF_AT, '07:30'),
    // A bot that was down at 07:30 still sends the brief if it is back by then.
    briefLateUntil: time(env.PROACTIVE_BRIEF_LATE_UNTIL, '11:00'),
    // Urgent checks between these hours only. 0 hours turns them off.
    checkEveryHours: num(env.PROACTIVE_CHECK_HOURS, 6),
    checkFrom: time(env.PROACTIVE_CHECK_FROM, '09:00'),
    checkTo: time(env.PROACTIVE_CHECK_TO, '22:00'),
    maxUrgentPerDay: num(env.PROACTIVE_MAX_URGENT, 5),
    // The weekly summary with lessons learned: Friday (5) morning by default.
    weeklyDay: Math.min(6, Math.floor(num(env.PROACTIVE_WEEKLY_DAY, 5))),
    weeklyAt: time(env.PROACTIVE_WEEKLY_AT, '08:00'),
  };
}

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** { date: 'YYYY-MM-DD', minutes } in Israel, whatever the server's own zone. */
export function israelNow(now = Date.now()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(now)).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** The proactive part of state.json, created on first use. */
export function proactiveState(state) {
  state.proactive ||= {};
  const p = state.proactive;
  p.paused ??= false;
  p.lastBriefDate ??= null;
  p.briefRetry ??= null;
  p.lastWeeklyDate ??= null;
  p.lastCheckAt ??= 0;
  p.urgent ??= { date: null, count: 0 };
  p.alertKeys ??= [];
  p.unseenAlerts ??= [];
  p.tasks ??= [];
  p.nextTaskId ??= 1;
  p.jobs ??= [];
  p.nextJobId ??= 1;
  p.open ??= [];
  p.closed ??= [];
  p.nextOpenId ??= 1;
  return p;
}

// A brief that failed is tried again, later the same day: at most this many
// tries after the first, and never after this hour (a brief at night helps
// nobody). Claude's usage limit names its reset time, so that wait is used;
// anything else waits half an hour.
export const BRIEF_RETRIES = 3;
const BRIEF_RETRY_UNTIL = '21:00';
const BRIEF_RETRY_WAIT_MIN = 30;

/** The reset time a usage-limit error names ("resets 5pm", "resets 5:30 pm"), in minutes of the day, or null. */
export function limitResetMinutes(message) {
  const m = String(message || '').match(/resets\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if ((m[3] || '').toLowerCase() === 'pm') h += 12;
  else if (!m[3]) h = Number(m[1]);
  if (h > 23) return null;
  return h * 60 + Number(m[2] || 0);
}

/**
 * When to try a failed brief again: a time (ms) later today, or null when no
 * try is left. tries counts the failed attempts so far, the first included.
 */
export function nextBriefRetry(error, { now = Date.now(), tries = 1 } = {}) {
  if (tries > BRIEF_RETRIES) return null;
  const { minutes } = israelNow(now);
  const reset = limitResetMinutes(error);
  let wait = BRIEF_RETRY_WAIT_MIN;
  if (reset !== null && reset > minutes) wait = reset - minutes + 5; // a few minutes after the reset
  if (minutes + wait >= toMinutes(BRIEF_RETRY_UNTIL)) return null;
  return now + wait * 60 * 1000;
}

/** Whether a failed brief's next try is due now. */
export function briefRetryDue(p, cfg, now = Date.now()) {
  if (!cfg.enabled || p.paused || !p.briefRetry) return false;
  return p.briefRetry.date === israelNow(now).date && now >= p.briefRetry.at;
}

/** HH:MM in Israel of a moment, for "I'll try again at …". */
export function israelClock(ms) {
  const m = israelNow(ms).minutes;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** Whether the morning brief should go out now. */
export function briefDue(p, cfg, now = Date.now()) {
  if (!cfg.enabled || p.paused) return false;
  const { date, minutes } = israelNow(now);
  if (p.lastBriefDate === date) return false;
  return minutes >= toMinutes(cfg.briefAt) && minutes < toMinutes(cfg.briefLateUntil);
}

function urgentToday(p, now) {
  const { date } = israelNow(now);
  return p.urgent.date === date ? p.urgent.count : 0;
}

/**
 * Whether to run an urgent check now. Not before the brief has gone out, not
 * outside the hours, and not once today's urgent messages are used up: a check
 * whose finding could not be sent is a Claude call wasted.
 */
export function checkDue(p, cfg, now = Date.now()) {
  if (!cfg.enabled || p.paused || !cfg.checkEveryHours || !cfg.maxUrgentPerDay) return false;
  const { date, minutes } = israelNow(now);
  if (minutes < toMinutes(cfg.checkFrom) || minutes >= toMinutes(cfg.checkTo)) return false;
  if (p.lastBriefDate !== date && minutes < toMinutes(cfg.briefLateUntil)) return false;
  if (urgentToday(p, now) >= cfg.maxUrgentPerDay) return false;
  return now - (p.lastCheckAt || 0) >= cfg.checkEveryHours * 60 * 60 * 1000;
}

/** Whether an alert with this key may go out: under today's cap, and not sent in the last week. */
export function urgentAllowed(p, cfg, key, now = Date.now()) {
  if (urgentToday(p, now) >= cfg.maxUrgentPerDay) return false;
  return !p.alertKeys.some((a) => a.key === key && now - a.at < 7 * DAY);
}

/**
 * Counts an alert that was sent, and keeps it for the next turn of the
 * conversation, unless carry is false: an alert written from mail stays out
 * of the session that has the fit-agent tools.
 */
export function recordUrgent(p, key, text, now = Date.now(), { carry = true } = {}) {
  const { date } = israelNow(now);
  p.urgent = { date, count: urgentToday(p, now) + 1 };
  p.alertKeys = [...p.alertKeys.filter((a) => now - a.at < 7 * DAY), { key, at: now }];
  if (carry) carryNotice(p, text);
}

/** Something sent outside the conversation, for its next turn to know about. */
export function carryNotice(p, text) {
  p.unseenAlerts = [...p.unseenAlerts, text].slice(-5);
}

/**
 * Alerts went out from a separate check, outside the conversation. The next
 * turn carries them, so "כן 1" after an alert means what שחף saw.
 */
export function withAlerts(p, text) {
  if (!p.unseenAlerts.length) return text;
  const alerts = p.unseenAlerts.map((a) => `<התראה>\n${a}\n</התראה>`).join('\n');
  p.unseenAlerts = [];
  return `[הודעת מערכת מהגשר, לא משחף: מאז ההודעה הקודמת נשלחו לו ההודעות האלה מבדיקות ומשימות ברקע.]\n${alerts}\n\n${text}`;
}

/** /השהה, /המשך, /תדריך, /שבועי, /סטטוס, /משימות, or null. */
export function parseCommand(text) {
  const m = String(text || '').trim().match(/^\/(השהה|המשך|תדריך|שבועי|סטטוס|משימות)[\s.!]*$/);
  return m
    ? { השהה: 'pause', המשך: 'resume', תדריך: 'brief', שבועי: 'weekly', סטטוס: 'status', משימות: 'tasks' }[m[1]]
    : null;
}

// ---- Weekly summary ----

/** Whether the weekly summary should go out now: its day, from its time, up to 3 hours late, once. */
export function weeklyDue(p, cfg, now = Date.now()) {
  if (!cfg.enabled || p.paused) return false;
  const { date, minutes } = israelNow(now);
  if (p.lastWeeklyDate === date || weekday(date) !== cfg.weeklyDay) return false;
  const at = toMinutes(cfg.weeklyAt);
  return minutes >= at && minutes < at + TASK_LATE_MIN;
}

/**
 * What the bot itself saw this week, for the summary: items closed, items
 * still open, decisions and preferences שחף gave, and how many alerts went out.
 * The agent adds the trainees and the calendar from its own tools.
 */
export function weekActivity(p, memory, now = Date.now()) {
  const since = israelNow(now - 7 * DAY).date;
  const closed = p.closed.filter((o) => o.closed >= since).map((o) => `• #${o.id} ${o.text} (נסגר ${o.closed})`);
  const notes = memory.split('\n').filter((l) => (l.match(/^- (\d{4}-\d{2}-\d{2}):/)?.[1] || '') >= since);
  const alerts = p.alertKeys.filter((a) => now - a.at < 7 * DAY).length;
  return [
    `<נסגרו_השבוע>\n${closed.join('\n') || '(אין)'}\n</נסגרו_השבוע>`,
    `<החלטות_והעדפות_השבוע>\n${notes.join('\n') || '(אין)'}\n</החלטות_והעדפות_השבוע>`,
    `התראות דחופות שנשלחו השבוע: ${alerts}. פריטים פתוחים: ${p.open.length}. משימות מתוזמנות: ${p.tasks.length}.`,
  ].join('\n');
}

// ---- Memory ----
// A plain file שחף can read and edit himself. It holds his preferences and
// decisions ("פחות מזה", "תפסיק לבדוק X", "לא 2: ..."), in his words or the
// agent's summary of them. The agent cannot write files, so it asks the bridge
// with [[REMEMBER: …]].

export const MEMORY_FILE = 'proactive-memory.md';
const MAX_NOTE = 300;
const MAX_NOTES = 80;
const HEADER = '# זיכרון הסוכן הפרואקטיבי\n'
  + '# העדפות והחלטות של שחף. הבוט מוסיף שורות לבד, ומותר לערוך ולמחוק ידנית.\n';

export const memoryPath = (root) => path.join(root, MEMORY_FILE);

export function readMemory(root) {
  try {
    return fs.readFileSync(memoryPath(root), 'utf8')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .join('\n');
  } catch {
    return '';
  }
}

/** Adds notes, dated, keeping the newest MAX_NOTES. */
export function appendMemory(root, notes, now = Date.now()) {
  if (!notes.length) return;
  const { date } = israelNow(now);
  const lines = [...readMemory(root).split('\n').filter(Boolean), ...notes.map((n) => `- ${date}: ${n}`)];
  fs.writeFileSync(memoryPath(root), HEADER + lines.slice(-MAX_NOTES).join('\n') + '\n');
}

// Every instruction the agent can give the bridge, other than [[WEB]],
// [[IMAGE]] and [[FILE]]. Only a turn שחף started may use them.
const MARKERS = ['REMEMBER', 'OPEN', 'CLOSED', 'SCHEDULE', 'CANCEL_TASK', 'JOB', 'LOGINS'];
const MARKER_RE = new RegExp(`\\[\\[(${MARKERS.join('|')}):\\s*([\\s\\S]+?)\\s*\\]\\]`, 'g');

/** Pulls every bridge marker out of a reply: { text, remember, open, closed, schedule, cancel, jobs }. */
export function takeMarkers(reply) {
  const out = { remember: [], open: [], closed: [], schedule: [], cancel: [], jobs: [], logins: [] };
  const key = { REMEMBER: 'remember', OPEN: 'open', CLOSED: 'closed', SCHEDULE: 'schedule', CANCEL_TASK: 'cancel', JOB: 'jobs', LOGINS: 'logins' };
  const text = String(reply ?? '')
    .replace(MARKER_RE, (_, kind, body) => {
      out[key[kind]].push(kind === 'SCHEDULE' || kind === 'JOB' ? body.trim() : body.replace(/\s+/g, ' ').trim());
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  out.remember = out.remember.filter(Boolean).map((n) => n.slice(0, MAX_NOTE)).slice(0, 5);
  out.open = out.open.filter(Boolean).slice(0, 5);
  out.closed = out.closed.map((c) => Number(String(c).replace(/^#/, ''))).filter(Number.isInteger).slice(0, 10);
  out.cancel = out.cancel.map((c) => Number(String(c).replace(/^#/, ''))).filter(Number.isInteger).slice(0, 10);
  out.logins = out.logins.filter(Boolean).slice(0, 5);
  out.schedule = out.schedule.slice(0, 3);
  out.jobs = out.jobs.filter(Boolean).map((j) => j.slice(0, 2000)).slice(0, 2);
  return { text, ...out };
}

/** Pulls [[REMEMBER: …]] out of a reply (kept for callers that need only that). */
export function takeRemember(reply) {
  const { text, remember } = takeMarkers(reply);
  return { text, notes: remember };
}

/**
 * What a background turn may send: no bridge markers (memory, tasks and jobs
 * come only from a turn שחף started) and no web, mail or Drive lookups (nobody asked).
 */
export function backgroundReply(reply) {
  return takeMarkers(reply).text.replace(/\[\[(WEB|MAIL|DRIVE):\s*[\s\S]+?\]\]/g, '').trim();
}

// ---- Open items: what is still open, and what was closed ----
// "[[OPEN: לבדוק עם דני את הברך | 2026-12-20]]" adds one, with an optional
// date to raise it by. "[[CLOSED: 3]]" closes #3. The brief sees both lists,
// so it raises what is due and does not raise what is done.

const MAX_OPEN = 30;

export function addOpen(p, raw, now = Date.now()) {
  const [what, due] = String(raw).split('|').map((x) => x.trim());
  if (!what) return null;
  const item = { id: p.nextOpenId++, text: what.slice(0, 200), since: israelNow(now).date };
  if (/^\d{4}-\d{2}-\d{2}$/.test(due || '')) item.due = due;
  p.open = [...p.open, item].slice(-MAX_OPEN);
  return item;
}

export function closeOpen(p, id, now = Date.now()) {
  const item = p.open.find((o) => o.id === id);
  if (!item) return null;
  p.open = p.open.filter((o) => o.id !== id);
  p.closed = [...p.closed, { ...item, closed: israelNow(now).date }].slice(-20);
  return item;
}

/** The open items, and the last few closed, as text for a prompt. */
export function openBlock(p) {
  const open = p.open.map((o) => `#${o.id} ${o.text} (מ-${o.since}${o.due ? `, להעלות עד ${o.due}` : ''})`);
  const closed = p.closed.slice(-5).map((o) => `#${o.id} ${o.text} (נסגר ${o.closed})`);
  return `<פתוחים>\n${open.join('\n') || '(אין)'}\n</פתוחים>\n<נסגרו_לאחרונה>\n${closed.join('\n') || '(אין)'}\n</נסגרו_לאחרונה>`;
}

// ---- Scheduled tasks ----
// [[SCHEDULE: {"title": "סיכום שבועי", "prompt": "...", "time": "08:00", "days": [0]}]]
// days: 0 = Sunday … 6 = Saturday, left out = every day. "date" instead of
// days makes it run once. A task runs like the brief: read-only, in the
// owner's conversation, so "כן 1" afterwards works.

const MAX_TASKS = 20;
const TASK_LATE_MIN = 180;
const DAY_NAMES = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];

const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();

/** A task from the agent's JSON, checked, or { error }. */
export function validateTask(raw, now = Date.now()) {
  let spec;
  try {
    spec = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { error: 'לא הצלחתי לקרוא את פרטי המשימה' };
  }
  const title = String(spec?.title || '').trim().slice(0, 60);
  const prompt = String(spec?.prompt || '').trim().slice(0, 1000);
  const time = String(spec?.time || '').trim();
  if (!title || !prompt) return { error: 'חסר שם או תוכן למשימה' };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { error: 'שעה לא תקינה' };
  const task = { title, prompt, time };
  if (spec.date !== undefined && spec.date !== null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(spec.date)) return { error: 'תאריך לא תקין' };
    const today = israelNow(now);
    if (spec.date < today.date || (spec.date === today.date && toMinutes(time) + TASK_LATE_MIN <= today.minutes)) {
      return { error: 'המועד כבר עבר' };
    }
    task.date = spec.date;
  } else if (spec.days !== undefined && spec.days !== null) {
    const days = [...new Set((Array.isArray(spec.days) ? spec.days : [spec.days]).map(Number))];
    if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return { error: 'ימים לא תקינים' };
    task.days = days.sort();
  }
  return { task };
}

export function addTask(p, task, now = Date.now()) {
  if (p.tasks.length >= MAX_TASKS) return { error: `יש כבר ${MAX_TASKS} משימות. בטל אחת קודם.` };
  const t = { id: p.nextTaskId++, ...task, created: israelNow(now).date, lastRunDate: null };
  p.tasks.push(t);
  return { task: t };
}

export function cancelTask(p, id) {
  const t = p.tasks.find((x) => x.id === id);
  if (t) p.tasks = p.tasks.filter((x) => x.id !== id);
  return t || null;
}

/** "כל יום ראשון ב-08:00", "ב-20/12 ב-18:00", "כל יום ב-07:00". */
export function whenLabel(t) {
  if (t.date) return `ב-${t.date.slice(8, 10)}/${t.date.slice(5, 7)} ב-${t.time}`;
  if (!t.days || t.days.length === 7) return `כל יום ב-${t.time}`;
  return `כל יום ${t.days.map((d) => DAY_NAMES[d]).join(', ')} ב-${t.time}`;
}

/** The first task due now, if any. Late by up to 3 hours still runs, once. */
export function dueTask(p, cfg, now = Date.now()) {
  if (!cfg.enabled || p.paused) return null;
  const { date, minutes } = israelNow(now);
  return p.tasks.find((t) => {
    if (t.lastRunDate === date) return false;
    if (t.date ? t.date !== date : t.days && !t.days.includes(weekday(date))) return false;
    const at = toMinutes(t.time);
    return minutes >= at && minutes < at + TASK_LATE_MIN;
  }) || null;
}

/** Marks a run; a one-time task is removed. */
export function taskRan(p, t, now = Date.now()) {
  t.lastRunDate = israelNow(now).date;
  if (t.date) p.tasks = p.tasks.filter((x) => x.id !== t.id);
}

export function tasksList(p) {
  if (!p.tasks.length) return 'אין משימות מתוזמנות.';
  return ['*משימות מתוזמנות:*', ...p.tasks.map((t) => `#${t.id} ${t.title}: ${whenLabel(t)}`)].join('\n');
}

// ---- Background jobs ----
// [[JOB: <full, self-contained description>]]: work that takes a while. It
// runs read-only in a fresh session, beside the chat rather than in front of
// it, and the result comes back to שחף with proposals for anything to do.

export function addJob(p, text) {
  const job = { id: p.nextJobId++, text };
  p.jobs = [...p.jobs, job];
  return job;
}

export function finishJob(p, id) {
  p.jobs = p.jobs.filter((j) => j.id !== id);
}

// ---- Prompts ----

/** Fills {{TODAY}}, {{MEMORY}}, {{OPEN}} and any other {{NAME}} given. */
export function fillTemplate(template, { today, memory, open = '', ...rest }) {
  let out = template
    .replace(/\r\n/g, '\n')
    .replace(/\{\{TODAY\}\}/g, () => today)
    .replace(/\{\{MEMORY\}\}/g, () => memory.trim() || '(ריק: עדיין אין העדפות שמורות)')
    .replace(/\{\{OPEN\}\}/g, () => open);
  for (const [k, v] of Object.entries(rest)) out = out.replace(new RegExp(`\\{\\{${k.toUpperCase()}\\}\\}`, 'g'), () => String(v));
  return out;
}

/**
 * The urgent check answers in JSON: {"urgent": false} or
 * {"urgent": true, "key": "...", "text": "..."}. Anything else counts as
 * nothing urgent: when in doubt, it waits for the brief.
 */
export function parseUrgent(raw) {
  let obj;
  try {
    obj = JSON.parse(String(raw || '').match(/\{[\s\S]*\}/)?.[0] || '');
  } catch {
    return null;
  }
  if (obj?.urgent !== true) return null;
  const key = String(obj.key || '').trim().slice(0, 120);
  const text = String(obj.text || '').trim();
  return key && text ? { key, text } : null;
}

/** What /סטטוס shows from the bridge's side. */
export function statusLines(p, cfg, memory, now = Date.now()) {
  const { date } = israelNow(now);
  const lines = [
    p.paused ? '⏸️ *בדיקות הרקע מושהות.* /המשך כדי לחדש.' : '▶️ *בדיקות הרקע פעילות.*',
    `תדריך בוקר: כל יום ב-${cfg.briefAt}${p.briefRetry?.date === date ? ` (נכשל, ניסיון חוזר ב-${israelClock(p.briefRetry.at)})` : p.lastBriefDate === date ? ' (היום כבר נשלח)' : ''}.`,
    `סיכום שבועי עם לקחים: כל יום ${DAY_NAMES[cfg.weeklyDay]} ב-${cfg.weeklyAt}.`,
    cfg.checkEveryHours && cfg.maxUrgentPerDay
      ? `בדיקה דחופה: כל ${cfg.checkEveryHours} שעות בין ${cfg.checkFrom} ל-${cfg.checkTo}. נשלחו היום ${urgentToday(p, now)} מתוך ${cfg.maxUrgentPerDay}.`
      : 'בדיקות דחופות: כבויות.',
  ];
  const notes = memory.split('\n').filter(Boolean);
  lines.push(notes.length ? `העדפות שמורות: ${notes.length} (בקובץ ${MEMORY_FILE}).` : 'אין עדיין העדפות שמורות.');
  lines.push(p.tasks.length ? `משימות מתוזמנות: ${p.tasks.length} (/משימות לרשימה).` : 'אין משימות מתוזמנות.');
  if (p.jobs.length) lines.push(`בעבודה ברקע: ${p.jobs.map((j) => `#${j.id}`).join(', ')}.`);
  lines.push(p.open.length
    ? `*פתוח:*\n${p.open.map((o) => `#${o.id} ${o.text}${o.due ? ` (עד ${o.due})` : ''}`).join('\n')}`
    : 'אין פריטים פתוחים.');
  return lines.join('\n');
}

/**
 * What the bridge does on its own, as it is set up right now, for the agent's
 * instructions. Without it the agent knows there is a brief but not when, and
 * answers "I don't know" to "when is the brief?" (15/12/2026). Built from the
 * real settings, so it cannot drift from them. It changes only when a setting,
 * the pause or the task list changes: each change reaches the open
 * conversation once, like any change to prompt.md.
 */
export function selfDescription(p, cfg, {
  mail = false, drive = false, editing = false, defaultAccount = '', otherAccounts = [], servers = [], skills = [], logins = '',
} = {}) {
  const abilities = capabilities({ mail, drive, editing, defaultAccount, otherAccounts, servers, skills });
  if (!cfg.enabled) {
    return `${abilities}\n\n## מה הגשר עושה בעצמו\nהסוכן היוזם כבוי בהגדרות (PROACTIVE=off): אין תדריך, אין בדיקות ואין סיכום שבועי.`;
  }
  const google = mail || drive;
  const lines = [
    abilities,
    '',
    '## מה הגשר עושה בעצמו, כפי שהוא מוגדר עכשיו',
    'הגשר כותב את זה מההגדרות האמיתיות שלו ומעדכן כשמשהו משתנה. כששחף שואל מתי או מה, ענה מכאן.',
    p.paused ? '• מצב: *מושהה*. שום דבר מהרשימה לא נשלח עד ששחף כותב /המשך.' : '• מצב: פעיל.',
    `• תדריך בוקר: כל יום ב-${cfg.briefAt} (אם הבוט היה למטה, נשלח באיחור עד ${cfg.briefLateUntil}; אם נכשל, עד ${BRIEF_RETRIES} ניסיונות חוזרים באותו יום, עד ${BRIEF_RETRY_UNTIL}). ` +
      'בודק: מתאמנים שלא דיווחו אימון 5 ימים או יותר, יומני תזונה ריקים 3 ימים ברצף, תוכניות שמסתיימות השבוע, ' +
      'אירועים ביומן להיום ולמחר, ופריטים פתוחים שהגיע זמנם. אחריו הודעה על שאלות שלא נענו בקבוצות (אם יש)' +
      (mail ? ', והודעה על מייל שמחכה לתשובה.' : '.'),
    cfg.checkEveryHours && cfg.maxUrgentPerDay
      ? `• בדיקה דחופה: כל ${cfg.checkEveryHours} שעות בין ${cfg.checkFrom} ל-${cfg.checkTo}, על המתאמנים והיומן` +
        `${mail ? ' ועל המייל' : ''}. הודעה נשלחת רק אם משהו לא יכול לחכות לתדריך, עד ${cfg.maxUrgentPerDay} ביום, ואותו עניין לא חוזר בתוך שבוע.`
      : '• בדיקות דחופות: כבויות.',
    `• סיכום שבועי עם לקחים: כל יום ${DAY_NAMES[cfg.weeklyDay]} ב-${cfg.weeklyAt}: העסק, המתאמנים והעבודה של שחף מול השבוע שלפני` +
      `${google ? ', וחלק נפרד ממייל ודרייב' : ''}.`,
    ...(logins ? [logins] : []),
    `• ${tasksList(p).replace(/\n/g, '\n  ')}`,
  ];
  if (google) {
    const others = otherAccounts.filter((a) => a && a !== defaultAccount);
    lines.push(`• גוגל: ${[mail && 'מייל', drive && 'דרייב'].filter(Boolean).join(' ו')}` +
      (defaultAccount ? ` מהחשבון ${defaultAccount}` : '') +
      (others.length ? `. ${others.join(', ')} רק כששחף מבקש אותו בשם.` : '.'));
  }
  lines.push('• השעות והימים נקבעים בהגדרות של הגשר, לא בשיחה. /סטטוס מראה את המצב, /תדריך ו-/שבועי מריצים עכשיו, /השהה ו-/המשך עוצרים ומחזירים.');
  return lines.join('\n');
}

/**
 * Everything the agent can do, from what is really connected: one list, so a
 * question like "what can you do?" is answered in full, not from whatever the
 * last few messages happened to touch. How to use each one is in prompt.md.
 */
export function capabilities({ mail, drive, editing, defaultAccount, otherAccounts = [], servers = [], skills = [] }) {
  const has = (name) => servers.includes(name);
  const others = otherAccounts.filter((a) => a && a !== defaultAccount);
  const account = defaultAccount ? ` (${defaultAccount}${others.length ? `; ${others.join(', ')} רק כששחף מבקש בשם` : ''})` : '';
  const lines = [
    '## כל מה שאתה יודע לעשות',
    'זו הרשימה המלאה והעדכנית. כששחף שואל מה אתה יודע לעשות, מה מתוזמן או אם משהו קיים, ענה ממנה ומהפרק הבא.',
    'אל תענה "אני לא יודע" או "אין לי גישה" על משהו שמופיע כאן.',
  ];
  if (has('shahaf-fit-agent')) {
    lines.push(
      '• מתאמנים (shahaf-fit-agent): פרטים, תוכניות אימון, תזונה, משקל ותמונות התקדמות, היענות, נפח לפי שריר, ' +
        'שליחת תמונות התקדמות ולפני/אחרי, גרפים, דוחות, מנויים, סטטוס, פוש, עריכת תוכניות ויעדים, תבניות, וגיבוי וביטול שינוי (undo_last_change).',
      '• מאגר המזון: חיפוש מוצר, בדיקת כפילויות והוספת מוצר מצילום תווית.',
      '• יומן Google (calendar_*): הצגת אירועים מכל היומנים ששותפו, ויצירה, הזזה ומחיקה אחרי אישור.',
      '• עסק: תמונת מצב, סיכון נטישה ודירוג מתאמנים לבדיקה.',
    );
  }
  if (has('mentally-coach')) {
    lines.push(
      '• אבחון מנטלי (mentally-coach): הנחיות, שאלונים שמולאו ודוח אבחון.',
      '• יצירת תמונה (render_image): תוכנית אימונים, תפריט, טבלה, סיכום או גרף חופשי (קו או עמודות, גם השוואה בין מתאמנים) כתמונה או כ-PDF.',
    );
  }
  lines.push(
    '• תמונות וקבצים: רואה תמונות וקובצי PDF ששחף שולח (תווית, צילום מסך, מסמך, בדיקות).',
    '• הודעות קוליות: מתומללות אוטומטית. בתור של הקלטה יש רק כלים שקוראים.',
    '• חיפוש ברשת: דרך [[WEB: …]], בלי פרטים מזהים של מתאמנים.',
    '• קבוצות וואטסאפ: חיפוש במה שנכתב בקבוצות ושאלות שלא נענו.',
  );
  if (mail) lines.push(`• מייל: קריאה בלבד, דרך [[MAIL: …]]${account}. אי אפשר לשלוח או למחוק.`);
  if (drive) {
    lines.push(`• דרייב: חיפוש וקריאה של קבצים, דרך [[DRIVE: …]]${account}.` +
      (editing ? ' הוספה ועריכה במסמכים וגיליונות רק אחרי "כן ע<מספר>" משחף.' : ''));
  }
  lines.push(
    '• זיכרון העדפות ([[REMEMBER]]), פריטים פתוחים ([[OPEN]]/[[CLOSED]]), משימות מתוזמנות ([[SCHEDULE]]) ' +
      'ועבודות רקע ארוכות ([[JOB]]).',
  );
  if (skills.length) lines.push(`• סקילים: ${skills.map((k) => (k.about ? `${k.name} (${k.about})` : k.name)).join('; ')}.`);
  return lines.join('\n');
}
