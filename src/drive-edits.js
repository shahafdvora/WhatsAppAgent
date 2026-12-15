// Editing Google Docs and Sheets, only with שחף's approval of the exact edit.
//
// The Google call reads mail and files other people wrote, so it must never
// be able to change anything by itself. It can only PROPOSE an edit: the MCP
// server stores it here as a pending record. The bridge then shows שחף a
// description built by this code, from the stored record and the file's real
// name in Drive, not from anything the model wrote about it. Only his typed
// "כן ע3" runs that one record, once, here, with no model involved.
//
// What can be done: add text to a document, replace text in a document,
// create a new document, add rows to a sheet, write cells in a sheet. Nothing
// deletes, shares or moves a file; the scopes asked for cannot either.

import fs from 'node:fs';
import path from 'node:path';

import { DOCS_SCOPE, hasScope, makeGoogleAuth, SHEETS_SCOPE } from './google.js';

export const PENDING_FILE = 'drive-pending.json';
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT = 3000;
const MAX_ROWS = 50;
const MAX_COLS = 26;
const MAX_CELL = 500;
const KEEP = 50;

export const DOC_MIME = 'application/vnd.google-apps.document';
export const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

/** The actions, and which kind of file each one works on (null: makes a new one). */
export const ACTIONS = {
  doc_append: DOC_MIME,
  doc_replace: DOC_MIME,
  doc_create: null,
  sheet_append: SHEET_MIME,
  sheet_update: SHEET_MIME,
};

/** Whether the Google link may edit Docs and Sheets (google-auth run with editing). */
export const editingConfigured = (root) => hasScope(root, DOCS_SCOPE) && hasScope(root, SHEETS_SCOPE);

// Content is shown to שחף inside a ``` block, so it can't pass itself off as
// part of the bridge's own description. Content with ``` could close that
// block, so it is refused rather than altered: what he sees is what runs.
const FENCE = '```';

const str = (v, max) => {
  const s = String(v ?? '').replace(/\r\n/g, '\n');
  return s.length > max || s.includes(FENCE) ? null : s;
};

function rows(v) {
  if (!Array.isArray(v) || !v.length || v.length > MAX_ROWS) return null;
  const out = [];
  for (const r of v) {
    if (!Array.isArray(r) || !r.length || r.length > MAX_COLS) return null;
    const cells = r.map((c) => (c === null || c === undefined ? '' : String(c)));
    if (cells.some((c) => c.length > MAX_CELL || c.includes(FENCE))) return null;
    out.push(cells);
  }
  return out;
}

// A sheet range like "A1", "B2:C3", or "'גיליון 1'!B2:C3" (tab names in quotes when they have spaces).
const RANGE = /^(?:(?:'[^']{1,100}'|[^'!\s:]{1,100})!)?[A-Z]{1,3}[0-9]{1,7}(?::[A-Z]{1,3}[0-9]{1,7})?$/;

/** A proposed edit checked and normalised, or { error }. */
export function validateEdit(action, args = {}) {
  if (!(action in ACTIONS)) return { error: `unknown action ${action}` };
  const a = {};
  if (ACTIONS[action]) {
    a.fileId = String(args.fileId || '').trim();
    if (!/^[\w-]{10,200}$/.test(a.fileId)) return { error: 'fileId is missing or malformed' };
  }
  if (action === 'doc_append' || action === 'doc_create') {
    a.text = str(args.text, MAX_TEXT);
    if (!a.text?.trim()) return { error: `text is empty or over ${MAX_TEXT} characters` };
  }
  if (action === 'doc_create') {
    a.title = str(args.title, 120)?.trim();
    if (!a.title) return { error: 'title is empty or too long' };
  }
  if (action === 'doc_replace') {
    a.find = str(args.find, 500);
    a.replace = str(args.replace, MAX_TEXT);
    if (!a.find?.trim() || a.replace === null) return { error: 'find is empty, or find/replace too long' };
  }
  if (action === 'sheet_append') {
    a.sheet = args.sheet ? str(args.sheet, 100)?.trim() : '';
    if (a.sheet === null || /['!]/.test(a.sheet || '')) return { error: 'bad sheet name' };
    a.rows = rows(args.rows);
    if (!a.rows) return { error: `rows must be 1-${MAX_ROWS} lists of 1-${MAX_COLS} cells, each up to ${MAX_CELL} characters` };
  }
  if (action === 'sheet_update') {
    a.range = String(args.range || '').trim();
    if (!RANGE.test(a.range)) return { error: 'range must look like B2 or B2:C5, optionally with the tab name before !' };
    a.rows = rows(args.values ?? args.rows);
    if (!a.rows) return { error: `values must be 1-${MAX_ROWS} lists of 1-${MAX_COLS} cells, each up to ${MAX_CELL} characters` };
  }
  return { edit: { action, args: a } };
}

// ---- Pending edits on disk ----

const file = (root) => path.join(root, PENDING_FILE);

export function readPending(root) {
  try {
    const data = JSON.parse(fs.readFileSync(file(root), 'utf8'));
    return { next: data.next || 1, edits: Array.isArray(data.edits) ? data.edits : [] };
  } catch {
    return { next: 1, edits: [] };
  }
}

function writePending(root, data) {
  const tmp = `${file(root)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ next: data.next, edits: data.edits.slice(-KEEP) }, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file(root));
}

/** Stores a checked edit with the file's real name and type; returns the record. */
export function addPending(root, edit, fileInfo, now = Date.now()) {
  const data = readPending(root);
  const rec = {
    id: data.next++, ...edit, fileName: fileInfo?.name || '', fileType: fileInfo?.mimeType || '',
    at: now, status: 'new',
  };
  data.edits.push(rec);
  writePending(root, data);
  return rec;
}

/** Edits proposed since the bridge last looked, now marked as shown to שחף. */
export function takeNewPending(root) {
  const data = readPending(root);
  const fresh = data.edits.filter((e) => e.status === 'new');
  if (!fresh.length) return [];
  for (const e of fresh) e.status = 'pending';
  writePending(root, data);
  return fresh;
}

/** The record "כן ע<id>" or "לא ע<id>" refers to, or { error } in Hebrew for שחף. */
export function findPending(root, id, now = Date.now()) {
  const rec = readPending(root).edits.find((e) => e.id === id);
  if (!rec) return { error: `אין עריכה ע${id}.` };
  if (rec.status === 'done') return { error: `עריכה ע${id} כבר בוצעה. אישור תקף פעם אחת.` };
  if (rec.status === 'rejected') return { error: `עריכה ע${id} בוטלה.` };
  if (rec.status === 'failed') return { error: `עריכה ע${id} נכשלה קודם. בקש אותה שוב.` };
  if (now - rec.at > TTL_MS) return { error: `עריכה ע${id} פגה (תקפה 24 שעות). בקש אותה שוב.` };
  return { rec };
}

export function setStatus(root, id, status, note = '') {
  const data = readPending(root);
  const rec = data.edits.find((e) => e.id === id);
  if (!rec) return;
  rec.status = status;
  if (note) rec.note = note;
  writePending(root, data);
}

/** "כן ע3" / "לא ע3" (also "כן ע 3", "כן ע-3"), or null. */
export function parseApproval(text) {
  const m = String(text || '').trim().match(/^(כן|לא)\s*ע\s*-?\s*(\d{1,6})\s*[.!]?$/);
  return m ? { yes: m[1] === 'כן', id: Number(m[2]) } : null;
}

// ---- What שחף reads before approving ----

// Names (from Drive, or a title or tab the model chose) on one line, no formatting marks.
const label = (s) => String(s || '').replace(/[\n\r`*_~]+/g, ' ').trim().slice(0, 120);
const block = (s) => `${FENCE}\n${s}\n${FENCE}`;
const rowsText = (r) => block(r.map((cells) => cells.join(' | ')).join('\n'));

/** The full, exact description of an edit, built from the stored record only. */
export function describeEdit(rec) {
  const a = rec.args;
  const name = `"${label(rec.fileName || a.fileId)}"`;
  let what;
  let undo = 'דרך היסטוריית הגרסאות של הקובץ בדרייב (קובץ ← היסטוריית גרסאות).';
  if (rec.action === 'doc_append') what = `להוסיף לסוף המסמך ${name} את הטקסט:\n${block(a.text)}`;
  else if (rec.action === 'doc_replace') {
    what = `להחליף במסמך ${name} כל מופע של:\n${block(a.find)}\nב:\n${a.replace ? block(a.replace) : '(כלום: למחוק את הטקסט)'}`;
  } else if (rec.action === 'doc_create') {
    what = `ליצור מסמך חדש בשם "${label(a.title)}" בתיקייה הראשית של הדרייב, עם התוכן:\n${block(a.text)}`;
    undo = 'למחוק את המסמך החדש בדרייב.';
  } else if (rec.action === 'sheet_append') {
    what = `להוסיף ${a.rows.length === 1 ? 'שורה אחת' : `${a.rows.length} שורות`} בסוף ${a.sheet ? `הלשונית "${label(a.sheet)}" ב` : ''}גיליון ${name}:\n${rowsText(a.rows)}`;
  } else if (rec.action === 'sheet_update') {
    what = `לכתוב בגיליון ${name}, בטווח ${label(a.range)} (במקום מה שיש שם עכשיו):\n${rowsText(a.rows)}`;
  }
  return [
    `✏️ *עריכה בדרייב מחכה לאישור (ע${rec.id})*`,
    `*מה:* ${what}`,
    ...(rec.account ? [`*בחשבון:* ${label(rec.account)}`] : []),
    `*איך מבטלים:* ${undo}`,
    `לאשר: *כן ע${rec.id}*  ·  לבטל: *לא ע${rec.id}*  (תקף 24 שעות)`,
  ].join('\n');
}

// ---- Running an approved edit ----

const DOCS = 'https://docs.googleapis.com/v1/documents';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

/**
 * Runs one approved record. Values go into a sheet as RAW, so a cell that
 * starts with "=" stays text and is never run as a formula. Returns a line
 * saying what was done.
 */
export async function executeEdit(rec, creds, { fetchImpl = fetch } = {}) {
  const g = makeGoogleAuth(creds, { fetchImpl });
  const a = rec.args;
  const id = encodeURIComponent(a.fileId || '');
  if (rec.action === 'doc_append') {
    await g.send('POST', `${DOCS}/${id}:batchUpdate`, {
      requests: [{ insertText: { endOfSegmentLocation: {}, text: `\n${a.text}` } }],
    });
    return `נוסף טקסט לסוף "${rec.fileName}".`;
  }
  if (rec.action === 'doc_replace') {
    const res = await g.send('POST', `${DOCS}/${id}:batchUpdate`, {
      requests: [{ replaceAllText: { containsText: { text: a.find, matchCase: true }, replaceText: a.replace } }],
    });
    const n = res.replies?.[0]?.replaceAllText?.occurrencesChanged || 0;
    return n ? `הוחלפו ${n} מופעים ב-"${rec.fileName}".` : `לא נמצא הטקסט ב-"${rec.fileName}", לא השתנה כלום.`;
  }
  if (rec.action === 'doc_create') {
    const doc = await g.send('POST', DOCS, { title: a.title });
    await g.send('POST', `${DOCS}/${encodeURIComponent(doc.documentId)}:batchUpdate`, {
      requests: [{ insertText: { location: { index: 1 }, text: a.text } }],
    });
    return `נוצר המסמך "${a.title}": https://docs.google.com/document/d/${doc.documentId}/edit`;
  }
  if (rec.action === 'sheet_append') {
    const range = encodeURIComponent(a.sheet ? `'${a.sheet}'!A1` : 'A1');
    const res = await g.send('POST', `${SHEETS}/${id}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
      values: a.rows,
    });
    return `נוספו ${a.rows.length} שורות ל-"${rec.fileName}"${res.updates?.updatedRange ? ` (${res.updates.updatedRange})` : ''}.`;
  }
  if (rec.action === 'sheet_update') {
    const res = await g.send('PUT', `${SHEETS}/${id}/values/${encodeURIComponent(a.range)}?valueInputOption=RAW`, {
      range: a.range, values: a.rows,
    });
    return `עודכנו ${res.updatedCells ?? ''} תאים ב-"${rec.fileName}" (${a.range}).`.replace('  ', ' ');
  }
  throw new Error(`unknown action ${rec.action}`);
}
