import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MAIL_ARGS } from '../src/claude.js';
import { bodyText, gmailConfigured, htmlToText, makeGmail, SCOPE, takeMailQuestions, waitingOn } from '../src/gmail.js';
import { handleRpc, TOOLS } from '../src/gmail-mcp.js';

const b64 = (s) => Buffer.from(s).toString('base64url');
const H = 3600 * 1000;
const NOW = Date.parse('2026-12-15T10:00:00Z');
const msg = (from, hoursAgo, extra = {}) => ({
  id: `m${hoursAgo}`, threadId: 't', internalDate: String(NOW - hoursAgo * H),
  payload: { headers: [{ name: 'From', value: from }, { name: 'Subject', value: 'נושא' }] }, ...extra,
});

test('the scope is read-only, and nothing else is ever asked for', () => {
  assert.equal(SCOPE, 'https://www.googleapis.com/auth/gmail.readonly');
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
  await assert.rejects(revoked.myAddress(), /gmail-auth/);
});

test('MCP server: handshake, three read-only tools, errors as tool errors', async () => {
  const fake = { search: async (q) => [{ q }], thread: async () => [], awaitingReply: async () => { throw new Error('boom'); } };
  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, fake);
  assert.equal(init.result.serverInfo.name, 'gmail-readonly');
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, fake), null);
  const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, fake);
  assert.deepEqual(list.result.tools.map((t) => t.name), ['gmail_search', 'gmail_read_thread', 'gmail_awaiting_reply']);
  assert.ok(TOOLS.every((t) => !/send|delete|trash|modify|label|draft/i.test(t.name)));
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
  fs.writeFileSync(tokenFile, JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r' }));
  const child = spawn(process.execPath, [path.resolve('src/gmail-mcp.js')], { env: { ...process.env, GMAIL_TOKEN_FILE: tokenFile } });
  const line = new Promise((resolve) => child.stdout.once('data', (d) => resolve(JSON.parse(String(d).split('\n')[0]))));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' })}\n`);
  const reply = await line;
  child.kill();
  assert.equal(reply.id, 7);
  assert.equal(reply.result.tools.length, 3);
});

test('the mail call has the Gmail tools and nothing else, and keeps no session', () => {
  const at = (flag) => MAIL_ARGS[MAIL_ARGS.indexOf(flag) + 1];
  assert.equal(at('--tools'), '');
  assert.equal(at('--allowedTools'), 'mcp__gmail');
  assert.ok(MAIL_ARGS.includes('--strict-mcp-config'));
  assert.ok(MAIL_ARGS.includes('--no-session-persistence'));
  assert.deepEqual(Object.keys(JSON.parse(at('--mcp-config')).mcpServers), ['gmail']);
});

test('[[MAIL]] questions come out of the reply, at most two', () => {
  const r = takeMailQuestions('בודק במייל.\n[[MAIL: מה דנה\n כתבה?]] [[MAIL: a]] [[MAIL: b]] [[MAIL: a]]');
  assert.equal(r.text, 'בודק במייל.');
  assert.deepEqual(r.questions, ['מה דנה כתבה?', 'a']);
});

test('gmailConfigured needs all three parts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-'));
  const prev = process.env.GMAIL_TOKEN_FILE;
  process.env.GMAIL_TOKEN_FILE = path.join(dir, 'x.json');
  try {
    assert.equal(gmailConfigured(dir), false);
    fs.writeFileSync(process.env.GMAIL_TOKEN_FILE, JSON.stringify({ client_id: 'c', client_secret: 's' }));
    assert.equal(gmailConfigured(dir), false);
    fs.writeFileSync(process.env.GMAIL_TOKEN_FILE, JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r' }));
    assert.equal(gmailConfigured(dir), true);
  } finally {
    if (prev === undefined) delete process.env.GMAIL_TOKEN_FILE;
    else process.env.GMAIL_TOKEN_FILE = prev;
  }
});
