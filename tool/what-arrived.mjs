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

if (!dirs.length) {
  console.error(`אין סשנים ששייכים ל-${ROOT}.`);
  console.error(`תיקיות שקיימות: ${fs.readdirSync(PROJECTS).join(', ') || 'אין'}`);
  process.exit(1);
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
for (const dir of dirs) {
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
      if (entry.type !== 'user' || !entry.timestamp) continue;

      const when = new Date(entry.timestamp);
      // Compared in local time, because that is the clock on the WhatsApp
      // message the question is about.
      const [d, clock] = [
        `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`,
        `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`,
      ];
      if (d !== day || clock < from || clock > to) continue;

      const text = textOfEntry(entry).trim();
      if (!text) continue;
      rows.push({ clock, session: file.replace('.jsonl', '').slice(0, 8), text });
    }
  }
}

rows.sort((a, b) => a.clock.localeCompare(b.clock));

console.log(`\n=== מה שהגשר שלח לסוכן ב-${day} בין ${from} ל-${to} ===`);
console.log(`(${rows.length} הודעות, מתוך ${dirs.length} תיקיות סשנים)\n`);
for (const r of rows) {
  const body = r.text.length > 400 ? `${r.text.slice(0, 400)}…` : r.text;
  console.log(`${r.clock}  [${r.session}]  ${body.replace(/\n/g, '\n                        ')}\n`);
}
if (!rows.length) console.log('לא נמצאו הודעות בטווח הזה.');
