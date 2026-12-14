// Runs one turn of headless Claude Code and returns its text reply.
// Each WhatsApp message is one `claude -p` call; continuity comes from
// --resume with the session id saved after the previous turn.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_CONFIG = path.join(ROOT, 'mcp.json');
const PROMPT_FILE = path.join(ROOT, 'prompt.md');
const GROUP_SEARCH_PROMPT_FILE = path.join(ROOT, 'group-search-prompt.md');
const GROUP_PROMPT_FILE = path.join(ROOT, 'group-prompt.md');
const TURN_TIMEOUT_MS = 6 * 60 * 1000;

const AGENT_ARGS = [
  '--mcp-config', MCP_CONFIG,
  '--strict-mcp-config',
  // Skill is the ONE built-in tool allowed: still no Bash, no file reads and no
  // edits. Without it `.claude/skills` is dead weight — verified 14/12/2026
  // with `--tools ''`, where the agent reports no Skill tool and no skills at
  // all. A skill is only instructions; everything it can actually DO still
  // comes from the two MCP servers below.
  '--tools', 'Skill',
  '--allowedTools', 'mcp__shahaf-fit-agent', 'mcp__mentally-coach',
  '--append-system-prompt-file', PROMPT_FILE,
];

// For anything that reads group text: no tools, no MCP servers and no saved
// session, so a message planted in a group can't act or linger.
function isolatedArgs(promptFile) {
  return [
    '--tools', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--model', process.env.SUMMARY_MODEL || 'haiku',
    '--system-prompt-file', promptFile,
  ];
}

// The desktop app bundles the CLI under %APPDATA%\Claude\claude-code\<version>
// and adds a new folder on each update, so pick the newest one.
function findClaudeExe() {
  if (process.env.CLAUDE_EXE) return process.env.CLAUDE_EXE;
  const base = path.join(process.env.APPDATA || '', 'Claude', 'claude-code');
  const versions = fs.existsSync(base) ? fs.readdirSync(base) : [];
  const newest = versions
    .filter((v) => fs.existsSync(path.join(base, v, 'claude.exe')))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .pop();
  if (!newest) throw new Error(`claude.exe not found under ${base}; set CLAUDE_EXE`);
  return path.join(base, newest, 'claude.exe');
}

function runOnce(text, extraArgs) {
  const args = ['-p', '--output-format', 'json', ...extraArgs];

  return new Promise((resolve, reject) => {
    const child = spawn(findClaudeExe(), args, { cwd: ROOT, env: process.env, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('timeout'));
    }, TURN_TIMEOUT_MS);

    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error(`bad output from claude: ${(err || out).slice(0, 300)}`));
      }
    });

    // Prompt goes through stdin, which sidesteps Windows argv quoting for
    // Hebrew text and newlines.
    child.stdin.end(text);
  });
}

/** Returns { reply, sessionId }. Starts a fresh session if the old one is gone. */
export async function ask(text, sessionId) {
  let res = await runOnce(text, sessionId ? [...AGENT_ARGS, '--resume', sessionId] : AGENT_ARGS);
  if (res.is_error && sessionId && /session|conversation/i.test(res.result || '')) {
    res = await runOnce(text, AGENT_ARGS);
  }
  if (res.is_error) {
    throw new Error(res.result || res.subtype || 'claude error');
  }
  return { reply: (res.result || '').trim(), sessionId: res.session_id };
}

async function isolated(text, promptFile) {
  const res = await runOnce(text, isolatedArgs(promptFile));
  if (res.is_error) throw new Error(res.result || res.subtype || 'claude error');
  return (res.result || '').trim();
}

/**
 * Step 1 of a group question: turns the question alone, never the group's
 * text, into { from, to, people, keywords }. Returns {} if the reply isn't JSON.
 */
export async function planGroupSearch(question, today) {
  const raw = await isolated(`היום: ${today}\nשאלה: ${question}`, GROUP_SEARCH_PROMPT_FILE);
  try {
    return JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || '{}');
  } catch {
    return {};
  }
}

/** Step 2: answers from the messages the search kept. */
export function answerFromGroup(prompt) {
  return isolated(prompt, GROUP_PROMPT_FILE);
}
