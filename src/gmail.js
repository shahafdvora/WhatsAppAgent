// Gmail, read-only. Search, read a thread, and find threads waiting for שחף's
// reply. The OAuth scope is gmail.readonly, so nothing here can send, delete
// or label mail, whatever a model asks for.
//
// Email is written by strangers. It is read only by a separate Claude call
// that has these tools and nothing else (claude.js: askGoogle), and the answer
// goes straight to the chat, so mail text never sits in the session that can
// change trainee data. Same rule as the groups and the web.

import { GMAIL_SCOPE, hasScope, makeGoogleAuth, takeLookups } from './google.js';
import { agentHasScope, googleMode } from './google-official.js';

export const SCOPE = GMAIL_SCOPE;
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MAX_BODY = 4000;
const MAX_THREAD = 16000;

/** Whether `npm run google-auth` was done, with Gmail, and its file copied here. */
// In official mode (src/google-official.js) the link is the agent token.
export const gmailConfigured = (root) => (googleMode() === 'official' ? agentHasScope(root, GMAIL_SCOPE) : hasScope(root, GMAIL_SCOPE));

/** A Gmail client. fetchImpl is replaceable for tests. */
export function makeGmail(creds, { fetchImpl = fetch, now = Date.now } = {}) {
  const auth = makeGoogleAuth(creds, { fetchImpl, now });
  let me = null;

  const get = (pathAndQuery) => auth.get(`${API}${pathAndQuery}`);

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

/** Pulls [[MAIL: question]] out of a reply: questions the Google call answers. */
export const takeMailQuestions = (reply) => takeLookups(reply, 'MAIL');
