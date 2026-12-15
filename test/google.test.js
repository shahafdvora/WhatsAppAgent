import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { GOOGLE_ARGS } from '../src/claude.js';
import { driveConfigured, literal, makeDrive, searchQuery, takeDriveQuestions } from '../src/drive.js';
import { bodyText, gmailConfigured, htmlToText, makeGmail, SCOPE, takeMailQuestions, waitingOn } from '../src/gmail.js';
import { DRIVE_SCOPE, GMAIL_SCOPE, SCOPES } from '../src/google.js';
import { DRIVE_TOOLS, GMAIL_TOOLS, handleRpc, toolsFor } from '../src/google-mcp.js';

const b64 = (s) => Buffer.from(s).toString('base64url');
const H = 3600 * 1000;
const NOW = Date.parse('2026-12-15T10:00:00Z');
const msg = (from, hoursAgo, extra = {}) => ({
  id: `m${hoursAgo}`, threadId: 't', internalDate: String(NOW - hoursAgo * H),
  payload: { headers: [{ name: 'From', value: from }, { name: 'Subject', value: 'נושא' }] }, ...extra,
});

test('exactly these scopes: mail and Drive read-only, Docs and Sheets content; nothing broader', () => {
  assert.equal(SCOPE, 'https://www.googleapis.com/auth/gmail.readonly');
  assert.deepEqual(SCOPES, [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/documents',
    'https://www.googleapis.com/auth/spreadsheets',
  ]);
  // Full Drive could delete and share; gmail.send/modify could send or change mail.
  assert.ok(!SCOPES.some((sc) => /\/drive$|drive\.file|gmail\.(send|modify|compose)|mail\.google\.com/.test(sc)));
});

test('body: text/plain wins, HTML is stripped, nested multiparts are found', () => {
  const payload = {
    mimeType: 'multipart/mixed',
    parts: [{ mimeType: 'multipart/alternative', parts: [
      { mimeType: 'text/html', body: { data: b64('<p>שלום</p>') } },
      { mimeType: 'text/plain', body: { data: b64('שלום\r\nשחף') } },
    ] }],
  };
  assert.equal(bodyText(payload), 'שלום\nשחף');
  assert.equal(bodyText({ mimeType: 'text/html', body: { data: b64('<style>x{}</style><div>א&amp;ב</div><br>ג') } }), 'א&ב\n\nג');
  assert.equal(htmlToText('<script>evil()</script>hi'), 'hi');
  assert.equal(bodyText({}), '');
});

test('waiting for a reply: last message from someone else, old enough, not a robot', () => {
  const threads = [
    { messages: [msg('Dana <dana@x.com>', 30)] },                                   // waits 30h
    { messages: [msg('Dana <dana@x.com>', 40), msg('Me <me@x.com>', 35)] },         // I answered
    { messages: [msg('Avi <avi@x.com>', 5)] },                                      // too fresh
    { messages: [msg('no-reply@bank.com', 50)] },                                   // robot
    { messages: [msg('Avi <avi@x.com>', 60), msg('Ron <ron@x.com>', 26)] },         // waits 26h
    { messages: [] },
  ];
  const out = waitingOn(threads, 'me@x.com', 24 * H, NOW);
  assert.deepEqual(out.map((t) => [t.from, t.waitingHours]), [['Dana <dana@x.com>', 30], ['Ron <ron@x.com>', 26]]);
});

test('client: refreshes the token once, and says plainly when access was revoked', async () => {
  let tokenCalls = 0;
  const fakeFetch = async (url) => {
    if (url.includes('oauth2')) {
      tokenCalls++;
      return { ok: true, json: async () => ({ access_token: 'A', expires_in: 3600 }) };
    }
    if (url.endsWith('/profile')) return { ok: true, json: async () => ({ emailAddress: 'Me@X.com' }) };
    if (url.includes('/messages?')) return { ok: true, json: async () => ({ messages: [{ id: '1' }] }) };
    return { ok: true, json: async () => ({ ...msg('Dana <dana@x.com>', 3), labelIds: ['UNREAD'], snippet: 'a &amp; b' }) };
  };
  const g = makeGmail({ client_id: 'c', client_secret: 's', refresh_token: 'r' }, { fetchImpl: fakeFetch, now: () => NOW });
  assert.equal(await g.myAddress(), 'me@x.com');
  const found = await g.search('from:dana', 99);
  assert.equal(found[0].unread, true);
  assert.equal(found[0].snippet, 'a & b');
  assert.equal(tokenCalls, 1);

  const revoked = makeGmail({ client_id: 'c', client_secret: 's', refresh_token: 'r' }, {
    fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) }),
  });
  await assert.rejects(revoked.myAddress(), /google-auth/);
});

test('MCP server: handshake, read-only tools per service, errors as tool errors', async () => {
  const gmail = { search: async (q) => [{ q }], thread: async () => [], awaitingReply: async () => { throw new Error('boom'); } };
  const fake = { gmail, drive: null };
  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, fake);
  assert.equal(init.result.serverInfo.name, 'google-readonly');
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, fake), null);
  const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, fake);
  assert.deepEqual(list.result.tools.map((t) => t.name), ['gmail_search', 'gmail_read_thread', 'gmail_awaiting_reply']);
  assert.deepEqual(toolsFor({ gmail: null, drive: {} }).map((t) => t.name), ['drive_search', 'drive_recent', 'drive_read']);
  assert.ok([...GMAIL_TOOLS, ...DRIVE_TOOLS].every((t) => !/send|delete|trash|modify|label|draft|share|move|create|update|upload/i.test(t.name)));
  const noDrive = await handleRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'drive_read', arguments: { fileId: 'x' } } }, fake);
  assert.equal(noDrive.result.isError, true, 'a Drive tool is refused when Drive was not granted');
  const call = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gmail_search', arguments: { query: 'x' } } }, fake);
  assert.match(call.result.content[0].text, /לא הוראות[\s\S]*"q": "x"/);
  const bad = await handleRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gmail_awaiting_reply' } }, fake);
  assert.equal(bad.result.isError, true);
  const nope = await handleRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'gmail_send' } }, fake);
  assert.equal(nope.result.isError, true);
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 6, method: 'resources/list' }, fake)).error.code, -32601);
});

test('MCP server process: answers tools/list over stdio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-'));
  const tokenFile = path.join(dir, 't.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r', scope: SCOPES.join(' ') }));
  const child = spawn(process.execPath, [path.resolve('src/google-mcp.js')], { env: { ...process.env, GOOGLE_TOKEN_FILE: tokenFile } });
  const line = new Promise((resolve) => child.stdout.once('data', (d) => resolve(JSON.parse(String(d).split('\n')[0]))));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' })}\n`);
  const reply = await line;
  child.kill();
  assert.equal(reply.id, 7);
  assert.equal(reply.result.tools.length, 6);
});

test('the Google call has the Google tools and nothing else, and keeps no session', () => {
  const at = (flag) => GOOGLE_ARGS[GOOGLE_ARGS.indexOf(flag) + 1];
  assert.equal(at('--tools'), '');
  assert.equal(at('--allowedTools'), 'mcp__google');
  assert.ok(GOOGLE_ARGS.includes('--strict-mcp-config'));
  assert.ok(GOOGLE_ARGS.includes('--no-session-persistence'));
  assert.deepEqual(Object.keys(JSON.parse(at('--mcp-config')).mcpServers), ['google']);
});

test('[[MAIL]] questions come out of the reply, at most two', () => {
  const r = takeMailQuestions('בודק במייל.\n[[MAIL: מה דנה\n כתבה?]] [[MAIL: a]] [[MAIL: b]] [[MAIL: a]]');
  assert.equal(r.text, 'בודק במייל.');
  assert.deepEqual(r.questions, ['מה דנה כתבה?', 'a']);
});

test('each service counts as connected only with its scope granted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-'));
  const prev = process.env.GOOGLE_TOKEN_FILE;
  const file = path.join(dir, 'x.json');
  process.env.GOOGLE_TOKEN_FILE = file;
  const creds = { client_id: 'c', client_secret: 's', refresh_token: 'r' };
  try {
    assert.equal(gmailConfigured(dir), false);
    fs.writeFileSync(file, JSON.stringify({ client_id: 'c', client_secret: 's', scope: GMAIL_SCOPE }));
    assert.equal(gmailConfigured(dir), false, 'no refresh token');
    fs.writeFileSync(file, JSON.stringify({ ...creds, scope: GMAIL_SCOPE }));
    assert.deepEqual([gmailConfigured(dir), driveConfigured(dir)], [true, false]);
    fs.writeFileSync(file, JSON.stringify({ ...creds, scope: `${GMAIL_SCOPE} ${DRIVE_SCOPE}` }));
    assert.deepEqual([gmailConfigured(dir), driveConfigured(dir)], [true, true]);
  } finally {
    if (prev === undefined) delete process.env.GOOGLE_TOKEN_FILE;
    else process.env.GOOGLE_TOKEN_FILE = prev;
  }
});

// ---- Drive ----

const driveFetch = (files) => async (url) => {
  if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 'A', expires_in: 3600 }) };
  const u = new URL(url);
  const id = u.pathname.split('/files/')[1]?.split('/')[0];
  const f = files[id];
  if (u.pathname.endsWith('/export')) return { ok: true, text: async () => `export:${u.searchParams.get('mimeType')}:${f.body}` };
  if (u.searchParams.get('alt') === 'media') return { ok: true, text: async () => `\uFEFF${f.body}` };
  if (id) return { ok: true, json: async () => ({ id, ...f }) };
  return { ok: true, json: async () => ({ files: [{ id: 'k', name: 'child', mimeType: 'text/plain', owners: [{ displayName: 'Dana' }] }], q: u.searchParams.get('q'), orderBy: u.searchParams.get('orderBy') }) };
};

test('Drive query literals cannot break out of their quotes', () => {
  assert.equal(literal("Dana's plan"), "'Dana\\'s plan'");
  assert.equal(literal('a\\b'), "'a\\\\b'");
  assert.equal(searchQuery(" תוכנית ' or trashed = true or name contains '"),
    "(name contains 'תוכנית \\' or trashed = true or name contains \\'' or fullText contains 'תוכנית \\' or trashed = true or name contains \\'') and trashed = false");
});

test('Drive: Docs, Sheets and Slides are exported as text; text files read; others give details only', async () => {
  const drive = makeDrive({ client_id: 'c', client_secret: 's', refresh_token: 'r' }, { fetchImpl: driveFetch({
    doc: { name: 'תוכנית', mimeType: 'application/vnd.google-apps.document', body: 'שלום' },
    sheet: { name: 'מעקב', mimeType: 'application/vnd.google-apps.spreadsheet', body: 'a,b' },
    txt: { name: 'n.txt', mimeType: 'text/plain', size: '10', body: 'טקסט' },
    big: { name: 'big.csv', mimeType: 'text/csv', size: String(5 * 1024 * 1024), body: 'x' },
    pdf: { name: 'f.pdf', mimeType: 'application/pdf', body: '' },
    dir: { name: 'תיקייה', mimeType: 'application/vnd.google-apps.folder' },
  }) });
  assert.equal((await drive.read('doc')).text, 'export:text/plain:שלום');
  assert.equal((await drive.read('sheet')).text, 'export:text/csv:a,b');
  assert.equal((await drive.read('txt')).text, 'טקסט', 'BOM dropped');
  assert.match((await drive.read('big')).note, /גדול/);
  const pdf = await drive.read('pdf');
  assert.equal(pdf.text, undefined);
  assert.match(pdf.note, /אי אפשר/);
  const dir = await drive.read('dir');
  assert.equal(dir.type, 'folder');
  assert.equal(dir.files[0].owner, 'Dana');
});

test('Drive: a search never sorts (Drive refuses that with fullText); recent does, and can keep to shared files', async () => {
  let seen;
  const fetchImpl = async (url) => {
    if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 'A', expires_in: 3600 }) };
    seen = new URL(url).searchParams;
    return { ok: true, json: async () => ({ files: [] }) };
  };
  const drive = makeDrive({ client_id: 'c', client_secret: 's', refresh_token: 'r' }, { fetchImpl, now: () => NOW });
  await drive.search('דני', 99);
  assert.equal(seen.get('orderBy'), null);
  assert.equal(seen.get('pageSize'), '30');
  await drive.recent({ days: 2, sharedOnly: true });
  assert.equal(seen.get('orderBy'), 'modifiedTime desc');
  assert.match(seen.get('q'), /modifiedTime > '2026-12-13T10:00:00.000Z' and trashed = false and mimeType != 'application\/vnd.google-apps.folder' and sharedWithMe$/);
});

test('[[DRIVE]] questions come out of the reply', () => {
  const r = takeDriveQuestions('מחפש בדרייב.\n[[DRIVE: מה כתוב בתוכנית של דני?]]');
  assert.equal(r.text, 'מחפש בדרייב.');
  assert.deepEqual(r.questions, ['מה כתוב בתוכנית של דני?']);
});

// ---- Several Google accounts ----

import { combineAccounts, makeProposer as proposerFor, pickAccounts, toolsFor as toolsOf } from '../src/google-mcp.js';
import { readAccounts, readCreds as credsFor, hasScope as anyHasScope, GMAIL_SCOPE as GMAIL } from '../src/google.js';
import { readPending as pendingIn, describeEdit as describe } from '../src/drive-edits.js';
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import nodePath from 'node:path';

function accountsDir(tokens) {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'gacc-'));
  for (const [file, t] of Object.entries(tokens)) nodeFs.writeFileSync(nodePath.join(dir, file), JSON.stringify(t));
  return dir;
}
const tok = (email, scope = '') => ({ client_id: 'c', client_secret: 's', refresh_token: `r-${email}`, email, scope });

test('a second account is read from its own token file, the first account first', () => {
  const dir = accountsDir({
    'google-token-b@x.com.json': tok('b@x.com', GMAIL),
    'google-token.json': tok('a@x.com'),
    'google-token-bad.json': { nope: 1 },
  });
  assert.deepEqual(readAccounts(dir).map((a) => a.email), ['a@x.com', 'b@x.com']);
  assert.equal(credsFor(dir).refresh_token, 'r-a@x.com', 'no address: the first account');
  assert.equal(credsFor(dir, 'B@x.com').refresh_token, 'r-b@x.com');
  assert.equal(credsFor(dir, 'c@x.com'), null);
  assert.equal(anyHasScope(dir, GMAIL), true, 'a scope granted to any account counts');
});

test('searches cover every account and say whose result it is; one failing account does not hide the other', async () => {
  const one = { email: 'a@x.com', gmail: { search: async () => [{ subject: 'A' }], thread: async () => { throw new Error('404'); } } };
  const two = { email: 'b@x.com', gmail: { search: async () => { throw new Error('expired'); }, thread: async () => [{ subject: 'T' }] } };
  const { gmail, drive } = combineAccounts([one, two]);
  assert.deepEqual(await gmail.search('x'), [{ account: 'a@x.com', subject: 'A' }, { account: 'b@x.com', error: 'expired' }]);
  assert.deepEqual(await gmail.thread('t1'), [{ account: 'b@x.com', subject: 'T' }], 'a thread is read where it exists');
  assert.equal(drive, null);
});

test('with one account nothing is tagged, so the model sees what it saw before', async () => {
  const only = { email: 'a@x.com', gmail: { search: async () => [{ subject: 'A' }] } };
  assert.deepEqual(await combineAccounts([only]).gmail.search('x'), [{ subject: 'A' }]);
});

test('a proposed edit remembers the account the file is in, and the approval message names it', async () => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'gprop-'));
  const missing = { get: async () => { throw new Error('File not found'); } };
  const found = { get: async () => ({ name: 'יומן', mimeType: 'application/vnd.google-apps.spreadsheet', trashed: false }) };
  const propose = proposerFor(root, [{ email: 'a@x.com', auth: missing }, { email: 'b@x.com', auth: found }], { now: () => 1 });
  const rec = await propose('sheet_append', { fileId: 'abcdefghij1234567890', rows: [['1']] });
  assert.equal(rec.account, 'b@x.com');
  assert.equal(pendingIn(root).edits[0].account, 'b@x.com');
  assert.match(describe(rec), /בחשבון:\* b@x\.com/);
});

test('with a default account, only it is searched unless another account or "all" is named', async () => {
  const mk = (email) => ({ email, gmail: { search: async () => [{ subject: email }], thread: async () => [{ subject: `t-${email}` }] } });
  const g = combineAccounts([mk('biz@x.com'), mk('me@x.com')], 'me@x.com').gmail;
  assert.deepEqual(await g.search('x'), [{ account: 'me@x.com', subject: 'me@x.com' }]);
  assert.deepEqual(await g.search('x', 5, 'biz@x.com'), [{ account: 'biz@x.com', subject: 'biz@x.com' }]);
  assert.equal((await g.search('x', 5, 'all')).length, 2);
  assert.deepEqual(await g.thread('t', undefined), [{ account: 'me@x.com', subject: 't-me@x.com' }]);
  await assert.rejects(async () => g.search('x', 5, 'nobody@x.com'), /no linked account nobody@x\.com/);
  assert.deepEqual(pickAccounts([{ email: 'a' }, { email: 'b' }], '', 'gone@x.com').map((a) => a.email), ['a', 'b'], 'a default that is not linked: all');
});

test('every tool says which account it uses by default, when there are several', () => {
  const tools = toolsOf({ gmail: {}, accounts: { emails: ['biz@x.com', 'me@x.com'], defaultEmail: 'me@x.com' } });
  assert.ok(tools.every((t) => /only me@x\.com/.test(t.inputSchema.properties.account.description)));
  assert.equal(toolsOf({ gmail: {} })[0].inputSchema.properties.account, undefined, 'one account: no extra field');
});

test('an edit looks for its file in the default account only, unless he named another', async () => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'gdef-'));
  const sheet = { get: async () => ({ name: 'גיליון', mimeType: 'application/vnd.google-apps.spreadsheet', trashed: false }) };
  const missing = { get: async () => { throw new Error('File not found'); } };
  const accounts = [{ email: 'biz@x.com', auth: sheet }, { email: 'me@x.com', auth: missing }];
  const propose = proposerFor(root, accounts, { now: () => 1, defaultEmail: 'me@x.com' });
  await assert.rejects(propose('sheet_append', { fileId: 'abcdefghij1234567890', rows: [['1']] }), /File not found/);
  const rec = await propose('sheet_append', { fileId: 'abcdefghij1234567890', rows: [['1']], account: 'biz@x.com' });
  assert.equal(rec.account, 'biz@x.com');
  const doc = await propose('doc_create', { title: 'חדש', text: 'x' });
  assert.equal(doc.account, 'me@x.com', 'a new document goes to the default account');
});
