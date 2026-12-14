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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
    return `${a}  ->  ${full}  [${fs.existsSync(full) ? 'קיים' : 'לא קיים'}]`;
  });
  console.log(`\n${name}:`);
  console.log(`  command: ${server.command}`);
  for (const a of args) console.log(`  arg: ${a}`);
  if (server.env) console.log(`  env: ${JSON.stringify(server.env)}`);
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
