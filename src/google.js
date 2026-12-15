// One Google link for the bot: read-only Gmail and read-only Drive, from one
// `npm run google-auth` on the PC. The token file is a credential: git and the
// deploy never send it (see .gitignore and deploy/oracle/update.mjs).
//
// Gmail and Drive are read-only. Docs and Sheets can be edited, but only by
// code that runs an edit שחף approved word for word ("כן ע3"); nothing can
// send mail, delete, move or share anything in his account.

import fs from 'node:fs';
import path from 'node:path';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
// Editing: Docs and Sheets content only. These cannot delete, share or move a
// file, and the bot uses them only for an edit שחף approved (drive-edits.js).
export const DOCS_SCOPE = 'https://www.googleapis.com/auth/documents';
export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
export const SCOPES = [GMAIL_SCOPE, DRIVE_SCOPE, DOCS_SCOPE, SHEETS_SCOPE];
export const TOKEN_FILE = 'google-token.json';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export const tokenPath = (root) => process.env.GOOGLE_TOKEN_FILE || path.join(root, TOKEN_FILE);

// More than one Google account: google-token.json is the first, and each
// further account is google-token-<its address>.json beside it (google-auth
// picks the name). The tools look in all of them.
const EXTRA_TOKEN = /^google-token-[^/\\]+\.json$/;

/** Every saved token file, the first account first. */
export function tokenPaths(root) {
  if (process.env.GOOGLE_TOKEN_FILE) return [process.env.GOOGLE_TOKEN_FILE];
  let extra = [];
  try {
    extra = fs.readdirSync(root).filter((f) => EXTRA_TOKEN.test(f)).sort().map((f) => path.join(root, f));
  } catch {
    // no folder, no accounts
  }
  return [path.join(root, TOKEN_FILE), ...extra];
}

function readToken(file) {
  try {
    const t = JSON.parse(fs.readFileSync(file, 'utf8'));
    return t.client_id && t.client_secret && t.refresh_token ? t : null;
  } catch {
    return null;
  }
}

/** All linked accounts: [{ email, creds }], the first account first. */
export function readAccounts(root) {
  return tokenPaths(root)
    .map((f) => readToken(f))
    .filter(Boolean)
    .map((creds) => ({ email: String(creds.email || '').toLowerCase(), creds }));
}

/**
 * A saved link, or null: the account with this address, or without one the
 * first account. An edit remembers its account, so it runs where it was found.
 */
export function readCreds(root, email) {
  const all = readAccounts(root);
  if (!email) return all[0]?.creds ?? null;
  return all.find((a) => a.email === String(email).toLowerCase())?.creds ?? null;
}

/**
 * Whether any linked account was granted this scope. A link made before a
 * scope was added to SCOPES lacks it until google-auth is run again.
 */
export function hasScope(root, scope) {
  return readAccounts(root).some(({ creds }) => String(creds.scope || '').split(/\s+/).includes(scope));
}

/** Access tokens from the saved refresh token, renewed a minute before they expire. */
export function makeGoogleAuth({ client_id, client_secret, refresh_token }, { fetchImpl = fetch, now = Date.now } = {}) {
  let access = null;
  let accessUntil = 0;

  async function token() {
    if (access && now() < accessUntil - 60_000) return access;
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: 'refresh_token' }).toString(),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error === 'invalid_grant'
        ? 'החיבור לחשבון גוגל פג או בוטל. צריך להריץ שוב npm run google-auth ולהעתיק את הקובץ לשרת.'
        : `Google token: ${res.status} ${body.error || ''}`);
    }
    access = body.access_token;
    accessUntil = now() + (body.expires_in || 3600) * 1000;
    return access;
  }

  /** GET an API URL as JSON, or as text with { text: true }. */
  async function get(url, { text = false } = {}) {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${await token()}` } });
    if (!res.ok) throw new Error(`Google ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return text ? res.text() : res.json();
  }

  /** POST/PUT JSON to an API URL. */
  async function send(method, url, body) {
    const res = await fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    if (!res.ok) throw new Error(`Google ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return res.json();
  }

  return { token, get, send };
}

const MAX_LOOKUPS = 2;

/** Pulls [[KIND: question]] out of a reply (KIND is MAIL or DRIVE), at most two. */
export function takeLookups(reply, kind) {
  const questions = [];
  const text = String(reply ?? '')
    .replace(new RegExp(`\\[\\[${kind}:\\s*([\\s\\S]+?)\\s*\\]\\]`, 'g'), (_, q) => {
      questions.push(q.replace(/\s+/g, ' ').trim().slice(0, 500));
      return '';
    })
    .trim();
  return { text, questions: [...new Set(questions.filter(Boolean))].slice(0, MAX_LOOKUPS) };
}
