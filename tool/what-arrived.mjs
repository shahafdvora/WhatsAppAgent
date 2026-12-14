// What did the bridge actually send the agent?
//
// Every `claude -p` turn is written to a session file under
// ~/.claude/projects/<escaped-cwd>/<session-id>.jsonl. That file holds the
// exact prompt the bridge passed in — so when a reply is surprising, this
// answers "what did the agent see?" from the record instead of from a guess.
//
//   npm run arrived               -- today
//   npm run arrived -- 2026-12-14 -- that day
//   npm run arrived -- 2026-12-14 09:00 10:00
//
// Everything printed is already on this machine, and never leaves it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECTS = path.join(os.homedir(), '.claude', 'projects');

const [day = new Date().toISOString().slice(0, 10), from = '00:00', to = '23:59'] =
  process.argv.slice(2);

if (!fs.existsSync(PROJECTS)) {
  console.error(`לא נמצאה תיקיית הסשנים: ${PROJECTS}`);
  process.exit(1);
}

// Claude Code names a project folder after its working directory, with the
// separators replaced. Match on the folder's own name so a different drive or
// a renamed parent still lines up.
const leaf = path.basename(ROOT).toLowerCase();
const dirs = fs
  .readdirSync(PROJECTS)
  .filter((d) => d.toLowerCase().endsWith(leaf))
  .map((d) => path.join(PROJECTS, d));

// Fall back to every project folder rather than giving up: the bridge may have
// run from a different checkout, and a turn recorded under another folder is
// still the answer to "what did the agent see?".
const searched = dirs.length ? dirs : fs.readdirSync(PROJECTS).map((d) => path.join(PROJECTS, d));
if (!dirs.length) {
  console.log(`אין תיקיית סשנים ששמה נגמר ב-"${leaf}". סורק את כולן.`);
}

function textOfEntry(entry) {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join(' ');
}

const rows = [];
const all = [];
for (const dir of searched) {
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a half-written last line while a turn is in flight
      }
      if (!['user', 'assistant'].includes(entry.type) || !entry.timestamp) continue;

      const when = new Date(entry.timestamp);
      // Compared in local time, because that is the clock on the WhatsApp
      // message the question is about.
      const [d, clock] = [
        `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`,
        `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`,
      ];
      const text = textOfEntry(entry).trim();
      if (!text) continue;
      all.push({ day: d, clock, dir: path.basename(dir) });
      if (d !== day || clock < from || clock > to) continue;
      rows.push({ clock, who: entry.type, session: file.replace('.jsonl', '').slice(0, 8), text });
    }
  }
}

rows.sort((a, b) => a.clock.localeCompare(b.clock));

// Both sides of the turn: what the bridge sent, and what the agent wrote back.
// A reply the bot never managed to deliver still lands here, which is the only
// place it can be read afterwards.
const WHO = { user: 'הגשר ->', assistant: 'הסוכן <-' };

console.log(`\n=== השיחה בין הגשר לסוכן ב-${day} בין ${from} ל-${to} ===`);
console.log(`(${rows.length} הודעות, מתוך ${searched.length} תיקיות סשנים)\n`);
for (const r of rows) {
  const body = r.text.length > 400 ? `${r.text.slice(0, 400)}…` : r.text;
  console.log(`${r.clock}  ${WHO[r.who]}  [${r.session}]\n${body}\n`);
}
if (!rows.length) {
  console.log('לא נמצאו הודעות בטווח הזה.\n');
  console.log('=== מה כן קיים ===');
  console.log(`תיקיות שנסרקו: ${searched.map((d) => path.basename(d)).join(', ')}`);
  if (!all.length) {
    console.log('אין אף הודעה בשום סשן. ייתכן שהגשר רץ תחת משתמש אחר, או שהקבצים נמחקו.');
  } else {
    const days = [...new Set(all.map((r) => r.day))].sort();
    console.log(`ימים עם הודעות: ${days.join(', ')}`);
    const today = all.filter((r) => r.day === day);
    if (today.length) {
      const byHour = new Map();
      for (const r of today) {
        const h = r.clock.slice(0, 2);
        byHour.set(h, (byHour.get(h) ?? 0) + 1);
      }
      const hours = [...byHour.entries()].sort().map(([h, n]) => `${h}:00 (${n})`);
      console.log(`שעות עם הודעות ב-${day}: ${hours.join(', ')}`);
    } else {
      console.log(`ב-${day} אין אף הודעה.`);
    }
  }
}
