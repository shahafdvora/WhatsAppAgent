// "X just opened the app": a line to שחף when a trainee signs in.
//
// No Claude call: one Firestore read every few minutes, compared with what was
// seen last time. The bridge has no Firestore access of its own, so the read
// runs in a child process with the fit-agent's code and key.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { israelClock, israelNow } from './proactive.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LOGIN_CHECK_MS = 5 * 60 * 1000;
const FROM = 8 * 60;
const TO = 22 * 60;
const DAY = 24 * 60 * 60 * 1000;

/** The part of the proactive state that belongs to this. On until שחף says otherwise. */
export function loginState(p) {
  p.logins ??= { on: true, ignore: [], seen: null, told: {} };
  return p.logins;
}

/** Checks run 08:00 to 22:00; a later sign-in is told in the morning, with its time. */
export function loginsDue(p, cfg, now = Date.now()) {
  if (!cfg.enabled || p.paused || !loginState(p).on) return false;
  const { minutes } = israelNow(now);
  return minutes >= FROM && minutes < TO;
}

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * Who signed in since the last check: { fresh, commit }. commit() records it,
 * and is called only once the message went out, so a failed send is not lost.
 * The first check ever only learns where everyone stands. One line per trainee
 * a day: opening the app five times is not five messages.
 */
export function newLogins(p, logins, now = Date.now()) {
  const s = loginState(p);
  const fresh = [];
  if (s.seen) {
    for (const { id, name, at } of logins) {
      if (!(at > (s.seen[id] ?? 0)) || now - at > 2 * DAY) continue;
      if (s.ignore.includes(norm(name)) || s.told[id] === israelNow(at).date) continue;
      fresh.push({ id, name: norm(name), at });
    }
  }
  fresh.sort((a, b) => a.at - b.at);
  return {
    fresh,
    commit() {
      s.seen = Object.fromEntries(logins.map(({ id, at }) => [id, at]));
      for (const f of fresh) s.told[f.id] = israelNow(f.at).date;
    },
  };
}

export function loginText(fresh, now = Date.now()) {
  const today = israelNow(now).date;
  const yesterday = israelNow(now - DAY).date;
  const when = (at) => {
    const { date } = israelNow(at);
    const day = date === today ? '' : date === yesterday ? 'אתמול ' : `ב-${date.slice(8)}/${date.slice(5, 7)} `;
    return `${day}ב-${israelClock(at)}`;
  };
  return fresh.map((f) => `🟢 ${f.name}: כניסה לאפליקציה ${when(f.at)}`).join('\n');
}

/**
 * [[LOGINS: on | off | ignore <name> | watch <name>]] from the agent.
 * Returns the line that confirms it.
 */
export function applyLogins(p, raw) {
  const s = loginState(p);
  const [, verb, rest] = norm(raw).match(/^(on|off|ignore|watch)\b\s*(.*)$/i) || [];
  const name = norm(rest);
  switch ((verb || '').toLowerCase()) {
    case 'on':
      if (!s.on) s.seen = null; // what happened while it was off is not news
      s.on = true;
      return '🟢 התראות כניסה לאפליקציה פעילות.';
    case 'off':
      s.on = false;
      return '🔕 התראות כניסה לאפליקציה כבויות.';
    case 'ignore':
      if (!name) break;
      if (!s.ignore.includes(name)) s.ignore = [...s.ignore, name].slice(-50);
      return `🔕 בלי התראות כניסה על ${name}.`;
    case 'watch':
      if (!name) break;
      s.ignore = s.ignore.filter((n) => n !== name);
      return `🟢 התראות הכניסה על ${name} חזרו.`;
    default:
  }
  return '⚠️ לא הבנתי את השינוי בהתראות הכניסה.';
}

/** How it is set now, for the agent's own instructions. */
export function loginsLine(p) {
  const s = loginState(p);
  if (!s.on) return '• התראות כניסה לאפליקציה: כבויות.';
  return '• התראות כניסה: כשמתאמן נכנס לאפליקציה נשלחת שורה לשחף (בדיקה כל 5 דקות בין 08:00 ל-22:00, פעם ביום לכל מתאמן)'
    + `${s.ignore.length ? `. בלי התראה על: ${s.ignore.join(', ')}` : ''}.`;
}

/** The fit-agent's folder and environment, from the same mcp.json the CLI reads. */
export function fitAgent(root, { readFile = fs.readFileSync } = {}) {
  try {
    const spec = JSON.parse(readFile(path.join(root, 'mcp.json'), 'utf8')).mcpServers['shahaf-fit-agent'];
    const entry = spec.args.find((a) => !a.startsWith('-'));
    // "${VAR:-}" is filled in by the CLI; here the variable itself is inherited.
    const env = Object.fromEntries(Object.entries(spec.env || {}).filter(([, v]) => !String(v).includes('${')));
    return { dir: path.dirname(path.dirname(path.resolve(root, entry))), env };
  } catch {
    return null;
  }
}

/** Every trainee's last sign-in: [{ id, name, at }]. */
export function readLogins({ dir, env }, { timeoutMs = 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'tool', 'read-logins.mjs'), dir],
      { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(err.trim().slice(0, 200) || 'the read did not finish in time'));
      try {
        return resolve(JSON.parse(out));
      } catch (e) {
        return reject(e);
      }
    });
  });
}
