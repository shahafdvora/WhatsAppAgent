// One-time Google link, run on the PC (it opens a browser):
//
//   npm run google-auth -- <path to the client_secret_….json downloaded from Google Cloud>
//
// Asks Google for read-only Gmail and Drive, and for editing Docs and Sheets
// (used only for an edit שחף approves word for word), and writes
// google-token.json next to the bot. Whatever he unticks on Google's screen,
// the bot does without. That file is a credential: it never goes to GitHub and
// `npm run deploy` does not send it. Copy it to the server by hand (see README).

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeGmail } from '../src/gmail.js';
import { DOCS_SCOPE, DRIVE_SCOPE, GMAIL_SCOPE, makeGoogleAuth, SCOPES as ALL_SCOPES, SHEETS_SCOPE, TOKEN_FILE } from '../src/google.js';
import { AGENT_TOKEN_FILE } from '../src/google-official.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// --agent-client: the link for Google's MCP servers (GOOGLE_MCP_MODE=official,
// src/google-official.js). It must be made with a separate OAuth client marked
// "Use this client for an AI-powered agent", it asks only for read-only Gmail
// and Drive, and it is saved as google-agent-token.json. The usual link
// (google-token.json) is not touched, so local mode keeps working.
const argv = process.argv.slice(2);
const AGENT = argv.includes('--agent-client');
const SCOPES = AGENT ? [GMAIL_SCOPE, DRIVE_SCOPE] : ALL_SCOPES;
const FIRST_FILE = AGENT ? AGENT_TOKEN_FILE : TOKEN_FILE;
const EXTRA_PREFIX = AGENT ? 'google-agent-token' : 'google-token';
// The first account is google-token.json. Linking a different account adds
// google-token-<address>.json beside it, so both stay linked; linking the same
// account again replaces its own file.
function outFor(email) {
  const first = path.join(ROOT, FIRST_FILE);
  let current = '';
  try {
    current = String(JSON.parse(fs.readFileSync(first, 'utf8')).email || '').toLowerCase();
  } catch {
    return first;
  }
  if (!current || current === email.toLowerCase()) return first;
  return path.join(ROOT, `${EXTRA_PREFIX}-${email.toLowerCase().replace(/[^a-z0-9@._+-]/g, '_')}.json`);
}

function fail(text) {
  console.error(`\n${text}`);
  process.exit(1);
}

const secretFile = argv.find((a) => !a.startsWith('--'));
if (!secretFile) fail('Usage: npm run google-auth -- [--agent-client] <client_secret_….json>');
let client;
try {
  const json = JSON.parse(fs.readFileSync(secretFile, 'utf8'));
  client = json.installed || json.web;
} catch (e) {
  fail(`Could not read ${secretFile}: ${e.message}`);
}
if (!client?.client_id || !client?.client_secret) fail('That file has no client_id/client_secret. Download the OAuth client of type "Desktop app".');

const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const state = randomBytes(16).toString('hex');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/') {
    res.writeHead(404).end();
    return;
  }
  const done = (text) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<p dir="rtl" style="font:20px sans-serif">${text}</p>`);
  if (url.searchParams.get('state') !== state) return done('בקשה לא מוכרת. אפשר לסגור את החלון.');
  const code = url.searchParams.get('code');
  if (!code) {
    done('לא ניתנה הרשאה. אפשר לסגור את החלון ולנסות שוב.');
    fail(`Google said: ${url.searchParams.get('error') || 'no code'}`);
  }
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: client.client_id, client_secret: client.client_secret,
        redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier,
      }).toString(),
    });
    const body = await r.json();
    if (!r.ok || !body.refresh_token) throw new Error(body.error_description || body.error || 'no refresh_token');
    // Keep only the read-only scopes asked for; refuse a link with neither.
    const granted = SCOPES.filter((sc) => String(body.scope || '').split(' ').includes(sc));
    if (!granted.length) throw new Error(`nothing was granted: ${body.scope}`);
    const creds = { client_id: client.client_id, client_secret: client.client_secret, refresh_token: body.refresh_token };
    const email = granted.includes(GMAIL_SCOPE)
      ? await makeGmail(creds).myAddress()
      : (await makeGoogleAuth(creds).get('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)')).user?.emailAddress || '';
    const OUT = outFor(email);
    fs.writeFileSync(OUT, JSON.stringify({ ...creds, email, scope: granted.join(' ') }, null, 2), { mode: 0o600 });
    fs.chmodSync(OUT, 0o600); // the mode above applies only to a new file
    const what = [
      granted.includes(GMAIL_SCOPE) && 'ג׳ימייל (קריאה)',
      granted.includes(DRIVE_SCOPE) && 'דרייב (קריאה)',
      granted.includes(DOCS_SCOPE) && granted.includes(SHEETS_SCOPE) && 'עריכת מסמכים וגיליונות (רק באישור שלך)',
    ].filter(Boolean).join(', ');
    done(`חובר עבור ${email}: ${what}. אפשר לסגור את החלון.`);
    console.log(`\nConnected ${email}. Saved ${OUT}`);
    console.log(`Granted: ${granted.map((sc) => sc.split('/').pop()).join(', ')}`);
    console.log(AGENT
      ? 'Now copy it to the server (see README, "Google דרך שרתי ה-MCP של Google"), then run npm run doctor -- --google.'
      : 'Now copy it to the server (see README, "Google").');
    server.close();
  } catch (e) {
    done('החיבור נכשל. הפרטים בחלון הפקודה.');
    fail(`Token exchange failed: ${e.message}`);
  }
});

let redirect;
server.listen(0, '127.0.0.1', () => {
  redirect = `http://127.0.0.1:${server.address().port}`;
  const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
  })}`;
  console.log(`Opening the browser. If it does not open, paste this:\n\n${url}\n`);
  // Not "cmd /c start": cmd cuts the URL at its first "&".
  const opener = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(opener[0], opener[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
});
