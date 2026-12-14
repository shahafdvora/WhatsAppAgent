// Why did an MCP server not come up?
//
// The bot only ever reports that a tool "is not available". The reason lives
// in the server's own stderr, which the CLI prints only under --debug=mcp.
// This runs one throwaway turn with exactly the bridge's config, exe and
// environment, and shows what each server said.
//
//   npm run doctor

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findClaudeExe } from '../src/claude.js';
import { inboxDir } from '../src/inbox.js';
import { defaultSendable } from '../src/outbound.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// npm start runs with --env-file-if-exists=.env, so the bridge sees CLAUDE_EXE
// and the rest of .env. Plain `node` does not, and without this the doctor
// fails to find claude.exe on a machine where the bot itself runs fine.
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  /* no .env, or a Node without loadEnvFile: fall back to the real environment */
}
const MCP_CONFIG = path.join(ROOT, 'mcp.json');
const LOG = path.join(os.tmpdir(), `mcp-doctor-${process.pid}.log`);

function section(title) {
  console.log(`\n=== ${title} ===`);
}

if (!fs.existsSync(MCP_CONFIG)) {
  console.error(`אין ${MCP_CONFIG}. העתק את mcp.example.json ל-mcp.json.`);
  process.exit(1);
}

section('ההגדרות שהגשר משתמש בהן');
const config = JSON.parse(fs.readFileSync(MCP_CONFIG, 'utf8'));
for (const [name, server] of Object.entries(config.mcpServers ?? {})) {
  // The CLI resolves a relative arg against ITS cwd, which the bridge sets to
  // ROOT. Resolve it the same way here, so a path that points nowhere shows up
  // before the server is even started.
  const args = (server.args ?? []).map((a) => {
    if (a.startsWith('-')) return a;
    const full = path.resolve(ROOT, a);
    return `${JSON.stringify(a)}\n       ->  ${full}\n       [${fs.existsSync(full) ? 'קיים' : 'לא קיים'}]`;
  });
  console.log(`\n${name}:`);
  // Printed through JSON.stringify: a stray newline or tab inside a path shows
  // up as \n or \t instead of silently rearranging the output.
  console.log(`  command: ${JSON.stringify(server.command)}`);
  // A Windows path written with single backslashes is not valid JSON escaping:
  // \n becomes a newline, \t a tab, and the rest are dropped. The server then
  // gets a command that cannot exist, and the only symptom is "failed to
  // connect". Catch it here rather than in a stack trace.
  for (const [what, value] of [['command', server.command], ...(server.args ?? []).map((a) => ['arg', a])]) {
    if (/[\n\r\t\f\v\0]/.test(String(value))) {
      console.log(`  ⚠ ה-${what} מכיל תו בקרה: ב-mcp.json הנתיב נכתב עם לוכסן בודד.`);
      console.log('    ב-JSON צריך לכתוב \\\\ כפול, או לוכסן רגיל /.');
    }
  }
  for (const a of args) console.log(`  arg: ${a}`);
  if (server.env) console.log(`  env: ${JSON.stringify(server.env)}`);
}

// Where a chart or a report is allowed to come from. A folder that is not
// here means the agent can produce the file and the bridge will refuse to
// send it — silently, which is how charts stopped reaching WhatsApp.
section('תיקיות שמותר לשלוח מהן');
for (const { dir, exts } of defaultSendable(ROOT)) {
  console.log(`  ${dir}  [${exts.join(' ')}]${fs.existsSync(dir) ? '' : '   <<< לא קיימת'}`);
}

let exe;
try {
  exe = findClaudeExe();
} catch (e) {
  console.error(`\nלא נמצא claude.exe: ${e.message}`);
  process.exit(1);
}
section('claude.exe');
console.log(exe);

section('מריץ תור אחד עם אותן הגדרות');
const env = { ...process.env, FIT_AGENT_INBOX_DIR: inboxDir(ROOT) };
console.log(`FIT_AGENT_INBOX_DIR = ${env.FIT_AGENT_INBOX_DIR}`);

const child = spawn(
  exe,
  [
    '-p', '--output-format', 'json',
    '--debug=mcp', '--debug-file', LOG,
    '--mcp-config', MCP_CONFIG, '--strict-mcp-config',
    '--tools', 'Skill', '--allowedTools', 'Skill',
  ],
  { cwd: ROOT, env, windowsHide: true }
);
child.stdin.end('hi');
child.stdout.resume();
child.stderr.resume();

child.on('close', () => {
  section('מה כל שרת אמר');
  if (!fs.existsSync(LOG)) {
    console.log('לא נוצר קובץ לוג. ייתכן שגרסת ה-CLI לא תומכת ב---debug-file.');
    return;
  }
  const lines = fs
    .readFileSync(LOG, 'utf8')
    .split('\n')
    .filter((l) => /MCP server|\[MCP\]/.test(l));

  for (const line of lines) {
    // stderr comes through JSON-escaped on one line; print it as it was
    // written, or the stack trace that explains everything is unreadable.
    console.log(line.includes('\\n') ? line.replace(/\\n/g, '\n').replace(/\\"/g, '"') : line);
  }
  console.log(`\nהלוג המלא: ${LOG}`);
});
