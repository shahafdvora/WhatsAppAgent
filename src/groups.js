// Text from the WhatsApp groups the bot is in, kept locally for a year as one
// JSON line per message. Only the tool-less group calls in claude.js read it,
// never the session that has the fit-agent tools: anyone in a group can write.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'groups');
const DAY = 24 * 60 * 60 * 1000;
const KEEP_MS = 365 * DAY;
// Messages kept on each side of a search hit, so a reply is read with its question.
const CONTEXT = 3;

// Ids already stored, so a message delivered live and again on reconnect is kept once.
const seen = new Set();

const FINALS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };

/** Lowercase, no niqqud, emoji or punctuation, final letters folded: "ברך" then matches "ברכיים". */
export function normalizeText(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[ךםןףץ]/g, (c) => FINALS[c])
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function fileFor(jid) {
  return path.join(DIR, `${jid.split('@')[0]}.jsonl`);
}

/** The group's messages, one per id, oldest first. Late deliveries make the file order unreliable. */
function readAll(jid) {
  let lines;
  try {
    lines = fs.readFileSync(fileFor(jid), 'utf8').split('\n');
  } catch {
    return [];
  }
  const byId = new Map();
  for (const line of lines) {
    if (!line) continue;
    try {
      const m = JSON.parse(line);
      byId.set(m.id, m);
    } catch {
      // A line cut off by a crash mid-write; skip it.
    }
  }
  return [...byId.values()].sort((a, b) => a.ts - b.ts);
}

function writeAll(jid, messages) {
  fs.writeFileSync(fileFor(jid), messages.map((m) => JSON.stringify(m) + '\n').join(''));
}

/** Drops year-old messages and remembers the ids of the rest. Run at startup and daily. */
export function pruneGroups() {
  const cutoff = Date.now() - KEEP_MS;
  for (const jid of storedGroupJids()) {
    const kept = readAll(jid).filter((m) => m.ts > cutoff);
    writeAll(jid, kept);
    for (const m of kept) seen.add(m.id);
  }
}

export function storedGroupJids() {
  if (!fs.existsSync(DIR)) return [];
  return fs
    .readdirSync(DIR)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => `${f.slice(0, -'.jsonl'.length)}@g.us`);
}

/** entry: { id, ts, name, text }. Returns false for a duplicate. */
export function storeGroupMessage(jid, entry) {
  if (seen.has(entry.id)) return false;
  seen.add(entry.id);
  fs.mkdirSync(DIR, { recursive: true });
  fs.appendFileSync(fileFor(jid), JSON.stringify(entry) + '\n');
  return true;
}

// Edits and "delete for everyone" rewrite the file, so the old text is gone
// from disk right away rather than at the next prune.
export function editGroupMessage(jid, id, text) {
  const all = readAll(jid);
  const m = all.find((x) => x.id === id);
  if (!m) return false;
  m.text = text;
  writeAll(jid, all);
  return true;
}

export function deleteGroupMessage(jid, id) {
  const all = readAll(jid);
  const kept = all.filter((x) => x.id !== id);
  if (kept.length === all.length) return false;
  writeAll(jid, kept);
  return true;
}

/** Appends the entries not stored yet, in one write. Returns how many were new. */
export function importGroupMessages(jid, entries) {
  const fresh = entries.filter((e) => !seen.has(e.id));
  if (!fresh.length) return 0;
  for (const e of fresh) seen.add(e.id);
  fs.mkdirSync(DIR, { recursive: true });
  fs.appendFileSync(fileFor(jid), fresh.map((e) => JSON.stringify(e) + '\n').join(''));
  return fresh.length;
}

/**
 * { count, oldest, oldestLive }: the earliest stored { id, ts }, and the
 * earliest the bot received itself. Imported messages have made-up ids, so
 * only oldestLive is a real WhatsApp message.
 */
export function groupStats(jid) {
  const all = readAll(jid);
  const live = all.find((m) => !m.id.startsWith('imp-'));
  const pick = (m) => (m ? { id: m.id, ts: m.ts } : null);
  return { count: all.length, oldest: pick(all[0]), oldestLive: pick(live) };
}

/** The bot left or was removed: nothing from that group stays on disk. */
export function forgetGroup(jid) {
  fs.rmSync(fileFor(jid), { force: true });
}

/**
 * Messages in [fromTs, toTs). With people or keywords, only the hits and their
 * neighbours; people match the sender's name or a mention in the text. Both
 * given means both must match, falling back to either when that finds nothing.
 * Returns the newest `max` and how many older ones were cut.
 */
export function searchGroup(jid, { fromTs, toTs, people = [], keywords = [] }, max = 300) {
  const inRange = readAll(jid).filter((m) => m.ts >= fromTs && m.ts < toTs);
  const p = people.map(normalizeText).filter(Boolean);
  const k = keywords.map(normalizeText).filter(Boolean);
  let picked = inRange;
  let matched = null;

  if (p.length || k.length) {
    const has = (hay, needles) => {
      const h = normalizeText(hay);
      return needles.some((n) => h.includes(n));
    };
    const byPerson = (m) => has(`${m.name} ${m.text}`, p);
    const byWord = (m) => has(m.text, k);
    const indexes = (test) => inRange.flatMap((m, i) => (test(m) ? [i] : []));

    let hits = indexes((m) => (!p.length || byPerson(m)) && (!k.length || byWord(m)));
    if (!hits.length && p.length && k.length) hits = indexes((m) => byPerson(m) || byWord(m));
    matched = hits.length;

    const keep = new Set();
    for (const i of hits) {
      for (let j = Math.max(0, i - CONTEXT); j <= Math.min(inRange.length - 1, i + CONTEXT); j++) keep.add(j);
    }
    picked = inRange.filter((_, i) => keep.has(i));
  }

  const cut = Math.max(0, picked.length - max);
  return { messages: picked.slice(cut), matched, cut };
}
