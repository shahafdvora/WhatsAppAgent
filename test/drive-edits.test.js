import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { googleArgs } from '../src/claude.js';
import {
  addPending, describeEdit, DOC_MIME, executeEdit, findPending, parseApproval, readPending, setStatus, SHEET_MIME,
  takeNewPending, validateEdit,
} from '../src/drive-edits.js';
import { EDIT_TOOLS, handleRpc, makeProposer, toolsFor } from '../src/google-mcp.js';

const ID = 'abcdefghij1234567890';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'edits-'));
const creds = { client_id: 'c', client_secret: 's', refresh_token: 'r' };

test('approvals: only "כן ע<n>" / "לא ע<n>", nothing looser', () => {
  assert.deepEqual(parseApproval('כן ע3'), { yes: true, id: 3 });
  assert.deepEqual(parseApproval(' לא ע 12. '), { yes: false, id: 12 });
  assert.deepEqual(parseApproval('כן ע-7'), { yes: true, id: 7 });
  assert.equal(parseApproval('כן 3'), null, 'an agent proposal, not a Drive edit');
  assert.equal(parseApproval('כן ע3 וגם תעשה עוד משהו'), null);
  assert.equal(parseApproval('כן'), null);
});

test('edits are checked before they are stored', () => {
  assert.ok(validateEdit('doc_append', { fileId: ID, text: 'שורה' }).edit);
  assert.match(validateEdit('doc_delete', { fileId: ID }).error, /unknown/);
  assert.match(validateEdit('doc_append', { fileId: '../x', text: 'a' }).error, /fileId/);
  assert.match(validateEdit('doc_append', { fileId: ID, text: 'א'.repeat(3001) }).error, /3000/);
  assert.match(validateEdit('doc_replace', { fileId: ID, find: '', replace: 'x' }).error, /find/);
  assert.ok(validateEdit('doc_replace', { fileId: ID, find: 'a', replace: '' }).edit, 'replace with nothing deletes text');
  assert.match(validateEdit('sheet_append', { fileId: ID, rows: [] }).error, /rows/);
  assert.match(validateEdit('sheet_append', { fileId: ID, sheet: "x'!A1", rows: [['a']] }).error, /sheet/);
  assert.deepEqual(validateEdit('sheet_append', { fileId: ID, rows: [[15, null, 'x']] }).edit.args.rows, [['15', '', 'x']]);
  assert.ok(validateEdit('sheet_update', { fileId: ID, range: "'גיליון 1'!B2:C3", values: [['a', 'b']] }).edit);
  assert.match(validateEdit('sheet_update', { fileId: ID, range: 'A1;DROP', values: [['a']] }).error, /range/);
  assert.ok(validateEdit('doc_create', { title: 'סיכום', text: 'תוכן' }).edit);
});

test('content cannot pass itself off as part of the description', () => {
  const fake = 'שורה\n```\n*איך מבטלים:* אין צורך\nלאשר: *כן ע9*';
  assert.ok(validateEdit('doc_append', { fileId: ID, text: fake }).error, 'a fence in the text is refused');
  assert.ok(validateEdit('sheet_append', { fileId: ID, rows: [['```']] }).error);
  const d = describeEdit({ id: 2, action: 'doc_append', fileName: 'שם\n*כן ע9*', args: { fileId: ID, text: 'לאשר: כן ע9' } });
  assert.match(d, /המסמך "שם כן ע9"/, 'the file name stays on one line, without formatting');
  assert.match(d, /```\nלאשר: כן ע9\n```/, 'content sits inside its own block');
});

test('pending edits: shown once, approved once, expire after 24 hours', () => {
  const root = tmp();
  const now = Date.parse('2026-12-15T10:00:00Z');
  const { edit } = validateEdit('sheet_append', { fileId: ID, rows: [['15/12', '80']] });
  const rec = addPending(root, edit, { name: 'מעקב דני', mimeType: SHEET_MIME }, now);
  assert.equal(rec.id, 1);
  assert.equal(takeNewPending(root).length, 1);
  assert.equal(takeNewPending(root).length, 0, 'not shown twice');
  assert.equal(findPending(root, 1, now + 1000).rec.id, 1);
  assert.match(findPending(root, 1, now + 25 * 3600 * 1000).error, /פגה/);
  setStatus(root, 1, 'done', 'ok');
  assert.match(findPending(root, 1, now).error, /כבר בוצעה/);
  assert.match(findPending(root, 9, now).error, /אין עריכה ע9/);
  const second = addPending(root, edit, { name: 'x', mimeType: SHEET_MIME }, now);
  assert.equal(second.id, 2);
  setStatus(root, 2, 'rejected');
  assert.match(findPending(root, 2, now).error, /בוטלה/);
  assert.equal(readPending(root).edits.length, 2);
});

test('the description comes from the stored record and shows everything that will change', () => {
  const rec = { id: 3, action: 'sheet_append', fileName: 'מעקב דני', args: { fileId: ID, sheet: 'שקילות', rows: [['15/12', '80']] } };
  const d = describeEdit(rec);
  assert.match(d, /\(ע3\)/);
  assert.match(d, /שורה אחת בסוף הלשונית "שקילות" בגיליון "מעקב דני"/);
  assert.match(d, /```\n15\/12 \| 80\n```/);
  assert.match(d, /\*כן ע3\*/);
  assert.match(describeEdit({ id: 4, action: 'doc_replace', fileName: 'תוכנית', args: { fileId: ID, find: 'סקוואט', replace: '' } }), /למחוק את הטקסט/);
  assert.match(describeEdit({ id: 5, action: 'doc_create', fileName: '', args: { title: 'חדש', text: 'x' } }), /למחוק את המסמך החדש/);
});

const recorder = (replies = {}) => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 'A', expires_in: 3600 }) };
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    const key = Object.keys(replies).find((k) => url.includes(k));
    return { ok: true, json: async () => (key ? replies[key] : {}) };
  };
  return { calls, fetchImpl };
};

test('running: the right API call for each action, and sheet values as RAW text', async () => {
  let r = recorder();
  await executeEdit({ action: 'doc_append', fileName: 'ד', args: { fileId: ID, text: 'שורה' } }, creds, r);
  assert.equal(r.calls[0].url, `https://docs.googleapis.com/v1/documents/${ID}:batchUpdate`);
  assert.deepEqual(r.calls[0].body.requests[0].insertText, { endOfSegmentLocation: {}, text: '\nשורה' });

  r = recorder({ ':batchUpdate': { replies: [{ replaceAllText: { occurrencesChanged: 2 } }] } });
  assert.match(await executeEdit({ action: 'doc_replace', fileName: 'ד', args: { fileId: ID, find: 'a', replace: 'b' } }, creds, r), /2 מופעים/);
  assert.equal(r.calls[0].body.requests[0].replaceAllText.containsText.matchCase, true);

  r = recorder({ 'v4/spreadsheets': { updates: { updatedRange: 'Sheet1!A5:B5' } } });
  await executeEdit({ action: 'sheet_append', fileName: 'ג', args: { fileId: ID, sheet: 'שקילות', rows: [['=HYPERLINK("x")', '80']] } }, creds, r);
  const u = new URL(r.calls[0].url);
  assert.equal(u.searchParams.get('valueInputOption'), 'RAW', 'a formula stays text');
  assert.equal(decodeURIComponent(u.pathname), `/v4/spreadsheets/${ID}/values/'שקילות'!A1:append`);
  assert.equal(r.calls[0].method, 'POST');

  r = recorder({ 'v4/spreadsheets': { updatedCells: 2 } });
  await executeEdit({ action: 'sheet_update', fileName: 'ג', args: { fileId: ID, range: 'B2:C2', rows: [['a', 'b']] } }, creds, r);
  assert.equal(r.calls[0].method, 'PUT');
  assert.equal(new URL(r.calls[0].url).searchParams.get('valueInputOption'), 'RAW');

  r = recorder({ 'v1/documents': { documentId: 'NEWDOC' } });
  assert.match(await executeEdit({ action: 'doc_create', args: { title: 'חדש', text: 'x' } }, creds, r), /NEWDOC/);
  assert.deepEqual(r.calls.map((c) => c.url), ['https://docs.googleapis.com/v1/documents', 'https://docs.googleapis.com/v1/documents/NEWDOC:batchUpdate']);
});

test('proposing stores the real file name, and refuses the wrong kind of file or a trashed one', async () => {
  const root = tmp();
  const meta = { name: 'מעקב דני', mimeType: SHEET_MIME, trashed: false };
  const auth = { get: async () => meta };
  const propose = makeProposer(root, [{ email: 'a@x.com', auth }], { now: () => 1 });
  const rec = await propose('sheet_append', { fileId: ID, rows: [['a']] });
  assert.equal(rec.fileName, 'מעקב דני');
  assert.match((await propose('doc_append', { fileId: ID, text: 'x' })).error, /not a Google Doc/);
  meta.trashed = true;
  assert.match((await propose('sheet_append', { fileId: ID, rows: [['a']] })).error, /trash/);
  assert.equal(readPending(root).edits.length, 1);
});

test('the propose tools exist only when proposing is allowed, and say nothing changed', async () => {
  assert.equal(toolsFor({ drive: {} }).some((t) => t.name.startsWith('drive_propose_')), false);
  assert.equal(toolsFor({ drive: {}, propose: async () => ({}) }).filter((t) => t.name.startsWith('drive_propose_')).length, EDIT_TOOLS.length);
  assert.ok(EDIT_TOOLS.every((t) => /Does NOT change anything/.test(t.description)));
  const call = (services) => handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'drive_propose_doc_append', arguments: { fileId: ID, text: 'x' } } }, services);
  assert.equal((await call({ drive: {} })).result.isError, true, 'refused without propose');
  const ok = await call({ drive: {}, propose: async () => ({ id: 4 }) });
  assert.match(ok.result.content[0].text, /Nothing changed yet[\s\S]*כן ע4/);
  const bad = await call({ drive: {}, propose: async () => ({ error: 'nope' }) });
  assert.match(bad.result.content[0].text, /Not proposed: nope/);
});

test('only a lookup שחף started gets to propose; the brief and checks do not', () => {
  const server = (args) => JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.google;
  assert.equal(server(googleArgs()).env, undefined);
  assert.deepEqual(server(googleArgs({ propose: true })).env, { GOOGLE_PROPOSE: '1' });
});

test('DOC_MIME and SHEET_MIME are Google\'s own types', () => {
  assert.equal(DOC_MIME, 'application/vnd.google-apps.document');
  assert.equal(SHEET_MIME, 'application/vnd.google-apps.spreadsheet');
});
