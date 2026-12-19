// Google Drive, read-only: search, recent files, and a file's text. The OAuth
// scope is drive.readonly, so nothing here can change, move, share or delete.
//
// A Drive holds files other people wrote and shared. Like mail, it is read only
// by the separate Google call (claude.js: askGoogle), and the answer goes
// straight to the chat, never into the session with the fit-agent tools.

import { DRIVE_SCOPE, hasScope, makeGoogleAuth, takeLookups } from './google.js';
import { agentHasScope, googleMode } from './google-official.js';

const API = 'https://www.googleapis.com/drive/v3';
const MAX_TEXT = 20000;
const MAX_DOWNLOAD = 2 * 1024 * 1024;
const FIELDS = 'id,name,mimeType,modifiedTime,owners(displayName,emailAddress),lastModifyingUser(displayName),webViewLink,size,shared';

const FOLDER = 'application/vnd.google-apps.folder';
// Google's own formats are exported; these are the text forms they offer.
const EXPORT = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv', // the first sheet only: Drive's limit
  'application/vnd.google-apps.presentation': 'text/plain',
};
// Uploaded files that are already text.
const TEXTLIKE = /^(text\/|application\/(json|xml|csv|x-yaml|yaml))/;

/** Whether `npm run google-auth` was done, with Drive, and its file copied here. */
// In official mode (src/google-official.js) the link is the agent token.
export const driveConfigured = (root) => (googleMode() === 'official' ? agentHasScope(root, DRIVE_SCOPE) : hasScope(root, DRIVE_SCOPE));

/** Pulls [[DRIVE: question]] out of a reply. */
export const takeDriveQuestions = (reply) => takeLookups(reply, 'DRIVE');

/** A string as a Drive query literal: '…' with \ and ' escaped. */
export function literal(s) {
  return `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Drive's q for words in a file's name or text, trash left out. */
export function searchQuery(text) {
  const t = literal(String(text || '').trim().slice(0, 200));
  return `(name contains ${t} or fullText contains ${t}) and trashed = false`;
}

export function fileSummary(f) {
  return {
    id: f.id,
    name: f.name,
    type: f.mimeType === FOLDER ? 'folder' : f.mimeType,
    modified: f.modifiedTime,
    modifiedBy: f.lastModifyingUser?.displayName || '',
    owner: f.owners?.[0]?.displayName || f.owners?.[0]?.emailAddress || '',
    shared: !!f.shared,
    link: f.webViewLink || '',
  };
}

/** A Drive client. fetchImpl is replaceable for tests. */
export function makeDrive(creds, { fetchImpl = fetch, now = Date.now } = {}) {
  const auth = makeGoogleAuth(creds, { fetchImpl, now });

  async function list(q, { max = 15, orderBy } = {}) {
    const n = Math.min(Math.max(Number(max) || 15, 1), 30);
    const params = new URLSearchParams({
      q, pageSize: String(n), fields: `files(${FIELDS})`, supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    });
    // Drive refuses a sort order on a fullText query.
    if (orderBy) params.set('orderBy', orderBy);
    const res = await auth.get(`${API}/files?${params}`);
    return (res.files || []).map(fileSummary);
  }

  return {
    /** Files whose name or text has these words. */
    search(text, max) {
      return list(searchQuery(text), { max });
    },

    /** Files changed in the last `days`, newest first; only ones shared with שחף if sharedOnly. */
    recent({ days = 3, sharedOnly = false, max } = {}) {
      const d = Math.min(Math.max(Number(days) || 3, 1), 60);
      const since = new Date(now() - d * 24 * 60 * 60 * 1000).toISOString();
      const q = `modifiedTime > ${literal(since)} and trashed = false and mimeType != ${literal(FOLDER)}${sharedOnly ? ' and sharedWithMe' : ''}`;
      return list(q, { max, orderBy: 'modifiedTime desc' });
    },

    /** A file's text (Docs, Sheets' first tab, Slides, text files), or a folder's contents. */
    async read(id) {
      const fileId = encodeURIComponent(String(id || ''));
      const meta = await auth.get(`${API}/files/${fileId}?fields=${encodeURIComponent(`${FIELDS}`)}&supportsAllDrives=true`);
      const info = fileSummary(meta);
      if (meta.mimeType === FOLDER) {
        return { ...info, files: await list(`${literal(meta.id)} in parents and trashed = false`, { max: 30, orderBy: 'modifiedTime desc' }) };
      }
      let text;
      if (EXPORT[meta.mimeType]) {
        text = await auth.get(`${API}/files/${fileId}/export?mimeType=${encodeURIComponent(EXPORT[meta.mimeType])}`, { text: true });
      } else if (TEXTLIKE.test(meta.mimeType || '')) {
        if (Number(meta.size || 0) > MAX_DOWNLOAD) return { ...info, note: 'הקובץ גדול מדי לקריאה.' };
        text = await auth.get(`${API}/files/${fileId}?alt=media&supportsAllDrives=true`, { text: true });
      } else {
        return { ...info, note: 'אי אפשר לקרוא את התוכן של סוג הקובץ הזה (רק מסמכים, גיליונות, מצגות וקובצי טקסט). השם והפרטים כאן.' };
      }
      const clean = String(text).replace(/^﻿/, '').replace(/\r\n/g, '\n');
      return { ...info, text: clean.slice(0, MAX_TEXT), cut: clean.length > MAX_TEXT };
    },
  };
}
