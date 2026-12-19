// headersHelper for Google's MCP servers (src/google-official.js).
//
// Claude Code runs this on every connect to a Gmail or Drive MCP server and
// sends what it prints as HTTP headers. It turns the refresh token saved by
//   npm run google-auth -- --agent-client <client_secret_….json>
// into {"Authorization":"Bearer …"}. The access token is kept next to the
// token file until five minutes before it expires, so most connects need no
// call to Google at all.
//
//   node tool/google-mcp-headers.mjs <path to google-agent-token….json>
//
// Prints nothing but the JSON on stdout. A failure goes to stderr with a
// non-zero exit, and never includes a token. Claude Code gives up on a helper
// after 10 seconds, so the call to Google has an 8-second limit.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MARGIN_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 8000;

/** Where the access token for this token file is cached. */
export const cachePath = (tokenFile) => `${tokenFile}.access`;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writePrivate(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows: no POSIX modes */
  }
}

/**
 * The Authorization header for one token file.
 * fetchImpl and now are replaceable for tests.
 */
export async function headersFor(tokenFile, { fetchImpl = fetch, now = Date.now } = {}) {
  const creds = readJson(tokenFile);
  if (!creds?.client_id || !creds?.client_secret || !creds?.refresh_token) {
    throw new Error(`no usable agent token in ${path.basename(tokenFile)} (run npm run google-auth -- --agent-client …)`);
  }
  const cached = readJson(cachePath(tokenFile));
  // A cache from another refresh token (the account was linked again) is ignored.
  if (cached?.access_token && cached.for === creds.refresh_token.slice(-12) && now() < cached.until - MARGIN_MS) {
    return { Authorization: `Bearer ${cached.access_token}` };
  }
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: creds.client_id, client_secret: creds.client_secret,
      refresh_token: creds.refresh_token, grant_type: 'refresh_token',
    }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(body.error === 'invalid_grant'
      ? 'the Google link expired or was revoked: run npm run google-auth -- --agent-client … again and copy the file to the server'
      : `Google token: ${res.status} ${body.error || 'no access_token'}`);
  }
  writePrivate(cachePath(tokenFile), {
    access_token: body.access_token,
    until: now() + (body.expires_in || 3600) * 1000,
    for: creds.refresh_token.slice(-12),
  });
  return { Authorization: `Bearer ${body.access_token}` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write('usage: node tool/google-mcp-headers.mjs <google-agent-token….json>\n');
    process.exit(2);
  }
  headersFor(path.resolve(file))
    .then((h) => process.stdout.write(JSON.stringify(h)))
    .catch((e) => {
      process.stderr.write(`google-mcp-headers: ${e.message}\n`);
      process.exit(1);
    });
}
