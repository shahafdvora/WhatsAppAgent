// One-time Gmail link, run on the PC (it opens a browser):
//
//   npm run gmail-auth -- <path to the client_secret_….json downloaded from Google Cloud>
//
// Asks Google for read-only access to שחף's mail and writes gmail-token.json
// next to the bot. That file is a credential: it never goes to GitHub and
// `npm run deploy` does not send it. Copy it to the server by hand (see README).

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeGmail, SCOPE, TOKEN_FILE } from '../src/gmail.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, TOKEN_FILE);

function fail(text) {
  console.error(`\n${text}`);
  process.exit(1);
}

const secretFile = process.argv[2];
if (!secretFile) fail('Usage: npm run gmail-auth -- <client_secret_….json>');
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
    if (!String(body.scope || '').split(' ').includes(SCOPE)) throw new Error(`unexpected scope: ${body.scope}`);
    const creds = { client_id: client.client_id, client_secret: client.client_secret, refresh_token: body.refresh_token };
    const email = await makeGmail(creds).myAddress();
    fs.writeFileSync(OUT, JSON.stringify({ ...creds, email, scope: SCOPE }, null, 2), { mode: 0o600 });
    fs.chmodSync(OUT, 0o600); // the mode above applies only to a new file
    done(`ג׳ימייל חובר (קריאה בלבד) עבור ${email}. אפשר לסגור את החלון.`);
    console.log(`\nConnected ${email}, read-only. Saved ${OUT}`);
    console.log('Now copy it to the server (see README, "Gmail").');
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
    client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPE,
    access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
  })}`;
  console.log(`Opening the browser. If it does not open, paste this:\n\n${url}\n`);
  // Not "cmd /c start": cmd cuts the URL at its first "&".
  const opener = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(opener[0], opener[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
});
