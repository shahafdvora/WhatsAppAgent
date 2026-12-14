// WhatsApp bridge. Linked as a device on the bot's number; forwards private
// messages from allowed numbers to Claude and sends the reply back. It also
// keeps the text of the groups it is in, and answers questions about a group
// that is named in a private message. It never writes in a group.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  WAMessageStubType,
  proto,
} from 'baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import qrTerminal from 'qrcode-terminal';
import { answerFromGroup, ask, planGroupSearch } from './claude.js';
import {
  deleteGroupMessage,
  editGroupMessage,
  forgetGroup,
  groupStats,
  importGroupMessages,
  normalizeText,
  pruneGroups,
  searchGroup,
  storedGroupJids,
  storeGroupMessage,
} from './groups.js';
import { exportText, importId, MAX_FILE_BYTES, parseExport, shapeOf } from './import.js';
import { defaultSendable, safeOutputPath as safeOutputPathIn, splitReply } from './outbound.js';
import { describeMessage, imageOf, imagePrompt, saveIncomingImage } from './inbox.js';
import { alreadyRunningMessage, banner, claimLock, EXIT_NO_RESTART, releaseLock } from './startup.js';
import { installCrashHandlers, makeLog } from './logging.js';
import { clearIncidents, incidentMessage, readIncidents, recordIncident } from './incident.js';
import { makeBackoff } from './backoff.js';
import { fullNotice, makeQueue, waitNotice } from './queue.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUTH_DIR = path.join(ROOT, 'auth');
const STATE_FILE = path.join(ROOT, 'state.json');
const QR_FILE = path.join(ROOT, 'qr.png');
// Only files the agents produce may be sent (see outbound.js).
const SENDABLE = defaultSendable(ROOT);

// 05x-xxxxxxx and 9725x-xxxxxxx both normalize to 9725xxxxxxxx.
function normalizeNumber(n) {
  const digits = String(n).replace(/\D/g, '');
  return digits.startsWith('0') ? `972${digits.slice(1)}` : digits;
}

const allowedNumbers = new Set(
  (process.env.ALLOWED_NUMBERS || '').split(',').map((s) => s.trim()).filter(Boolean).map(normalizeNumber),
);
const allowedLids = new Set(
  (process.env.ALLOWED_LIDS || '').split(',').map((s) => s.trim().replace(/@lid$/, '')).filter(Boolean),
);

if (allowedNumbers.size === 0 && allowedLids.size === 0) {
  console.error('ALLOWED_NUMBERS is empty in .env. Refusing to start: the bot would answer nobody.');
  process.exit(EXIT_NO_RESTART);
}

const log = makeLog(ROOT);

// Anything the code did not catch. Without this the process dies with a stack
// trace nobody is watching, and the only symptom is that answers stop.
installCrashHandlers({
  log,
  onFatal: ({ kind, message }) => {
    releaseLock(ROOT);
    recordIncident(ROOT, { reason: `${kind}: ${message.split('\n')[0]}` });
  },
});

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { sessions: {} };
  }
}
const state = loadState();
function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// Oldest missed message still worth answering after the PC wakes up.
const MAX_BACKLOG_MS = 12 * 60 * 60 * 1000;

// messageTimestamp is seconds, sometimes as a protobuf Long.
function msgTime(msg) {
  const t = msg.messageTimestamp;
  const secs = typeof t === 'object' && t !== null ? Number(t.toString()) : Number(t || 0);
  return secs * 1000;
}

// Remembers what was answered, so a message delivered twice (live, then
// again on reconnect) gets one reply.
function markHandled(id, ts) {
  state.handledIds = [...(state.handledIds || []), id].slice(-200);
  state.lastHandledTs = Math.max(state.lastHandledTs || 0, ts);
  saveState();
}

// WhatsApp may address a chat by phone (@s.whatsapp.net) or by a hidden id
// (@lid), with the other form in an "Alt" field. Check every form we get.
function isAllowed(key) {
  const jids = [key.remoteJid, key.remoteJidAlt, key.senderPn].filter(Boolean);
  for (const jid of jids) {
    const [user, server] = jid.split('@');
    const id = user.split(':')[0];
    if (server === 's.whatsapp.net' && allowedNumbers.has(id)) return true;
    if (server === 'lid' && allowedLids.has(id)) return true;
  }
  return false;
}

function textOf(message) {
  if (!message) return null;
  const m = message.ephemeralMessage?.message || message;
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || null;
}

const safeOutputPath = (p, ext) => safeOutputPathIn(p, ext, SENDABLE);

// The bot reads groups but must never write in one.
function send(sock, jid, content) {
  if (jid.endsWith('@g.us')) throw new Error(`refusing to send to group ${jid}`);
  return sock.sendMessage(jid, content);
}

// ---- Groups ----

const DAY = 24 * 60 * 60 * 1000;
const TZ = 'Asia/Jerusalem';
const MAX_GROUP_MESSAGES = 300;
const GROUP_LIST_TTL_MS = 10 * 60 * 1000;

// jid -> subject of every group the bot is in, for spotting a group's name in a question.
let groupNames = new Map();
let groupsFetchedAt = 0;

async function refreshGroups(sock) {
  const all = await sock.groupFetchAllParticipating();
  groupNames = new Map(Object.values(all).map((g) => [g.id, g.subject || '']));
  groupsFetchedAt = Date.now();
}

// Drops what's stored for groups the bot is no longer in (left while offline).
// An empty list is ignored: it could be a bad fetch, and wiping a year of
// messages on a glitch is worse than keeping a stale file until the yearly prune.
async function syncGroups(sock) {
  await refreshGroups(sock);
  if (!groupNames.size) return;
  for (const jid of storedGroupJids()) {
    if (!groupNames.has(jid)) {
      forgetGroup(jid);
      log('deleted messages of a group the bot is no longer in', jid);
    }
  }
}

function bareUser(jid) {
  return String(jid || '').split('@')[0].split(':')[0];
}

// Media is kept as a marker only: the bot never downloads it.
function groupTextOf(message) {
  const m = message?.ephemeralMessage?.message || message;
  if (!m) return null;
  if (m.imageMessage) return `[תמונה] ${m.imageMessage.caption || ''}`.trim();
  if (m.videoMessage) return `[סרטון] ${m.videoMessage.caption || ''}`.trim();
  if (m.audioMessage) return '[הודעה קולית]';
  if (m.documentMessage) return `[קובץ] ${m.documentMessage.fileName || ''}`.trim();
  return textOf(m);
}

// Sender id -> display name. Messages from the phone's history often come
// without a name, so it is learned from any message or contact that has one.
const knownNames = new Map();

function senderIds(msg) {
  return [msg.key?.participant, msg.key?.participantAlt, msg.participant].filter(Boolean).map(bareUser);
}

function rememberName(msg) {
  if (msg.pushName) for (const id of senderIds(msg)) knownNames.set(id, msg.pushName);
}

function senderName(msg) {
  if (msg.pushName) return msg.pushName;
  for (const id of senderIds(msg)) if (knownNames.has(id)) return knownNames.get(id);
  return '';
}

/** Returns true if the message was new and stored. */
function keepGroupMessage(msg) {
  const jid = msg.key.remoteJid;
  rememberName(msg);
  const text = groupTextOf(msg.message);
  if (!text || msg.key.fromMe) return false;
  if (!groupNames.has(jid)) groupsFetchedAt = 0; // a group we haven't listed yet
  return storeGroupMessage(jid, { id: msg.key.id, ts: msgTime(msg), name: senderName(msg), text });
}

// ---- History from the bot's phone ----
// The phone holds history the computer never got, such as messages shared
// when the bot was added to a group. Like WhatsApp Web's "load older
// messages", the bot asks the phone for it 50 at a time, once per group.

const BACKFILL_PAGE = 50;
const BACKFILL_MAX_PAGES = 20;
const BACKFILL_TIMEOUT_MS = 45 * 1000;
const BACKFILL_MAX_TRIES = 3;

// jid -> the backfill page waiting for the phone's answer.
const pendingPages = new Map();

// Any history the phone sends, asked for or not. Only group messages are kept.
function onHistorySet({ messages = [], contacts = [], syncType, peerDataRequestSessionId }) {
  for (const c of contacts) if (c.id && c.notify) knownNames.set(bareUser(c.id), c.notify);

  const byGroup = new Map();
  for (const msg of messages) {
    const jid = msg.key?.remoteJid || '';
    if (!jid.endsWith('@g.us')) continue;
    if (!byGroup.has(jid)) byGroup.set(jid, []);
    byGroup.get(jid).push(msg);
  }
  for (const [jid, msgs] of byGroup) {
    msgs.forEach(rememberName); // names first, for messages earlier in the batch
    const stored = msgs.filter(keepGroupMessage).length;
    if (stored) log(`history (type ${syncType}): stored ${stored} messages of`, groupNames.get(jid) || jid);
  }

  if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
    for (const [jid, page] of pendingPages) {
      if (byGroup.has(jid) || (page.requestId && page.requestId === peerDataRequestSessionId)) {
        page.done(byGroup.get(jid) || []);
      }
    }
  }
}

/** The phone's batch of messages older than key/ts, or null if it didn't answer. */
function requestOlder(sock, key, ts) {
  return new Promise((resolve) => {
    const page = {
      requestId: null,
      done: (msgs) => {
        clearTimeout(timer);
        pendingPages.delete(key.remoteJid);
        resolve(msgs);
      },
    };
    const timer = setTimeout(() => page.done(null), BACKFILL_TIMEOUT_MS);
    pendingPages.set(key.remoteJid, page);
    sock
      .fetchMessageHistory(BACKFILL_PAGE, key, ts)
      .then((id) => {
        page.requestId = id;
      })
      .catch((e) => {
        log('history request failed:', e.message);
        page.done(null);
      });
  });
}

/** Pages back from the oldest stored message. Returns false if the phone never answered. */
async function backfillGroup(sock, jid, anchor) {
  let key = { remoteJid: jid, fromMe: false, id: anchor.id };
  let ts = anchor.ts;
  let answered = false;
  for (let i = 0; i < BACKFILL_MAX_PAGES && ts > Date.now() - 365 * DAY; i++) {
    const batch = await requestOlder(sock, key, ts);
    // A silent phone after earlier pages most likely means there is nothing older.
    if (batch === null) return answered;
    answered = true;
    const older = batch.filter((m) => msgTime(m) < ts);
    if (!older.length) break;
    // Page on from the oldest message of any kind, so a run of system
    // messages that isn't stored doesn't make the same page come back.
    const oldest = older.reduce((a, b) => (msgTime(a) <= msgTime(b) ? a : b));
    key = { remoteJid: jid, fromMe: !!oldest.key.fromMe, id: oldest.key.id };
    ts = msgTime(oldest);
    await new Promise((r) => setTimeout(r, 2000));
  }
  return answered;
}

let backfilling = false;

// Once per group, needing one stored message to ask "older than this".
// A phone that never answers is retried on the next few connections only.
async function backfillGroups(sock) {
  if (backfilling) return;
  backfilling = true;
  try {
    if (Date.now() - groupsFetchedAt > GROUP_LIST_TTL_MS) await refreshGroups(sock);
    state.backfill ||= {};
    for (const [jid, subject] of groupNames) {
      const prev = state.backfill[jid] || {};
      if (prev.done || (prev.tries || 0) >= BACKFILL_MAX_TRIES) continue;
      const before = groupStats(jid);
      if (!before.oldestLive) continue;
      log('asking the phone for older messages of', subject);
      const answered = await backfillGroup(sock, jid, before.oldestLive);
      state.backfill[jid] = answered ? { done: true } : { tries: (prev.tries || 0) + 1 };
      saveState();
      const after = groupStats(jid);
      log(answered
        ? `history of ${subject}: +${after.count - before.count} messages, oldest now ${dayLabel(after.oldest.ts)}`
        : `the phone did not answer for ${subject} (try ${state.backfill[jid].tries}/${BACKFILL_MAX_TRIES})`);
    }
  } finally {
    backfilling = false;
  }
}

/**
 * The group a private message asks about, or null. Needs the word "קבוצה" or
 * "קבוצת" as well as the name, so "קבוצת שריר" in a program question stays
 * with the agent. Emoji are ignored and the longest match wins.
 */
async function findGroup(sock, text) {
  if (!/קבוצ/.test(text)) return null;
  return matchGroup(sock, text);
}

// The full name, plus the parts around a "קבוצת" in it, so "סטודיו קבוצת
// מתאמני בוקר" is also found as "מתאמני בוקר" or "סטודיו". Parts under 4
// letters are too likely to turn up by chance.
function nameVariants(subject) {
  const full = normalizeText(subject);
  const parts = [];
  let run = [];
  for (const w of full.split(' ')) {
    if (/^[הבל]?(קבוצת|קבוצה|group)$/.test(w)) {
      if (run.length) parts.push(run.join(' '));
      run = [];
    } else {
      run.push(w);
    }
  }
  if (run.length) parts.push(run.join(' '));
  return [full, ...parts].filter((n) => n.length >= 4);
}

/** The group whose name appears in the text, or null. */
async function matchGroup(sock, text) {
  if (Date.now() - groupsFetchedAt > GROUP_LIST_TTL_MS) {
    await refreshGroups(sock).catch((e) => log('group list failed:', e.message));
  }
  const t = normalizeText(text);
  let best = null;
  for (const [jid, subject] of groupNames) {
    for (const name of nameVariants(subject)) {
      if (t.includes(name) && (!best || name.length > best.name.length)) {
        best = { jid, subject, name };
      }
    }
  }
  return best;
}

function dayLabel(ts) {
  return new Date(ts).toLocaleDateString('he-IL', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });
}

function stamp(ts) {
  return new Date(ts).toLocaleString('he-IL', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

function todayLabel() {
  const now = new Date();
  const iso = now.toLocaleDateString('en-CA', { timeZone: TZ });
  return `${iso} (${now.toLocaleDateString('he-IL', { timeZone: TZ, weekday: 'long' })})`;
}

// "YYYY-MM-DD" from the search step -> [fromTs, toTs), within the year kept.
// No dates at all means the last 7 days.
function dateRange({ from, to }) {
  const dayStart = (iso) => {
    const t = typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T00:00:00`).getTime() : NaN;
    return Number.isNaN(t) ? null : t;
  };
  const now = Date.now();
  let fromTs = dayStart(from);
  let toTs = dayStart(to);
  const defaulted = fromTs === null && toTs === null;
  toTs = toTs === null ? Infinity : toTs + DAY;
  if (fromTs === null) fromTs = defaulted ? now - 7 * DAY : toTs - 30 * DAY;
  return { fromTs: Math.max(fromTs, now - 365 * DAY), toTs, defaulted };
}

// Search terms come from a model, so keep them short and drop the group's own
// name, which would match nothing useful.
function cleanTerms(list, subject) {
  const name = normalizeText(subject);
  return (Array.isArray(list) ? list : [])
    .filter((t) => typeof t === 'string')
    .map((t) => t.trim())
    .filter((t) => {
      const n = normalizeText(t);
      return n.length >= 2 && !n.includes('קבוצ') && !name.includes(n);
    })
    .slice(0, 12);
}

// Group text goes inside <group> tags as one line per message: no tag
// characters and no line breaks, so a member can't fake another line or tag.
function flat(s) {
  return String(s || '').replace(/</g, '‹').replace(/>/g, '›').replace(/\s*\n\s*/g, ' / ');
}

async function answerAboutGroup(group, question) {
  const terms = await planGroupSearch(question, todayLabel());
  const { fromTs, toTs, defaulted } = dateRange(terms);
  const people = cleanTerms(terms.people, group.subject);
  const keywords = cleanTerms(terms.keywords, group.subject);
  const found = searchGroup(group.jid, { fromTs, toTs, people, keywords }, MAX_GROUP_MESSAGES);
  log('group search', group.subject, JSON.stringify({ from: dayLabel(fromTs), people, keywords }),
    `matched=${found.matched ?? 'all'} sent=${found.messages.length} cut=${found.cut}`);

  const header = `*מתוך הקבוצה ${group.subject}:*`;
  const range = `${dayLabel(fromTs)} עד ${toTs === Infinity ? 'היום' : dayLabel(toTs - DAY)}`;
  const filtered = people.length || keywords.length;
  if (!found.messages.length) {
    return filtered
      ? `${header}\nלא מצאתי הודעות על ${[...people, ...keywords].slice(0, 4).join(', ')} בין ${range}.`
      : `${header}\nאין הודעות בקבוצה בין ${range}.`;
  }

  const lines = found.messages.map((m) => `[${stamp(m.ts)}] ${flat(m.name) || 'לא ידוע'}: ${flat(m.text)}`);
  const notes = [
    `טווח: ${range}${defaulted ? ' (לא צוין זמן בשאלה, אז נלקחו 7 הימים האחרונים)' : ''}.`,
    filtered
      ? `סונן לפי: ${[...people, ...keywords].join(', ')}. ${found.matched} הודעות תאמו, ונשלחו יחד עם 3 הודעות לפני ואחרי כל אחת.`
      : 'לא סונן: אלה כל ההודעות בטווח.',
    found.cut ? `${found.cut} הודעות ישנות יותר בטווח נחתכו. יש לך רק את ${found.messages.length} האחרונות.` : '',
  ].filter(Boolean);
  const prompt = `<group name="${flat(group.subject)}">\n${lines.join('\n')}\n</group>\n\n<search>\n${notes.join('\n')}\n</search>\n\nהשאלה של שחף: ${question}`;
  return `${header}\n${await answerFromGroup(prompt)}`;
}

// ---- Importing an "Export chat" file ----

function documentOf(message) {
  const m = message?.ephemeralMessage?.message || message;
  return m?.documentMessage || m?.documentWithCaptionMessage?.message?.documentMessage || null;
}

function isExportFile(doc) {
  return /\.(zip|txt)$/i.test(doc.fileName || '') || /zip|text\/plain/i.test(doc.mimetype || '');
}

const DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000; // an export with media can be 100MB+

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Baileys' own re-upload path waits for the sender's phone with no time
// limit, which froze the whole queue once. Same steps here, each with a limit.
async function downloadFile(sock, msg) {
  try {
    return await withTimeout(downloadMediaMessage(msg, 'buffer', {}), DOWNLOAD_TIMEOUT_MS, 'download');
  } catch (e) {
    log('file download failed:', e.status ?? e.output?.statusCode ?? '', e.message);
    if (![404, 410].includes(e.status)) throw e;
  }
  log('asking the sender phone to re-upload the file');
  const fresh = await withTimeout(sock.updateMediaMessage(msg), DOWNLOAD_TIMEOUT_MS, 're-upload');
  return withTimeout(downloadMediaMessage(fresh, 'buffer', {}), DOWNLOAD_TIMEOUT_MS, 'download');
}

/**
 * A chat export sent privately: matched to a group the bot is in by the file
 * name (iPhone: "WhatsApp Chat - <group>.zip") or the caption, then only the
 * part from before the bot was in the group is added. Returns the reply text.
 */
async function importExport(sock, msg, doc) {
  const size = Number(String(doc.fileLength ?? 0));
  log(`import: ${doc.fileName || '(no name)'}, ${Math.round(size / 1024)}KB`);
  if (size > MAX_FILE_BYTES) return 'הקובץ גדול מדי (מעל 150MB). ייצא את הצ׳אט בלי מדיה.';

  const hint = `${doc.caption || ''} ${(doc.fileName || '').replace(/\.(zip|txt)$/i, '')}`;
  const group = await matchGroup(sock, hint);
  if (!group) {
    log('import: no group matched the file name or caption');
    const names = [...groupNames.values()].filter(Boolean).map((n) => `• ${n}`).join('\n');
    return `לא זיהיתי לאיזו קבוצה שייך הקובץ. שלח אותו שוב עם שם הקבוצה בכיתוב.${names ? `\nהקבוצות שאני חבר בהן:\n${names}` : ''}`;
  }

  let buffer;
  try {
    buffer = await downloadFile(sock, msg);
  } catch (e) {
    log('import: could not get the file:', e.message);
    return 'לא הצלחתי להוריד את הקובץ מ-WhatsApp. ייצא את הצ׳אט שוב ושלח אותו ישירות מתפריט הייצוא (לא כהעברה של קובץ שכבר נשלח), כשהטלפון מחובר לאינטרנט.';
  }
  log(`import: downloaded ${Math.round(buffer.length / 1024)}KB`);
  if (buffer.length > MAX_FILE_BYTES) return 'הקובץ גדול מדי (מעל 150MB). ייצא את הצ׳אט בלי מדיה.';
  const parsed = parseExport(exportText(buffer));
  const { deleted, sample } = parsed;
  // Notes "sent" under the group's own name are system messages too.
  const groupName = normalizeText(group.subject);
  const messages = parsed.messages.filter((m) => normalizeText(m.name) !== groupName);
  const system = parsed.system + parsed.messages.length - messages.length;
  if (!messages.length) {
    log('import: nothing parsed. first line shape:', shapeOf(sample));
    return 'לא הצלחתי לקרוא הודעות מהקובץ. בדקתי ורשמתי את המבנה שלו ביומן, כדי שאפשר יהיה לתקן.';
  }

  // Up to a minute before the first message the bot got live: the export has
  // minute-precision times, and those messages are already stored with real ids.
  const live = groupStats(group.jid).oldestLive;
  const cutoff = live ? live.ts - 60 * 1000 : Infinity;
  const yearAgo = Date.now() - 365 * DAY;
  const old = messages.filter((m) => m.ts < yearAgo).length;
  const afterJoin = messages.filter((m) => m.ts >= cutoff).length;
  const entries = messages
    .filter((m) => m.ts >= yearAgo && m.ts < cutoff)
    .map((m) => ({ id: importId(m), ...m }));
  const added = importGroupMessages(group.jid, entries);
  log(`import ${group.subject}: parsed=${messages.length} added=${added} dup=${entries.length - added} old=${old} afterJoin=${afterJoin} system=${system} deleted=${deleted}`);

  // reduce, not Math.min(...): a big export would overflow the argument list.
  const first = entries.reduce((a, e) => Math.min(a, e.ts), Infinity);
  const last = entries.reduce((a, e) => Math.max(a, e.ts), 0);
  const lines = [
    added
      ? `ייבאתי ${added.toLocaleString('he-IL')} הודעות מהקבוצה *${group.subject}*, מ-${dayLabel(first)} עד ${dayLabel(last)}.`
      : `לא היו הודעות חדשות לייבא מהקבוצה *${group.subject}*.`,
  ];
  const skipped = [
    entries.length - added && `${entries.length - added} שכבר יובאו קודם`,
    afterJoin && `${afterJoin} מאז שהצטרפתי, שכבר שמורות אצלי`,
    old && `${old} ישנות משנה`,
    system + deleted && `${system + deleted} הודעות מערכת או הודעות שנמחקו`,
  ].filter(Boolean);
  if (skipped.length) lines.push(`דילגתי על: ${skipped.join(', ')}.`);
  return lines.join('\n');
}

let pairingRequested = false;

// One Claude call at a time, in arrival order — bounded, and visible.
const queue = makeQueue();
const reconnect = makeBackoff();

async function handle(sock, msg) {
  const jid = msg.key.remoteJid;
  const text = textOf(msg.message);
  await sock.readMessages([msg.key]);

  // Anything that is not plain text: say what arrived, so a message the bot
  // cannot use is visible here rather than only as a dead-end reply.
  if (!msg.message?.conversation) log('   ', describeMessage(msg.message));

  const doc = documentOf(msg.message);
  if (doc && isExportFile(doc)) {
    log('<- file', doc.fileName || '');
    await sock.sendPresenceUpdate('composing', jid);
    try {
      await send(sock, jid, { text: await importExport(sock, msg, doc) });
    } catch (e) {
      log('import failed:', e.message);
      await send(sock, jid, { text: `הייבוא נכשל: ${e.message.slice(0, 200)}` });
    } finally {
      await sock.sendPresenceUpdate('paused', jid);
    }
    return;
  }

  // A photo: download it into the inbox and hand the agent its file name, so
  // it can look at it with read_incoming_image. Without this the bytes are
  // dropped and a caption arrives with no context at all — worse than silence,
  // because the agent cannot tell that anything was lost.
  let prompt = text;
  const img = imageOf(msg.message);
  if (img) {
    try {
      const buffer = await downloadFile(sock, msg);
      const name = saveIncomingImage(ROOT, buffer, img.mimetype);
      log(`<- image ${name} (${Math.round(buffer.length / 1024)}KB)`);
      prompt = imagePrompt(name, text);
    } catch (e) {
      log('image download failed:', e.message);
      await send(sock, jid, { text: 'לא הצלחתי להוריד את התמונה. אפשר לשלוח שוב?' });
      return;
    }
  }

  if (!prompt) {
    await send(sock, jid, { text: 'כרגע אני מבין טקסט ותמונות. הודעה קולית או סרטון — עדיין לא.' });
    return;
  }
  if (/^\s*(\/new|חדש)\s*$/.test(text)) {
    delete state.sessions[jid];
    saveState();
    await send(sock, jid, { text: 'התחלנו שיחה חדשה.' });
    return;
  }

  log('<-', prompt.slice(0, 80));
  await sock.sendPresenceUpdate('composing', jid);
  try {
    // A question about a group never reaches the agent's session, so group
    // text never sits next to the fit-agent tools.
    // Group matching runs on שחף's own words only — never on the marker added
    // for a photo, and not at all when a photo arrived with no caption.
    const group = text ? await findGroup(sock, text) : null;
    if (group) {
      const { chunks } = splitReply(await answerAboutGroup(group, text)); // no images from group answers
      for (const chunk of chunks) await send(sock, jid, { text: chunk });
      log('-> (group)', (chunks[0] || '').slice(0, 80));
      return;
    }

    const { reply, sessionId } = await ask(prompt, state.sessions[jid]);
    state.sessions[jid] = sessionId;
    saveState();

    const { chunks, images, files } = splitReply(reply || '(אין תשובה)');
    for (const chunk of chunks) await send(sock, jid, { text: chunk });
    for (const p of images) {
      const file = safeOutputPath(p, '.png');
      if (file) await send(sock, jid, { image: fs.readFileSync(file) });
      else log('skipped image outside the allowed folders:', p);
    }
    for (const p of files) {
      const file = safeOutputPath(p, '.pdf');
      if (file) {
        await send(sock, jid, {
          document: fs.readFileSync(file),
          mimetype: 'application/pdf',
          fileName: path.basename(file),
        });
      } else log('skipped file outside the reports folder:', p);
    }
    log('->', (chunks[0] || '').slice(0, 80));
  } catch (e) {
    log('claude failed:', e.message);
    const hint = /authenticat|oauth|token/i.test(e.message) ? '\nהטוקן של קלוד לא תקין, צריך להריץ setup-token מחדש.' : '';
    await send(sock, jid, { text: `משהו נכשל: ${e.message.slice(0, 200)}${hint}` });
  } finally {
    await sock.sendPresenceUpdate('paused', jid);
  }
}

/** Delivers and clears whatever the supervisor or a crash left behind. */
async function reportIncidents(sock) {
  const text = incidentMessage(readIncidents(ROOT));
  if (!text) return;
  const to = [...allowedNumbers][0];
  if (!to) return;
  await send(sock, `${to}@s.whatsapp.net`, { text });
  clearIncidents(ROOT);
  log('reported a fall to', to);
}

async function start() {
  // A pairing code belongs to one socket; a reconnect needs a fresh one.
  pairingRequested = false;
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth,
    // Pairing-code linking is rejected by the phone for some browser
    // identities; macOS + Chrome is the one it accepts reliably.
    browser: Browsers.macOS('Chrome'),
    logger: pino({ level: 'warn' }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    // With BOT_NUMBER set, link by an 8-character code typed on the phone
    // instead of a QR, which works when the PC's screen isn't in front of you.
    if (qr && process.env.BOT_NUMBER && !pairingRequested) {
      pairingRequested = true;
      const code = await sock.requestPairingCode(normalizeNumber(process.env.BOT_NUMBER));
      fs.writeFileSync(path.join(ROOT, 'pairing-code.txt'), code);
      log(`Pairing code: ${code}  (bot's WhatsApp > Linked devices > Link a device > Link with phone number instead)`);
    } else if (qr && !process.env.BOT_NUMBER) {
      qrTerminal.generate(qr, { small: true });
      await QRCode.toFile(QR_FILE, qr, { width: 400 });
      log(`Scan the QR from the bot's WhatsApp: Settings > Linked devices. Also saved to ${QR_FILE}`);
    }
    if (connection === 'open') {
      reconnect.reset();
      fs.rmSync(QR_FILE, { force: true });
      fs.rmSync(path.join(ROOT, 'pairing-code.txt'), { force: true });
      log('connected as', sock.user?.id);
      // Tell שחף what he missed. He cannot be reached while the bot is down,
      // so the first moment it is back up is the first chance to say anything.
      reportIncidents(sock).catch((e) => log('incident report failed:', e.message));
      syncGroups(sock)
        .then(() => backfillGroups(sock))
        .catch((e) => log('group sync failed:', e.message));
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log('Logged out from the phone. Delete the auth folder and run again to re-link.');
        recordIncident(ROOT, { reason: 'וואטסאפ ניתק את המכשיר המקושר. צריך לצמד מחדש.' });
        releaseLock(ROOT);
        process.exit(EXIT_NO_RESTART);
      }
      const wait = reconnect.next();
      log(`connection closed (${code ?? '?'}), reconnecting in ${Math.round(wait / 1000)}s (ניסיון ${reconnect.attempt})`);
      setTimeout(start, wait);
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    for (const msg of messages) {
      const jid = msg.key.remoteJid || '';
      if (msg.key.fromMe || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue;
      // Group messages are only stored, never answered.
      if (jid.endsWith('@g.us')) {
        // The first message of a newly joined group is the anchor its history needs.
        if (keepGroupMessage(msg) && !state.backfill?.[jid]) {
          backfillGroups(sock).catch((e) => log('history backfill failed:', e.message));
        }
        continue;
      }

      // Messages sent while the PC slept arrive on reconnect as 'append', not
      // 'notify'. Answer those too, but only recent ones we haven't handled,
      // so a history sync doesn't replay old conversations.
      const ts = msgTime(msg);
      if (type !== 'notify') {
        const fresh = ts > (state.lastHandledTs || 0) && Date.now() - ts < MAX_BACKLOG_MS;
        if (!fresh) continue;
      }
      if (state.handledIds?.includes(msg.key.id)) continue;

      if (!isAllowed(msg.key)) {
        log('ignored unknown sender', jid, msg.key.remoteJidAlt || msg.key.senderPn || '');
        continue;
      }
      if (type !== 'notify') log('catching up on message from', new Date(ts).toLocaleString('he-IL'));
      markHandled(msg.key.id, ts);
      const { queued, ahead } = queue.add(() => handle(sock, msg));
      if (!queued) {
        log('queue full, refused a message');
        send(sock, jid, { text: fullNotice() }).catch((e) => log('reply failed:', e.message));
        continue;
      }
      const notice = waitNotice(ahead);
      if (notice) send(sock, jid, { text: notice }).catch((e) => log('reply failed:', e.message));
    }
  });

  // Edits and "delete for everyone" in a group are applied to what's stored.
  sock.ev.on('messages.update', (updates) => {
    for (const { key, update } of updates) {
      const jid = key.remoteJid || '';
      if (!jid.endsWith('@g.us')) continue;
      try {
        if (update.messageStubType === WAMessageStubType.REVOKE) {
          if (deleteGroupMessage(jid, key.id)) log('group message deleted by its sender');
        } else if (update.message?.editedMessage) {
          const text = groupTextOf(update.message.editedMessage.message);
          if (text) editGroupMessage(jid, key.id, text);
        }
      } catch (e) {
        log('group update failed:', e.message);
      }
    }
  });

  sock.ev.on('messaging-history.set', (data) => {
    try {
      onHistorySet(data);
    } catch (e) {
      log('history handling failed:', e.message);
    }
  });

  sock.ev.on('groups.update', (updates) => {
    for (const g of updates) if (g.id && g.subject) groupNames.set(g.id, g.subject);
  });

  // Leaving or being removed from a group deletes everything stored from it.
  sock.ev.on('group-participants.update', ({ id, participants, action }) => {
    groupsFetchedAt = 0;
    if (action !== 'remove') return;
    const me = new Set([sock.user?.id, sock.user?.lid].filter(Boolean).map(bareUser));
    const ids = participants.flatMap((p) => (typeof p === 'string' ? [p] : [p.id, p.lid, p.phoneNumber]));
    if (ids.some((j) => j && me.has(bareUser(j)))) {
      forgetGroup(id);
      groupNames.delete(id);
      log('left group, deleted its messages', id);
    }
  });
}

// One bot per linked device. A second one logs both out of WhatsApp, and the
// only symptom is silence.
const lock = claimLock(ROOT);
if (!lock.ok) {
  console.error(alreadyRunningMessage(lock.pid));
  process.exit(EXIT_NO_RESTART);
}
if (lock.ok === 'stale') log('נמצאה נעילה ישנה מתהליך שכבר אינו רץ. ממשיך.');
for (const signal of ['exit', 'SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    releaseLock(ROOT);
    if (signal !== 'exit') process.exit(0);
  });
}

// Which app, from which folder, against which SecondCoach. Printed every time
// because both of those were wrong on 14/12 and nothing said so.
console.log(banner(ROOT));

pruneGroups();
setInterval(() => {
  try {
    pruneGroups();
  } catch (e) {
    log('group prune failed:', e.message);
  }
}, DAY);

start();
