import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { googleArgs } from '../src/claude.js';
import { driveConfigured } from '../src/drive.js';
import { gmailConfigured } from '../src/gmail.js';
import { toolsFor, EDIT_TOOLS } from '../src/google-mcp.js';
import {
  agentAccounts, describeAccounts, googleMode, officialServers, READ_TOOLS, SERVICES, serverName, shellQuote, WRITE_TOOLS,
} from '../src/google-official.js';
import { DOCS_SCOPE, DRIVE_SCOPE, GMAIL_SCOPE, SHEETS_SCOPE } from '../src/google.js';
import { checkTools, rpc } from '../tool/google-doctor.mjs';
import { cachePath, headersFor } from '../tool/google-mcp-headers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'google-mcp-tools.json'), 'utf8'));

function tmpRoot(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gofficial-'));
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  return dir;
}
const token = (email, scopes, refresh = `r-${email}`) => ({
  client_id: 'cid', client_secret: 'secret', refresh_token: refresh, email, scope: scopes.join(' '),
});
const argValue = (args, flag) => args[args.indexOf(flag) + 1];

test('mode: local unless GOOGLE_MCP_MODE is exactly official (any case)', () => {
  assert.equal(googleMode({}), 'local');
  assert.equal(googleMode({ GOOGLE_MCP_MODE: 'local' }), 'local');
  assert.equal(googleMode({ GOOGLE_MCP_MODE: 'yes' }), 'local');
  assert.equal(googleMode({ GOOGLE_MCP_MODE: ' Official ' }), 'official');
});

test('local mode: the Google call is exactly what it was before', () => {
  const args = googleArgs({ env: {} });
  const config = JSON.parse(argValue(args, '--mcp-config'));
  assert.deepEqual(Object.keys(config.mcpServers), ['google']);
  assert.match(config.mcpServers.google.args[0], /google-mcp\.js$/);
  assert.equal(config.mcpServers.google.env, undefined);
  assert.equal(argValue(args, '--allowedTools'), 'mcp__google');
  assert.equal(argValue(args, '--tools'), '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('--disallowedTools'));
  assert.match(argValue(args, '--system-prompt-file'), /google-prompt\.md$/);
  const withPropose = JSON.parse(argValue(googleArgs({ propose: true, env: {} }), '--mcp-config'));
  assert.deepEqual(withPropose.mcpServers.google.env, { GOOGLE_PROPOSE: '1' });
});

test('read and write lists never overlap, and match what Google marks read-only today', () => {
  for (const service of Object.keys(SERVICES)) {
    const overlap = READ_TOOLS[service].filter((t) => WRITE_TOOLS[service].includes(t));
    assert.deepEqual(overlap, [], service);
    const c = checkTools(service, FIXTURE[service]);
    assert.deepEqual(c.missing, [], `${service}: missing read tools`);
    assert.deepEqual(c.notReadOnly, [], `${service}: a "read" tool is marked as a write`);
    assert.deepEqual(c.unknownWrites, [], `${service}: a write tool is not in WRITE_TOOLS`);
  }
});

test('v1self offers no sending, replying, forwarding or sharing at all', () => {
  const names = [...FIXTURE.gmail, ...FIXTURE.drive].map((t) => t.name);
  for (const n of ['send_message', 'reply', 'forward', 'share_file']) assert.ok(!names.includes(n), n);
});

test('every endpoint is a v1self endpoint on googleapis.com', () => {
  for (const { url } of Object.values(SERVICES)) assert.match(url, /^https:\/\/[a-z]+mcp\.googleapis\.com\/mcp\/v1self$/);
});

test('official mode: one server per service per account, read tools only', () => {
  const root = tmpRoot({
    'google-agent-token.json': token('me@gmail.com', [GMAIL_SCOPE, DRIVE_SCOPE]),
    'google-agent-token-biz@gmail.com.json': token('biz@gmail.com', [GMAIL_SCOPE]),
    'google-agent-token-broken.json': { client_id: 'x' },
  });
  const accts = agentAccounts(root);
  assert.deepEqual(accts.map((a) => a.email), ['me@gmail.com', 'biz@gmail.com']);

  const args = googleArgs({ root, env: { GOOGLE_MCP_MODE: 'official', GOOGLE_DEFAULT_ACCOUNT: 'me@gmail.com' } });
  const { mcpServers } = JSON.parse(argValue(args, '--mcp-config'));
  assert.deepEqual(Object.keys(mcpServers).sort(), ['drive', 'gmail', 'gmail2']);
  for (const [name, s] of Object.entries(mcpServers)) {
    assert.equal(s.type, 'http', name);
    assert.equal(s.url, SERVICES[name.replace(/\d+$/, '')].url, name);
    assert.ok(!s.headers, 'no static token in the config');
    assert.match(s.headersHelper, /google-mcp-headers\.mjs" "/);
  }
  assert.ok(mcpServers.gmail2.headersHelper.includes('google-agent-token-biz@gmail.com.json'));

  const allowed = argValue(args, '--allowedTools').split(',');
  const disallowed = argValue(args, '--disallowedTools').split(',');
  const allRead = Object.entries(READ_TOOLS).flatMap(([svc, ts]) => ts.map((t) => [svc, t]));
  for (const a of allowed) {
    const m = a.match(/^mcp__([a-z]+)\d*__(.+)$/);
    assert.ok(m, a);
    assert.ok(allRead.some(([svc, t]) => svc === m[1] && t === m[2]), `${a} is not a read tool`);
  }
  assert.ok(allowed.includes('mcp__gmail2__search_threads'));
  assert.ok(!allowed.some((a) => a.startsWith('mcp__drive2')), 'the second account has no Drive scope');
  assert.ok(!allowed.includes('mcp__google'), 'no propose server unless asked');
  for (const s of ['gmail', 'gmail2']) {
    for (const w of ['send_message', 'reply', 'forward', 'trash_thread', 'create_filter']) assert.ok(disallowed.includes(`mcp__${s}__${w}`), `${s} ${w}`);
  }
  assert.ok(disallowed.includes('mcp__drive__share_file'));
  assert.ok(!allowed.some((a) => disallowed.includes(a)));

  assert.equal(argValue(args, '--tools'), '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--no-session-persistence'));
  assert.match(argValue(args, '--system-prompt-file'), /google-prompt-official\.md$/);
  const who = argValue(args, '--append-system-prompt');
  assert.match(who, /gmail: me@gmail\.com \(ברירת המחדל\)/);
  assert.match(who, /gmail2: biz@gmail\.com/);
});

test('official mode with propose: the local server comes back with the propose tools only', () => {
  const root = tmpRoot({
    'google-agent-token.json': token('me@gmail.com', [GMAIL_SCOPE, DRIVE_SCOPE]),
    'google-token.json': token('me@gmail.com', [GMAIL_SCOPE, DRIVE_SCOPE, DOCS_SCOPE, SHEETS_SCOPE]),
  });
  const args = googleArgs({ root, propose: true, env: { GOOGLE_MCP_MODE: 'official' } });
  const { mcpServers } = JSON.parse(argValue(args, '--mcp-config'));
  assert.deepEqual(mcpServers.google.env, { GOOGLE_PROPOSE: '1', GOOGLE_PROPOSE_ONLY: '1' });
  assert.ok(argValue(args, '--allowedTools').split(',').includes('mcp__google'));
  // Without editing granted on the old link, no propose server at all.
  const bare = tmpRoot({ 'google-agent-token.json': token('me@gmail.com', [GMAIL_SCOPE]) });
  const noEdit = JSON.parse(argValue(googleArgs({ root: bare, propose: true, env: { GOOGLE_MCP_MODE: 'official' } }), '--mcp-config'));
  assert.equal(noEdit.mcpServers.google, undefined);
});

test('the propose-only server lists the propose tools and nothing that reads', () => {
  const names = toolsFor({ gmail: null, drive: null, propose: async () => ({}) }).map((t) => t.name);
  assert.deepEqual(names, EDIT_TOOLS.map((t) => t.name));
});

test('official mode with no agent token: no servers, and mail and Drive read as not connected', () => {
  const root = tmpRoot({ 'google-token.json': token('me@gmail.com', [GMAIL_SCOPE, DRIVE_SCOPE]) });
  const { mcpServers, allowed } = officialServers(root);
  assert.deepEqual(mcpServers, {});
  assert.deepEqual(allowed, []);
  const before = process.env.GOOGLE_MCP_MODE;
  try {
    process.env.GOOGLE_MCP_MODE = 'official';
    assert.equal(gmailConfigured(root), false);
    assert.equal(driveConfigured(root), false);
    process.env.GOOGLE_MCP_MODE = 'local';
    assert.equal(gmailConfigured(root), true);
  } finally {
    if (before === undefined) delete process.env.GOOGLE_MCP_MODE;
    else process.env.GOOGLE_MCP_MODE = before;
  }
});

test('server names stay inside what MCP names allow', () => {
  assert.equal(serverName('gmail', 0), 'gmail');
  assert.equal(serverName('drive', 2), 'drive3');
  assert.match(serverName('gmail', 9), /^[A-Za-z0-9_-]+$/);
});

test('shellQuote quotes a Windows path with spaces and refuses a quote', () => {
  assert.equal(shellQuote('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.throws(() => shellQuote('a"b'));
});

test('describeAccounts: one account needs no rule; two get the default-account rule', () => {
  assert.equal(describeAccounts([]), '');
  assert.doesNotMatch(describeAccounts([{ server: 'gmail', email: 'a@x.com' }]), /ברירת המחדל, אלא/);
  assert.match(describeAccounts([{ server: 'gmail', email: 'a@x.com' }, { server: 'gmail2', email: 'b@x.com' }]), /אלא אם שחף ביקש/);
});

// ---- headersHelper ----

function fakeGoogle(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: String(init.body) });
    const r = responses.shift();
    return { ok: r.status === 200, status: r.status, json: async () => r.body };
  };
  return { fetchImpl, calls };
}

test('headersHelper: a Bearer header, cached until five minutes before expiry', async () => {
  const root = tmpRoot({ 'google-agent-token.json': token('me@gmail.com', [GMAIL_SCOPE], 'refresh-123456789012') });
  const file = path.join(root, 'google-agent-token.json');
  const g = fakeGoogle([
    { status: 200, body: { access_token: 'AT1', expires_in: 3600 } },
    { status: 200, body: { access_token: 'AT2', expires_in: 3600 } },
  ]);
  let t = 1_000_000;
  const now = () => t;
  assert.deepEqual(await headersFor(file, { fetchImpl: g.fetchImpl, now }), { Authorization: 'Bearer AT1' });
  assert.match(g.calls[0].body, /grant_type=refresh_token/);
  assert.match(g.calls[0].url, /^https:\/\/oauth2\.googleapis\.com\/token$/);
  t += 50 * 60 * 1000; // 50 minutes: still cached
  assert.deepEqual(await headersFor(file, { fetchImpl: g.fetchImpl, now }), { Authorization: 'Bearer AT1' });
  assert.equal(g.calls.length, 1);
  t += 6 * 60 * 1000; // 56 minutes: inside the five-minute margin
  assert.deepEqual(await headersFor(file, { fetchImpl: g.fetchImpl, now }), { Authorization: 'Bearer AT2' });
  assert.equal(g.calls.length, 2);
  const cache = fs.readFileSync(cachePath(file), 'utf8');
  assert.ok(!cache.includes('refresh-123456789012'), 'the refresh token is not copied into the cache');
  if (process.platform !== 'win32') assert.equal(fs.statSync(cachePath(file)).mode & 0o777, 0o600);
});

test('headersHelper: linking the account again ignores the old cache', async () => {
  const root = tmpRoot({ 'google-agent-token.json': token('me@gmail.com', [GMAIL_SCOPE], 'first-refresh-aaaaaaaa') });
  const file = path.join(root, 'google-agent-token.json');
  const g = fakeGoogle([
    { status: 200, body: { access_token: 'OLD', expires_in: 3600 } },
    { status: 200, body: { access_token: 'NEW', expires_in: 3600 } },
  ]);
  await headersFor(file, { fetchImpl: g.fetchImpl, now: () => 0 });
  fs.writeFileSync(file, JSON.stringify(token('me@gmail.com', [GMAIL_SCOPE], 'second-refresh-bbbbbbbb')));
  assert.deepEqual(await headersFor(file, { fetchImpl: g.fetchImpl, now: () => 0 }), { Authorization: 'Bearer NEW' });
});

test('headersHelper: a revoked link says what to run, and nothing is cached', async () => {
  const root = tmpRoot({ 'google-agent-token.json': token('me@gmail.com', [GMAIL_SCOPE]) });
  const file = path.join(root, 'google-agent-token.json');
  const g = fakeGoogle([{ status: 400, body: { error: 'invalid_grant' } }]);
  await assert.rejects(headersFor(file, { fetchImpl: g.fetchImpl }), /--agent-client/);
  assert.equal(fs.existsSync(cachePath(file)), false);
});

test('headersHelper CLI: no usable token means exit 1 and nothing on stdout', () => {
  const root = tmpRoot({ 'google-agent-token.json': { client_id: 'only' } });
  const helper = path.join(HERE, '..', 'tool', 'google-mcp-headers.mjs');
  const r = spawnSync(process.execPath, [helper, path.join(root, 'google-agent-token.json')], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /no usable agent token/);
  const none = spawnSync(process.execPath, [helper], { encoding: 'utf8' });
  assert.equal(none.status, 2);
});

// ---- doctor ----

test('doctor rpc reads both a JSON answer and a single SSE event', async () => {
  const mk = (text, ct) => async () => ({ status: 200, headers: { get: (h) => (h === 'content-type' ? ct : null) }, text: async () => text });
  const a = await rpc('https://x', {}, { id: 1, method: 'ping' }, { fetchImpl: mk('{"jsonrpc":"2.0","id":1,"result":{}}', 'application/json') });
  assert.deepEqual(a.json.result, {});
  const b = await rpc('https://x', {}, { id: 1, method: 'ping' }, { fetchImpl: mk('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":1}}\n\n', 'text/event-stream') });
  assert.deepEqual(b.json.result, { ok: 1 });
});

test('doctor explains the Google errors that have a known fix', async () => {
  const { explainError } = await import('../tool/google-doctor.mjs');
  assert.match(explainError('Gmail MCP API has not been used in project 983102834503 before or it is disabled.'), /Gmail MCP API.*שלב 1/);
  assert.match(explainError('Drive MCP API has not been used in project 1 before'), /Drive MCP API/);
  assert.match(explainError('invalid_token'), /AI-powered agent/);
  assert.match(explainError('Request had insufficient authentication scopes.'), /--agent-client/);
  assert.equal(explainError('some other failure'), '');
});

test('each official server carries the token file it was built from, even when two files share an address', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gofile-'));
  const tok = (email, scope) => JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r', email, scope });
  fs.writeFileSync(path.join(root, 'google-agent-token.json'), tok('', 'https://www.googleapis.com/auth/gmail.readonly'));
  fs.writeFileSync(path.join(root, 'google-agent-token-b@x.com.json'), tok('', 'https://www.googleapis.com/auth/gmail.readonly'));
  try {
    const { accounts, mcpServers } = officialServers(root, { helper: 'h.mjs' });
    assert.deepEqual(accounts.map((a) => path.basename(a.file)), ['google-agent-token.json', 'google-agent-token-b@x.com.json']);
    for (const a of accounts) assert.ok(mcpServers[a.server].headersHelper.includes(path.basename(a.file)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('importing the doctor does not load the bot .env', () => {
  // A fresh process, so nothing else has set these yet; only which keys exist is printed.
  const doctor = new URL('../tool/google-doctor.mjs', import.meta.url).href;
  const code = `const k=['GOOGLE_DEFAULT_ACCOUNT','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_EXE'];`
    + `for (const x of k) delete process.env[x]; await import(${JSON.stringify(doctor)});`
    + `console.log(JSON.stringify(k.filter(x=>x in process.env)));`;
  const env = { ...process.env };
  for (const x of ['GOOGLE_DEFAULT_ACCOUNT', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_EXE']) delete env[x];
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), []);
});
