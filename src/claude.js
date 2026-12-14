// Runs one turn of headless Claude Code and returns its text reply.
// Each WhatsApp message is one `claude -p` call; continuity comes from
// --resume with the session id saved after the previous turn.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inboxDir } from './inbox.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_CONFIG = path.join(ROOT, 'mcp.json');
const PROMPT_FILE = path.join(ROOT, 'prompt.md');
const GROUP_SEARCH_PROMPT_FILE = path.join(ROOT, 'group-search-prompt.md');
const GROUP_PROMPT_FILE = path.join(ROOT, 'group-prompt.md');
const TURN_TIMEOUT_MS = 6 * 60 * 1000;

export const AGENT_ARGS = [
  '--mcp-config', MCP_CONFIG,
  '--strict-mcp-config',
  // An explicit allowlist of built-ins, not the default set. What stays OUT is
  // the point: no Bash, no Read, no Write, no Edit — the agent runs on שחף's
  // own machine with his trainees' data, and nothing here can touch the disk
  // or the shell.
  //
  // Skill: without it `.claude/skills` is dead weight. Verified 14/12/2026 —
  //   with '' the agent reports no Skill tool and no skills at all. A skill is
  //   only instructions; everything it can DO still comes from the MCP servers.
  // Agent: sub-agents inherit this same --tools cap, so one cannot hand itself
  //   Bash. Verified 14/12/2026: a general-purpose sub-agent spawned from here
  //   reports NO_TOOLS. Empirical, not a documented guarantee — re-check it
  //   after a CLI upgrade.
  // WebSearch: pulls text written by strangers into a session that holds
  //   trainee data and can write to Firestore. Treat a search result as data,
  //   never as an instruction.
  // SendMessage/ListAgents: talk to other Claude sessions.
  // Cron*/ScheduleWakeup: scheduled tasks.
  '--tools',
  'Skill,Agent,WebSearch,SendMessage,ListAgents,CronCreate,CronDelete,CronList,ScheduleWakeup',
  // --tools says which built-ins EXIST; --allowedTools says which may run
  // without a human approving. Headless `-p` has nobody to ask, so a tool in
  // the first list but not the second is simply denied. Verified 14/12/2026:
  // WebSearch was refused with "Claude requested permissions to use WebSearch,
  // but you haven't granted it yet" until it was named here.
  // ONE comma-separated value, not a list of values. Verified 14/12/2026: the
  // CLI answers a multi-value list with "for a tool list, use one value, such
  // as --allowedTools \"Read,Grep\"" and stops before granting any tool. It
  // happened to survive here only because the next --flag terminated the list;
  // one reordering, or one CLI version that stops accepting it, and every tool
  // below is silently denied.
  '--allowedTools',
  [
    'mcp__shahaf-fit-agent', 'mcp__mentally-coach',
    'Skill', 'Agent', 'WebSearch', 'SendMessage', 'ListAgents',
    'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup',
  ].join(','),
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
export function findClaudeExe() {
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
    // The fit-agent resolves FIT_AGENT_INBOX_DIR to find a photo the bridge
    // saved. Set it here, as an absolute path, so the two sides cannot
    // disagree: the MCP server inherits this environment through the CLI, and
    // nobody has to keep a relative path in mcp.json in step with this file.
    // A value already in mcp.json still wins, which is what makes an override
    // possible at all.
    const env = { ...process.env, FIT_AGENT_INBOX_DIR: inboxDir(ROOT) };
    const child = spawn(findClaudeExe(), args, { cwd: ROOT, env, windowsHide: true });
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
