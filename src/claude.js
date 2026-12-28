// Runs one turn of headless Claude Code and returns its text reply.
// Each WhatsApp message is one `claude -p` call; continuity comes from
// --resume with the session id saved after the previous turn.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { editingConfigured } from './drive-edits.js';
import { describeAccounts, googleMode, officialServers } from './google-official.js';
import { inboxDir } from './inbox.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_CONFIG = path.join(ROOT, 'mcp.json');
const PROMPT_FILE = path.join(ROOT, 'prompt.md');
const LIVE_PROMPT_FILE = path.join(ROOT, '.prompt-live.md');
const GROUP_SEARCH_PROMPT_FILE = path.join(ROOT, 'group-search-prompt.md');
const GROUP_PROMPT_FILE = path.join(ROOT, 'group-prompt.md');
const WEB_PROMPT_FILE = path.join(ROOT, 'web-prompt.md');
const GROUP_UNANSWERED_PROMPT_FILE = path.join(ROOT, 'group-unanswered-prompt.md');
const GOOGLE_PROMPT_FILE = path.join(ROOT, 'google-prompt.md');
const GOOGLE_OFFICIAL_PROMPT_FILE = path.join(ROOT, 'google-prompt-official.md');
const TURN_TIMEOUT_MS = 6 * 60 * 1000;

// Tools that change nothing. A voice message gets only these: a misheard name or
// number must not reach a trainee's data, so changes wait for a typed message.
const READ_ONLY_TOOLS = [
  ...[
    'analyze_program_balance', 'audit_exercise_links', 'business_snapshot', 'calendar_list_events', 'catalog_check_product',
    'catalog_search', 'catalog_writer_status', 'chart_adherence', 'chart_exercise_progress',
    'chart_muscle_volume', 'chart_weight', 'churn_risk', 'diagnoses_missing_files', 'find_exercise_substitutes',
    'get_activity_log', 'get_adherence', 'get_nutrition', 'get_program', 'get_progress', 'get_progress_photos',
    'get_sets_by_muscle', 'get_sets_by_session', 'get_subscription_history', 'get_trainee', 'get_volume_by_muscle',
    'get_weight_history', 'intake_status', 'library_coverage', 'list_incoming_images', 'list_programs',
    'list_snapshots', 'list_templates', 'list_trainees', 'prepare_progress_photos', 'preview_template', 'read_incoming_image',
    'review_all_trainees', 'search_exercises', 'trainee_business_card', 'trainee_report_card',
  ].map((t) => `mcp__shahaf-fit-agent__${t}`),
  ...['get_guidelines', 'list_form_responses', 'get_form_response', 'render_report', 'render_image'].map((t) => `mcp__mentally-coach__${t}`),
];
const ALL_TOOLS = ['mcp__shahaf-fit-agent', 'mcp__mentally-coach'];

// The only built-in. Without it .claude/skills is dead weight (checked
// 14/12/2026: with '' the agent has no Skill tool and no skills); a skill is
// only instructions, and what it can DO still comes from the MCP servers.
// Deliberately left out: Bash, Read, Write and Edit (the agent holds trainee
// data and can write to Firestore); WebSearch, because web text must not enter
// a session with those tools (web.js runs searches in a separate call); Agent,
// SendMessage, ListAgents and Cron*, which nothing here needs.
const BUILT_INS = ['Skill'];

const agentArgs = (allowed) => [
  '--mcp-config', MCP_CONFIG,
  '--strict-mcp-config',
  '--tools', BUILT_INS.join(','),
  // --tools says which built-ins exist, --allowedTools which run without a
  // human approving; headless -p has nobody to ask. Each flag takes ONE
  // comma-separated value (checked 14/12/2026: a list of values makes the CLI
  // stop before granting any tool).
  '--allowedTools', [...allowed, ...BUILT_INS].join(','),
  '--append-system-prompt-file', LIVE_PROMPT_FILE,
];

/** What a typed message gets; exported for the tests. */
export const AGENT_ARGS = agentArgs(ALL_TOOLS);
/** What a voice message gets. */
export const READ_ONLY_AGENT_ARGS = agentArgs(READ_ONLY_TOOLS);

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

function runOnce(text, extraArgs, { timeoutMs = TURN_TIMEOUT_MS } = {}) {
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
    }, timeoutMs);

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

const readBasePrompt = () => fs.readFileSync(PROMPT_FILE, 'utf8').replace(/\r\n/g, '\n'); // PC and server differ

// What the agent reads: prompt.md, then what the bridge says about itself
// (its schedule and settings, see selfDescription). Written to a file of its
// own because the CLI takes the prompt as a file; git and the deploy skip it.
let promptExtra = '';
const readPrompt = () => (promptExtra ? `${readBasePrompt().trimEnd()}\n\n${promptExtra}\n` : readBasePrompt());

function writeLivePrompt() {
  const text = readPrompt();
  try {
    if (fs.readFileSync(LIVE_PROMPT_FILE, 'utf8') === text) return;
  } catch {
    // not written yet
  }
  fs.writeFileSync(LIVE_PROMPT_FILE, text);
}

/** The bridge's description of itself, added after prompt.md. */
export function setPromptExtra(text) {
  promptExtra = String(text || '').trim();
  writeLivePrompt();
}

export function promptVersion(prompt = readPrompt()) {
  return createHash('sha256').update(prompt.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
}

/**
 * Whether this chat's saved session began with an older prompt.md.
 * state.promptVersion is the single version kept before there was one per chat.
 */
export function promptIsStale(state, jid, version) {
  return !!state.sessions[jid] && (state.promptVersions?.[jid] ?? state.promptVersion) !== version;
}

/**
 * A resumed session keeps the system prompt it started with, whatever
 * --append-system-prompt-file says now. To keep the history and still follow
 * the new prompt.md, the next message carries it.
 */
export function withNewPrompt(text, prompt = readPrompt()) {
  return [
    '[הודעת מערכת מהגשר, לא משחף: ההוראות שלך עודכנו. מעכשיו ההוראות שכאן מחליפות את ההוראות הקודמות,',
    'גם אם אמרת קודם בשיחה משהו אחר על מה שאתה יכול לעשות. אל תזכיר את העדכון.]',
    '<הוראות>',
    prompt.trim(),
    '</הוראות>',
    '',
    'ההודעה של שחף:',
    text,
  ].join('\n');
}

/**
 * Returns { reply, sessionId }. Starts a fresh session if the old one is gone.
 * readOnly: the turn can look things up but not change them.
 * promptChanged: the session began with an older prompt.md.
 */
export async function ask(text, sessionId, { readOnly = false, promptChanged = false } = {}) {
  writeLivePrompt(); // prompt.md may have changed since the last turn
  const args = agentArgs(readOnly ? READ_ONLY_TOOLS : ALL_TOOLS);
  let res;
  try {
    res = sessionId
      ? await runOnce(promptChanged ? withNewPrompt(text) : text, [...args, '--resume', sessionId])
      : await runOnce(text, args);
  } catch (e) {
    // A session saved on another machine fails before any JSON is printed.
    if (!sessionId || !/No conversation found/i.test(e.message)) throw e;
    res = await runOnce(text, args);
  }
  if (res.is_error && sessionId && /session|conversation/i.test(res.result || '')) {
    res = await runOnce(text, args);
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

/**
 * A proactive urgent check: read-only tools, a fresh session that is not
 * saved, and no conversation behind it. What it finds goes to שחף only
 * through the bridge, which decides whether it is worth a message.
 */
export async function checkInBackground(text, { timeoutMs } = {}) {
  writeLivePrompt();
  const res = await runOnce(text, [...READ_ONLY_AGENT_ARGS, '--no-session-persistence'], { timeoutMs });
  if (res.is_error) throw new Error(res.result || res.subtype || 'claude error');
  return (res.result || '').trim();
}

/** Unanswered questions in one group's recent messages. No tools, like every call that reads group text. */
export function unansweredInGroup(prompt) {
  return isolated(prompt, GROUP_UNANSWERED_PROMPT_FILE);
}

/**
 * The only call that reads mail and Drive: the read-only Google tools and
 * nothing else, no session, and the answer goes straight to the chat. Mail and
 * shared files are written by others, so they never reach the session with the
 * fit-agent tools.
 */
/**
 * propose: whether the call may propose Drive edits (the edit still waits for
 * שחף's typed approval). Only a lookup he started gets it; the brief's and
 * the checks' Google calls do not.
 */
export function googleArgs({ propose = false, root = ROOT, env = process.env } = {}) {
  if (googleMode(env) === 'official') return officialGoogleArgs({ propose, root, env });
  const server = { command: process.execPath, args: [path.join(ROOT, 'src', 'google-mcp.js')] };
  if (propose) server.env = { GOOGLE_PROPOSE: '1' };
  return [
    '--mcp-config', JSON.stringify({ mcpServers: { google: server } }),
    '--strict-mcp-config',
    '--tools', '',
    '--allowedTools', 'mcp__google',
    '--no-session-persistence',
    '--model', process.env.GOOGLE_MODEL || 'sonnet',
    '--system-prompt-file', GOOGLE_PROMPT_FILE,
  ];
}
/**
 * GOOGLE_MCP_MODE=official: Google's own Gmail and Drive MCP servers
 * (src/google-official.js), read tools only. A Drive edit is still only
 * proposed, by src/google-mcp.js with nothing but the propose tools, and runs
 * after שחף's "כן ע<n>" exactly as in local mode.
 */
function officialGoogleArgs({ propose, root, env }) {
  // The helper is part of the bot's code; root is only where the tokens are.
  const { mcpServers, allowed, disallowed, accounts } = officialServers(root, { helper: path.join(ROOT, 'tool', 'google-mcp-headers.mjs') });
  if (propose && editingConfigured(root)) {
    mcpServers.google = {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'google-mcp.js')],
      env: { GOOGLE_PROPOSE: '1', GOOGLE_PROPOSE_ONLY: '1' },
    };
    allowed.push('mcp__google');
  }
  const args = [
    '--mcp-config', JSON.stringify({ mcpServers }),
    '--strict-mcp-config',
    '--tools', '',
    '--allowedTools', allowed.join(','),
  ];
  if (disallowed.length) args.push('--disallowedTools', disallowed.join(','));
  args.push(
    '--no-session-persistence',
    '--model', env.GOOGLE_MODEL || 'sonnet',
    '--system-prompt-file', GOOGLE_OFFICIAL_PROMPT_FILE,
  );
  const who = describeAccounts(accounts, env.GOOGLE_DEFAULT_ACCOUNT);
  if (who) args.push('--append-system-prompt', who);
  return args;
}

export const GOOGLE_ARGS = googleArgs({ env: {} });

export async function askGoogle(text, { propose = false } = {}) {
  const res = await runOnce(text, googleArgs({ propose }));
  if (res.is_error) throw new Error(res.result || res.subtype || 'claude error');
  return (res.result || '').trim();
}

/** A web lookup: search only, no other tools, no session, and only the question as input. */
export async function answerFromWeb(question) {
  const res = await runOnce(question, [
    '--tools', 'WebSearch',
    '--allowedTools', 'WebSearch',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--model', process.env.WEB_MODEL || 'sonnet',
    '--system-prompt-file', WEB_PROMPT_FILE,
  ]);
  if (res.is_error) throw new Error(res.result || res.subtype || 'claude error');
  return (res.result || '').trim();
}
