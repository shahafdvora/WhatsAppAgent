// Does the bot reach Google's MCP servers? (GOOGLE_MCP_MODE=official)
//
//   npm run doctor:google            the servers themselves, no Claude involved
//   npm run doctor:google -- --turn  also one real claude -p turn, with exactly
//                                    the bridge's Google arguments
//
// Prints only statuses and counts, never a mail, a file or a token.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findClaudeExe, googleArgs } from '../src/claude.js';
import { agentAccounts, officialServers, READ_TOOLS, WRITE_TOOLS } from '../src/google-official.js';
import { headersFor } from './google-mcp-headers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROTOCOL = '2025-06-18';

/** One JSON-RPC call over Streamable HTTP; the answer may come as JSON or as one SSE event. */
export async function rpc(url, headers, body, { fetchImpl = fetch, session } = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      ...(session ? { 'mcp-session-id': session } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  const data = text.match(/^data: (.*)$/m);
  try {
    json = JSON.parse(data ? data[1] : text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, session: res.headers.get('mcp-session-id'), json, text };
}

/** Which of the expected read tools a tools/list lacks, and which listed write tools it has. */
export function checkTools(service, tools) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const missing = READ_TOOLS[service].filter((n) => !byName.has(n));
  const notReadOnly = READ_TOOLS[service].filter((n) => byName.has(n) && byName.get(n).annotations?.readOnlyHint === false);
  const unknownWrites = tools
    .filter((t) => t.annotations?.readOnlyHint === false && !WRITE_TOOLS[service].includes(t.name))
    .map((t) => t.name);
  return { missing, notReadOnly, unknownWrites };
}

/** What to do about a Google error, in a line, for the errors that have a known fix. */
export function explainError(text) {
  const t = String(text || '');
  const api = t.match(/(Gmail|Drive) MCP API has not been used in project (\d+)|(Gmail|Drive) MCP API .*disabled/);
  if (api) {
    const name = api[1] || api[3];
    return `צריך להפעיל את ${name} MCP API בפרויקט ב-Google Cloud (שלב 1 ב-README), לחכות כמה דקות ולהריץ שוב.`;
  }
  if (/invalid[_ ]token|not .*AI-powered agent|unregistered client/i.test(t)) {
    return 'Google לא מקבלת את ה-client: צריך client שסומן "Use this client for an AI-powered agent" (שלב 2 ב-README) ולקשר מחדש עם --agent-client.';
  }
  if (/insufficient.*scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(t)) {
    return 'לטוקן חסרה הרשאה: לקשר מחדש עם npm run google-auth -- --agent-client ….';
  }
  return '';
}

const PROBE = {
  gmail: { name: 'search_threads', arguments: { query: 'newer_than:1d', pageSize: 1 } },
  drive: { name: 'list_recent_files', arguments: { pageSize: 1, excludeContentSnippets: true } },
};

async function checkServers() {
  const accounts = agentAccounts(ROOT);
  if (!accounts.length) {
    console.log('אין google-agent-token.json. להריץ קודם: npm run google-auth -- --agent-client <client_secret_….json>');
    return false;
  }
  let ok = true;
  const { mcpServers, accounts: servers } = officialServers(ROOT);
  for (const s of servers) {
    const { url } = mcpServers[s.server];
    process.stdout.write(`\n${s.server} (${s.email || 'ללא כתובת'}):\n`);
    let auth;
    try {
      auth = await headersFor(s.file);
      console.log('  ✓ headersHelper: קיבל access token');
    } catch (e) {
      console.log(`  ✗ headersHelper: ${e.message}`);
      ok = false;
      continue;
    }
    const init = await rpc(url, auth, { id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'google-doctor', version: '1' } } });
    if (init.status !== 200) {
      console.log(`  ✗ initialize: HTTP ${init.status} ${init.text.slice(0, 200)}`);
      ok = false;
      continue;
    }
    // The handshake ends with this notification; a strict server refuses calls before it.
    await rpc(url, auth, { method: 'notifications/initialized' }, { session: init.session });
    const list = await rpc(url, auth, { id: 2, method: 'tools/list' }, { session: init.session });
    const tools = list.json?.result?.tools || [];
    const c = checkTools(s.service, tools);
    console.log(`  ${c.missing.length ? '✗' : '✓'} tools/list: ${tools.length} כלים${c.missing.length ? `, חסרים: ${c.missing.join(', ')}` : ''}`);
    if (c.notReadOnly.length) console.log(`  ⚠ כלים שהבוט מתייחס אליהם כקריאה בלבד ו-Google מסמנת ככתיבה: ${c.notReadOnly.join(', ')}`);
    if (c.unknownWrites.length) console.log(`  ⚠ כלי כתיבה חדשים שלא ברשימת החסומים (לא מאושרים בכל מקרה): ${c.unknownWrites.join(', ')}`);
    if (c.missing.length || c.notReadOnly.length) ok = false;
    // tools/list works without signing in; a real call is what proves the token.
    const call = await rpc(url, auth, { id: 3, method: 'tools/call', params: PROBE[s.service] }, { session: init.session });
    const err = call.json?.error?.message || (call.json?.result?.isError ? JSON.stringify(call.json.result.content).slice(0, 200) : '');
    if (call.status !== 200 || err) {
      console.log(`  ✗ ${PROBE[s.service].name}: HTTP ${call.status} ${err || call.text.slice(0, 200)}`);
      const fix = explainError(err || call.text);
      if (fix) console.log(`    ← ${fix}`);
      ok = false;
    } else {
      console.log(`  ✓ ${PROBE[s.service].name}: התחברות עובדת`);
    }
  }
  return ok;
}

function turn() {
  const args = ['-p', '--output-format', 'json', ...googleArgs({ env: { ...process.env, GOOGLE_MCP_MODE: 'official' } })];
  const question = 'בדיקת חיבור: הפעל list_labels בכל שרת gmail שיש לך, ו-list_recent_files עם pageSize 1 בכל שרת drive. '
    + 'ענה רק בשורה לכל שרת: שם השרת, ואז "עובד" או "נכשל: <השגיאה>". בלי שום תוכן ממייל או מקובץ.';
  return new Promise((resolve) => {
    const child = spawn(findClaudeExe(), args, { cwd: ROOT, env: process.env, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      try {
        const res = JSON.parse(out);
        console.log(`\n${res.is_error ? '✗' : '✓'} claude -p:\n${String(res.result || res.subtype).trim()}`);
        resolve(!res.is_error && !/נכשל/.test(String(res.result)));
      } catch {
        console.log(`\n✗ claude -p יצא עם ${code}\n${err.slice(-800)}`);
        resolve(false);
      }
    });
    child.stdin.end(question);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Only when run as the doctor: a test that imports rpc must not get the bot's .env.
  try {
    process.loadEnvFile(path.join(ROOT, '.env'));
  } catch {
    /* no .env */
  }
  console.log('=== שרתי ה-MCP של Google ===');
  let ok = await checkServers();
  if (ok && process.argv.includes('--turn')) ok = await turn();
  console.log(ok ? '\nהכל תקין.' : '\nיש בעיה, הפרטים למעלה. GOOGLE_MCP_MODE=local מחזיר את המצב הקודם.');
  process.exit(ok ? 0 : 1);
}
