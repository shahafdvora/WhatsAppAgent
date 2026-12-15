// The proactive side of the bot: a morning brief, and a rare urgent alert in
// between. Everything here is decisions and text, with no WhatsApp socket and
// no Claude call, so it can be tested on its own. index.js does the sending.
//
// The rules שחף set (15/12/2026):
// • One brief a day, at 07:30. Nothing else during the day unless it is truly
//   urgent, and then at most 2 a day.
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
    checkEveryHours: num(env.PROACTIVE_CHECK_HOURS, 3),
    checkFrom: time(env.PROACTIVE_CHECK_FROM, '09:00'),
    checkTo: time(env.PROACTIVE_CHECK_TO, '21:00'),
    maxUrgentPerDay: num(env.PROACTIVE_MAX_URGENT, 2),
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
  p.lastCheckAt ??= 0;
  p.urgent ??= { date: null, count: 0 };
  p.alertKeys ??= [];
  p.unseenAlerts ??= [];
  return p;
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

/** Counts an alert that was sent, and keeps it for the next turn of the conversation. */
export function recordUrgent(p, key, text, now = Date.now()) {
  const { date } = israelNow(now);
  p.urgent = { date, count: urgentToday(p, now) + 1 };
  p.alertKeys = [...p.alertKeys.filter((a) => now - a.at < 7 * DAY), { key, at: now }];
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
  return `[הודעת מערכת מהגשר, לא משחף: מאז ההודעה הקודמת שלחת לו את ההתראות הדחופות האלה מבדיקת רקע.]\n${alerts}\n\n${text}`;
}

/** /השהה, /המשך, /תדריך, /סטטוס, or null. */
export function parseCommand(text) {
  const m = String(text || '').trim().match(/^\/(השהה|המשך|תדריך|סטטוס)[\s.!]*$/);
  return m ? { השהה: 'pause', המשך: 'resume', תדריך: 'brief', סטטוס: 'status' }[m[1]] : null;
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

/** Pulls [[REMEMBER: …]] out of a reply. */
export function takeRemember(reply) {
  const notes = [];
  const text = String(reply ?? '')
    .replace(/\[\[REMEMBER:\s*([\s\S]+?)\s*\]\]/g, (_, n) => {
      const one = n.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE);
      if (one) notes.push(one);
      return '';
    })
    .trim();
  return { text, notes: notes.slice(0, 5) };
}

/**
 * What a background turn may send: no memory notes (a note must come from a
 * turn שחף started) and no web lookups (nobody asked a question).
 */
export function backgroundReply(reply) {
  return takeRemember(reply).text.replace(/\[\[WEB:\s*[\s\S]+?\]\]/g, '').trim();
}

// ---- Prompts ----

/** Fills {{TODAY}} and {{MEMORY}} in a template. */
export function fillTemplate(template, { today, memory }) {
  return template
    .replace(/\r\n/g, '\n')
    .replace(/\{\{TODAY\}\}/g, today)
    .replace(/\{\{MEMORY\}\}/g, memory.trim() || '(ריק: עדיין אין העדפות שמורות)');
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
    `תדריך בוקר: כל יום ב-${cfg.briefAt}${p.lastBriefDate === date ? ' (היום כבר נשלח)' : ''}.`,
    cfg.checkEveryHours && cfg.maxUrgentPerDay
      ? `בדיקה דחופה: כל ${cfg.checkEveryHours} שעות בין ${cfg.checkFrom} ל-${cfg.checkTo}. נשלחו היום ${urgentToday(p, now)} מתוך ${cfg.maxUrgentPerDay}.`
      : 'בדיקות דחופות: כבויות.',
  ];
  const notes = memory.split('\n').filter(Boolean);
  lines.push(notes.length ? `העדפות שמורות: ${notes.length} (בקובץ ${MEMORY_FILE}).` : 'אין עדיין העדפות שמורות.');
  return lines.join('\n');
}
