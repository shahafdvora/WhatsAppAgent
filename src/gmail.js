// Gmail, read-only. Search, read a thread, and find threads waiting for שחף's
// reply. The OAuth scope is gmail.readonly, so nothing here can send, delete
// or label mail, whatever a model asks for.
//
// Email is written by strangers. It is read only by a separate Claude call
// that has these tools and nothing else (claude.js: askMail), and the answer
// goes straight to the chat, so mail text never sits in the session that can
// change trainee data. Same rule as the groups and the web.

import fs from 'node:fs';
import path from 'node:path';

export const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const TOKEN_FILE = 'gmail-token.json';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MAX_BODY = 4000;
const MAX_THREAD = 16000;

export const tokenPath = (root) => process.env.GMAIL_TOKEN_FILE || path.join(root, TOKEN_FILE);

/** Whether `npm run gmail-auth` was done and its file copied here. */
export function gmailConfigured(root) {
  try {
    const t = JSON.parse(fs.readFileSync(tokenPath(root), 'utf8'));
    return !!(t.client_id && t.client_secret && t.refresh_token);
  } catch {
    return false;
  }
}

/** A Gmail client. fetchImpl is replaceable for tests. */
export function makeGmail({ client_id, client_secret, refresh_token }, { fetchImpl = fetch, now = Date.now } = {}) {
  let access = null;
  let accessUntil = 0;
  let me = null;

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
        ? 'החיבור לג׳ימייל פג או בוטל. צריך להריץ שוב npm run gmail-auth ולהעתיק את הקובץ לשרת.'
        : `Gmail token: ${res.status} ${body.error || ''}`);
    }
    access = body.access_token;
    accessUntil = now() + (body.expires_in || 3600) * 1000;
    return access;
  }

  async function get(pathAndQuery) {
    const res = await fetchImpl(`${API}${pathAndQuery}`, { headers: { authorization: `Bearer ${await token()}` } });
    if (!res.ok) throw new Error(`Gmail ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return res.json();
  }

  async function myAddress() {
    me ||= (await get('/profile')).emailAddress?.toLowerCase() || '';
    return me;
  }

  const metaQuery = 'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date';

  return {
    myAddress,

    /** Messages matching a Gmail search ("from:x newer_than:3d"), newest first, headers and snippet only. */
    async search(query, max = 15) {
      const n = Math.min(Math.max(Number(max) || 15, 1), 30);
      const list = await get(`/messages?q=${encodeURIComponent(query || '')}&maxResults=${n}`);
      const msgs = await Promise.all((list.messages || []).map((m) => get(`/messages/${m.id}?${metaQuery}`)));
      return msgs.map(summary);
    },

    /** A whole thread as plain text, each message cut to a sane length. */
    async thread(id) {
      const t = await get(`/threads/${encodeURIComponent(id)}?format=full`);
      let left = MAX_THREAD;
      return (t.messages || []).map((m) => {
        const body = bodyText(m.payload).slice(0, Math.min(MAX_BODY, Math.max(left, 0)));
        left -= body.length;
        return { ...summary(m), body };
      });
    },

    /**
     * Inbox threads from the last `days` whose newest message is from someone
     * else and older than `hours`: mail waiting for שחף. Promotions, social,
     * updates and forums are left out.
     */
    async awaitingReply({ hours = 24, days = 7, max = 40 } = {}) {
      const mine = await myAddress();
      const q = `in:inbox newer_than:${Math.min(Math.max(Number(days) || 7, 1), 30)}d -category:promotions -category:social -category:updates -category:forums`;
      const list = await get(`/threads?q=${encodeURIComponent(q)}&maxResults=${Math.min(Number(max) || 40, 50)}`);
      const threads = await Promise.all((list.threads || []).map((t) => get(`/threads/${t.id}?${metaQuery}`)));
      return waitingOn(threads, mine, hours * 60 * 60 * 1000, now());
    },
  };
}

// ---- Pure helpers, exported for the tests ----

export function header(msg, name) {
  const h = (msg.payload?.headers || []).find((x) => x.name?.toLowerCase() === name.toLowerCase());
  return h?.value || '';
}

export function summary(m) {
  return {
    id: m.id,
    threadId: m.threadId,
    from: header(m, 'From'),
    to: header(m, 'To'),
    subject: header(m, 'Subject'),
    date: new Date(Number(m.internalDate || 0)).toISOString(),
    unread: (m.labelIds || []).includes('UNREAD'),
    snippet: decodeEntities(m.snippet || ''),
  };
}

const decode = (data) => Buffer.from(String(data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

function decodeEntities(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

export function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*/g, '\n\n')
    .trim();
}

/** The readable text of a message: text/plain if there is one, else HTML stripped. */
export function bodyText(payload) {
  const parts = [];
  const walk = (p) => {
    if (!p) return;
    if (p.mimeType?.startsWith('multipart/')) (p.parts || []).forEach(walk);
    else if (p.body?.data) parts.push(p);
    else (p.parts || []).forEach(walk);
  };
  walk(payload);
  const plain = parts.find((p) => p.mimeType === 'text/plain');
  if (plain) return decode(plain.body.data).replace(/\r\n/g, '\n').trim();
  const html = parts.find((p) => p.mimeType === 'text/html');
  return html ? htmlToText(decode(html.body.data)) : '';
}

const addressOf = (from) => (String(from).match(/<([^>]+)>/)?.[1] || String(from)).trim().toLowerCase();

/** Threads whose last message is not from `mine` and is older than `olderThanMs`. */
export function waitingOn(threads, mine, olderThanMs, now) {
  const out = [];
  for (const t of threads) {
    const msgs = [...(t.messages || [])].sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
    const last = msgs.at(-1);
    if (!last) continue;
    const from = addressOf(header(last, 'From'));
    if (!from || from === mine) continue;
    if (/no-?reply|mailer-daemon|notifications?@/i.test(from)) continue;
    const age = now - Number(last.internalDate || 0);
    if (age < olderThanMs) continue;
    out.push({ ...summary(last), messages: msgs.length, waitingHours: Math.round(age / 3600000) });
  }
  return out.sort((a, b) => b.waitingHours - a.waitingHours);
}

const MAX_MAIL_QUESTIONS = 2;

/** Pulls [[MAIL: question]] out of a reply: questions the mail call answers. */
export function takeMailQuestions(reply) {
  const questions = [];
  const text = String(reply ?? '')
    .replace(/\[\[MAIL:\s*([\s\S]+?)\s*\]\]/g, (_, q) => {
      questions.push(q.replace(/\s+/g, ' ').trim().slice(0, 500));
      return '';
    })
    .trim();
  return { text, questions: [...new Set(questions.filter(Boolean))].slice(0, MAX_MAIL_QUESTIONS) };
}
