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
import {
  answerFromGroup, answerFromWeb, ask, askGoogle, checkInBackground, planGroupSearch, promptIsStale, promptVersion, setPromptExtra,
  unansweredInGroup,
} from './claude.js';
import { driveConfigured, takeDriveQuestions } from './drive.js';
import {
  describeEdit, editingConfigured, executeEdit, findPending, parseApproval, readPending, setStatus, takeNewPending,
} from './drive-edits.js';
import { readAccounts, readCreds } from './google.js';
import { gmailConfigured, takeMailQuestions } from './gmail.js';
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
import { createSendLimiter, reconnectDelay, STOP_EXIT_CODE, stopReason } from './guard.js';
import { exportText, importId, MAX_FILE_BYTES, parseExport, shapeOf } from './import.js';
import { defaultSendable, safeOutputPath as safeOutputPathIn, splitReply } from './outbound.js';
import { audioOf, MAX_VOICE_SECONDS, transcribe, voiceInstalled, warmUpVoice } from './voice.js';
import { privateDetail, takeWebQuestions } from './web.js';
import {
  captionOf, describeOther, documentName, isPdf, MAX_PDF_BYTES, noAnswerKind, otherPrompt, pdfPrompt, savePdfPages, unwrap,
} from './incoming.js';
import { applyLogins, fitAgent, LOGIN_CHECK_MS, loginsDue, loginsLine, loginText, newLogins, readLogins } from './logins.js';
import { describeMessage, imageOf, imagePrompt, saveIncomingImage } from './inbox.js';
import { alreadyRunningMessage, banner, claimLock, EXIT_NO_RESTART, releaseLock } from './startup.js';
import { installCrashHandlers, makeLog } from './logging.js';
import { clearIncidents, incidentMessage, readIncidents, recordIncident } from './incident.js';
import { fullNotice, makeQueue, waitNotice } from './queue.js';
import {
  addJob, addOpen, addTask, appendMemory, backgroundReply, briefDue, briefRetryDue, israelClock, nextBriefRetry, selfDescription, cancelTask, carryNotice, checkDue, closeOpen,
  dueTask, fillTemplate, finishJob, israelNow, openBlock, parseCommand, parseUrgent, proactiveConfig, proactiveState,
  readMemory, recordUrgent, statusLines, takeMarkers, taskRan, tasksList, urgentAllowed, validateTask, weekActivity,
  weeklyDue, whenLabel, withAlerts,
} from './proactive.js';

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

// The owner is the first allowed number (or id): the one the brief goes to.
const ownerNumber = [...allowedNumbers][0] || null;
const ownerLid = [...allowedLids][0] || null;
const singlePerson = allowedNumbers.size <= 1 && allowedLids.size <= 1;
function isOwnerKey(key) {
  for (const jid of [key.remoteJid, key.remoteJidAlt, key.senderPn].filter(Boolean)) {
    const [user, server] = jid.split('@');
    const id = user.split(':')[0];
    if (server === 's.whatsapp.net' && ownerNumber && id === ownerNumber) return true;
    // By @lid too when there is one person (the usual setup): WhatsApp may hide
    // the number with no Alt field, which is what ALLOWED_LIDS is for.
    if (server === 'lid' && ownerLid && id === ownerLid && (!ownerNumber || singlePerson)) return true;
  }
  return false;
}

// The chat the owner writes from, as WhatsApp addresses it (it may be an @lid).
// The brief runs in that chat's session, so "כן 2" afterwards has the context.
function ownerJid() {
  if (state.ownerJid) return state.ownerJid;
  return ownerNumber ? `${ownerNumber}@s.whatsapp.net` : `${ownerLid}@lid`;
}

function textOf(message) {
  if (!message) return null;
  const m = message.ephemeralMessage?.message || message;
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || null;
}

const safeOutputPath = (p, ext) => safeOutputPathIn(p, ext, SENDABLE);

// The bot reads groups but must never write in one.
// Over the limit, one notice goes out and everything after it is dropped.
let limitNoticeUntil = 0;
async function send(sock, jid, content) {
  if (jid.endsWith('@g.us')) throw new Error(`refusing to send to group ${jid}`);
  if (await stoppedByLimit(sock, jid)) return;
  limiter.record();
  await sock.sendMessage(jid, content);
}

const limiter = createSendLimiter({
  times: state.sentTimes,
  save: (times) => {
    state.sentTimes = times;
    saveState();
  },
});

/** True when the send limit is reached; tells the user once per block. */
async function stoppedByLimit(sock, jid) {
  const until = limiter.blockedUntil();
  if (!until) return false;
  log('send limit reached, quiet until', new Date(until).toLocaleString('he-IL'));
  if (Date.now() >= limitNoticeUntil) {
    limitNoticeUntil = until;
    const at = new Date(until).toLocaleTimeString('he-IL', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
    await sock.sendMessage(jid, { text: `הגעתי לתקרת ההודעות, כדי לא לסכן את המספר. אפשר לכתוב לי שוב אחרי ${at}.` });
  }
  return true;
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
  // A question about tomorrow is answered by messages already written.
  if (fromTs !== null && fromTs > now) fromTs = toTs = null;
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
    `טווח: ${range}${defaulted ? ' (בשאלה לא צוין זמן שעבר, אז נלקחו 7 הימים האחרונים)' : ''}.`,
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

// ---- Voice messages ----

/**
 * The words of a voice message, shown back to the user first so a misheard name
 * or number is seen. Returns null when there is nothing to answer.
 */
async function hear(sock, msg, audio) {
  const jid = msg.key.remoteJid;
  const seconds = Number(audio.seconds || 0);
  if (!voiceInstalled()) {
    await send(sock, jid, { text: 'הודעות קוליות לא מותקנות כאן. אפשר לכתוב לי.' });
    return null;
  }
  if (seconds > MAX_VOICE_SECONDS) {
    await send(sock, jid, { text: `ההקלטה ארוכה מדי. אני מבין הקלטות של עד ${MAX_VOICE_SECONDS / 60} דקות.` });
    return null;
  }
  const started = Date.now();
  const text = await transcribe(await downloadFile(sock, msg));
  log(`voice: ${seconds}s heard in ${Math.round((Date.now() - started) / 1000)}s`);
  if (!text) {
    await send(sock, jid, { text: 'לא שמעתי דיבור בהקלטה. אפשר לנסות שוב או לכתוב.' });
    return null;
  }
  // Someone else's recording is not an instruction from the user.
  const forwarded = !!audio.contextInfo?.isForwarded;
  const heard = `🎤 _${forwarded ? 'תמלול ההקלטה שהעברת' : 'שמעתי'}:_ ${text}`;
  for (const chunk of splitReply(heard).chunks) await send(sock, jid, { text: chunk });
  return forwarded ? null : text;
}

const VOICE_NOTE = '[ההודעה הזאת הוקלטה בקול ותומללה אוטומטית, וייתכנו בה טעויות בשמות ובמספרים. '
  + 'בתור הזה אפשר רק לקרוא נתונים. אם שחף מבקש שינוי: כתוב בדיוק מה ישתנה, ובקש שיאשר בהודעה כתובה, למשל "כן".]';

// ---- Web lookups ----

async function lookUp(sock, jid, question) {
  const why = privateDetail(question);
  if (why) {
    log('web lookup refused:', why);
    await send(sock, jid, { text: 'לא חיפשתי ברשת, כי החיפוש היה כולל פרט אישי.' });
    return;
  }
  log('web:', question.slice(0, 80));
  try {
    const { chunks } = splitReply(await answerFromWeb(question)); // text only, whatever the page said
    if (!chunks.length) throw new Error('empty answer');
    chunks[0] = `🌐 *מהרשת:*\n${chunks[0]}`;
    for (const chunk of chunks) await send(sock, jid, { text: chunk });
  } catch (e) {
    log('web lookup failed:', e.message);
    await send(sock, jid, { text: 'החיפוש ברשת נכשל. אפשר לנסות שוב.' });
  }
}

// ---- Mail and Drive ----
// Read by askGoogle only: the read-only Google tools and nothing else, and the
// answer goes straight to the chat. Only the owner's chat may ask: it is his
// mail and his files.

const GOOGLE_KINDS = {
  mail: { icon: '📧', from: 'מהמייל', name: 'הג׳ימייל', configured: gmailConfigured },
  drive: { icon: '📁', from: 'מהדרייב', name: 'הגוגל דרייב', configured: driveConfigured },
};

async function googleLookUp(sock, jid, question, kind) {
  const k = GOOGLE_KINDS[kind];
  if (!k.configured(ROOT)) {
    await send(sock, jid, { text: `${k.icon} ${k.name} עוד לא מחובר לבוט. ההוראות ב-README, בחלק "Google".` });
    return;
  }
  log(`${kind}:`, question.slice(0, 80));
  try {
    // A lookup שחף started may propose Drive edits; each one waits for his "כן ע<n>".
    const { chunks } = splitReply(await askGoogle(question, { propose: true })); // text only
    if (!chunks.length) throw new Error('empty answer');
    chunks[0] = `${k.icon} *${k.from}:*\n${chunks[0]}`;
    for (const chunk of chunks) await send(sock, jid, { text: chunk });
  } catch (e) {
    log(`${kind} lookup failed:`, e.message);
    await send(sock, jid, { text: `${k.icon} הבדיקה ב${k.name} נכשלה: ${e.message.slice(0, 200)}` });
  }
  // Each proposed edit, described by code from the stored record, not by the model.
  for (const rec of takeNewPending(ROOT)) {
    log(`drive edit proposed: ע${rec.id} ${rec.action} ${rec.fileName}`);
    for (const chunk of splitReply(describeEdit(rec)).chunks) await send(sock, jid, { text: chunk });
  }
}

/** "כן ע3" runs pending edit 3 exactly as shown, once; "לא ע3" drops it. No model is involved. */
async function runApproval(sock, jid, { yes, id }) {
  const found = findPending(ROOT, id);
  if (found.error) {
    await send(sock, jid, { text: found.error });
    return;
  }
  if (!yes) {
    setStatus(ROOT, id, 'rejected');
    log(`drive edit ע${id} rejected`);
    await send(sock, jid, { text: `בוטלה עריכה ע${id}. שום דבר לא השתנה.` });
    return;
  }
  // The account the file was found in; an edit from before there were two accounts has none: the first.
  const creds = readCreds(ROOT, found.rec.account);
  if (!creds || !editingConfigured(ROOT)) {
    await send(sock, jid, { text: 'לבוט אין הרשאת עריכה בגוגל. צריך להריץ שוב npm run google-auth ולהעתיק את הקובץ לשרת.' });
    return;
  }
  try {
    const result = await executeEdit(found.rec, creds);
    setStatus(ROOT, id, 'done', result);
    log(`drive edit ע${id} done:`, result.slice(0, 80));
    await send(sock, jid, { text: `✅ ע${id}: ${result}` });
    // The conversation learns that it happened, not the text (which may come from a file or a mail).
    carryNotice(proactiveState(state), `עריכה בדרייב ע${id} (${found.rec.action}) אושרה ובוצעה.`);
    saveState();
  } catch (e) {
    setStatus(ROOT, id, 'failed', e.message);
    log(`drive edit ע${id} failed:`, e.message);
    await send(sock, jid, { text: `העריכה ע${id} נכשלה ולא בוצעה: ${e.message.slice(0, 200)}` });
  }
}

/** The brief's mail part, or null when there is nothing (or no Gmail). */
async function mailDigest() {
  if (!gmailConfigured(ROOT)) return null;
  const answer = (await askGoogle(fillTemplate(readTemplate('mail-brief-prompt.md'), {
    today: todayLabel(), memory: readMemory(ROOT),
  }))).trim();
  return answer && !/^אין[.!]?$/.test(answer) ? `📧 *מייל שמחכה לך:*\n${answer}` : null;
}

// ---- Talking to the agent ----

/**
 * A turn in the owner's session that carries what was sent outside it (alerts,
 * job results) and, with open: true, the open items when they changed. Those
 * count as delivered only once the turn succeeded; a failed turn leaves them
 * for the next one, so "כן 1" never meets a session that missed proposal 1.
 */
async function askOwner(jid, text, { readOnly = false, open = false } = {}) {
  const p = proactiveState(state);
  const before = { alerts: p.unseenAlerts, openShown: p.openShown };
  let turn = withAlerts(p, text);
  if (open) {
    const block = openBlock(p);
    if (block !== p.openShown) {
      turn = `[הודעת מערכת מהגשר, לא משחף: הרשימה העדכנית של הפריטים הפתוחים.]\n${block}\n\n${turn}`;
      p.openShown = block;
    }
  }
  saveState();
  try {
    return await askInSession(jid, turn, { readOnly });
  } catch (e) {
    p.unseenAlerts = [...before.alerts, ...p.unseenAlerts].slice(-5);
    p.openShown = before.openShown;
    saveState();
    throw e;
  }
}

/** One turn in a chat's saved session; passes on a changed prompt.md. */
async function askInSession(jid, text, { readOnly = false } = {}) {
  describeSelf();
  const version = promptVersion();
  const promptChanged = promptIsStale(state, jid, version);
  if (promptChanged) log('prompt.md changed, passing it on to the open conversation');
  const { reply, sessionId } = await ask(text, state.sessions[jid], { readOnly, promptChanged });
  state.sessions[jid] = sessionId;
  state.promptVersions = { ...state.promptVersions, [jid]: version };
  saveState();
  return reply;
}

/**
 * Sends a reply: text in chunks, then the charts and reports it names, then
 * lookups. Web lookups with web; mail and Drive ones only with google, which
 * only the owner's own turns get.
 */
async function deliver(sock, jid, reply, { web = true, google = false } = {}) {
  const mail = takeMailQuestions(reply || '(אין תשובה)');
  const drive = takeDriveQuestions(mail.text);
  const asked = mail.questions.length || drive.questions.length;
  const found = takeWebQuestions(drive.text || (asked ? '' : '(אין תשובה)'));
  const { chunks, images, files } = splitReply(found.text);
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
  if (web) for (const q of found.questions) await lookUp(sock, jid, q);
  if (google) {
    for (const q of mail.questions) await googleLookUp(sock, jid, q, 'mail');
    for (const q of drive.questions) await googleLookUp(sock, jid, q, 'drive');
  } else if (asked) {
    log('mail/drive lookup ignored: not the owner\'s turn');
  }
}

// ---- Proactive: morning brief and urgent alerts (see proactive.js) ----

const proactive = proactiveConfig();
const readTemplate = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

/** Questions in the groups left unanswered for over a day. Read by a tool-less call only. */
async function groupsUnanswered() {
  const now = Date.now();
  const memory = readMemory(ROOT);
  const out = [];
  for (const jid of storedGroupJids().slice(0, 8)) {
    const subject = groupNames.get(jid);
    if (!subject) continue;
    const found = searchGroup(jid, { fromTs: now - 2 * DAY, toTs: now }, MAX_GROUP_MESSAGES);
    if (!found.messages.some((m) => m.ts < now - DAY)) continue;
    const lines = found.messages.map((m) => `[${stamp(m.ts)}] ${flat(m.name) || 'לא ידוע'}: ${flat(m.text)}`);
    const prompt = `<זיכרון>\n${memory || '(ריק)'}\n</זיכרון>\n\n<group name="${flat(subject)}">\n${lines.join('\n')}\n</group>\n\nעכשיו: ${stamp(now)}`;
    try {
      const answer = (await unansweredInGroup(prompt)).trim();
      if (answer && !/^אין[.!]?$/.test(answer)) out.push(`*${subject}:*\n${answer}`);
    } catch (e) {
      log('group unanswered check failed:', subject, e.message);
    }
  }
  return out.length ? `💬 *שאלות בקבוצות שמחכות יותר מ-24 שעות:*\n${out.join('\n\n')}` : null;
}

/**
 * The morning brief, in the owner's own session, with read-only tools, then
 * the groups and the mail. A part that fails is tried again later today
 * (proactive.js: nextBriefRetry), and only that part: a retry never sends
 * twice what already arrived. retry is p.briefRetry when this is such a try.
 */
async function runBrief(sock, { manual = false, retry = null } = {}) {
  const p = proactiveState(state);
  const jid = ownerJid();
  const today = israelNow().date;
  const parts = retry ? retry.parts : ['brief', 'groups', 'mail'];
  // Marked first: a brief that fails must not be retried every minute all morning.
  if (!manual && !retry) p.lastBriefDate = today;
  if (retry) p.briefRetry = null; // this try is taken; a new failure sets the next one
  if (!manual || retry) saveState();
  log(manual ? 'brief: asked for' : retry ? `brief: retry ${retry.tries} (${parts.join(', ')})` : 'brief: morning');
  const failed = [];
  let lastError = '';

  if (parts.includes('brief')) {
    await sock.sendPresenceUpdate('composing', jid).catch(() => {});
    try {
      const prompt = fillTemplate(readTemplate('brief-prompt.md'), {
        today: todayLabel(), memory: readMemory(ROOT), open: openBlock(p),
      });
      const reply = await askOwner(jid, prompt, { readOnly: true });
      await deliver(sock, jid, backgroundReply(reply), { web: false });
    } catch (e) {
      log('brief failed:', e.message);
      failed.push('brief');
      lastError = e.message;
    } finally {
      await sock.sendPresenceUpdate('paused', jid).catch(() => {});
    }
  }
  if (parts.includes('groups')) {
    const groups = await groupsUnanswered().catch((e) => log('group unanswered failed:', e.message));
    if (groups) for (const chunk of splitReply(groups).chunks) await send(sock, jid, { text: chunk });
  }
  if (parts.includes('mail')) {
    let mail = null;
    try {
      mail = await mailDigest();
    } catch (e) {
      log('mail digest failed:', e.message);
      failed.push('mail');
      lastError ||= e.message;
    }
    if (mail) for (const chunk of splitReply(mail).chunks) await send(sock, jid, { text: chunk });
  }
  if (!failed.length) return;

  const what = failed.length === 2 ? 'התדריך והמייל' : failed[0] === 'brief' ? 'התדריך' : 'בדיקת המייל של התדריך';
  const reason = lastError.slice(0, 160);
  const tries = (retry?.tries || 0) + 1;
  const at = manual ? null : nextBriefRetry(lastError, { tries });
  if (at) {
    p.briefRetry = { date: today, at, tries, parts: failed };
    saveState();
    log(`brief: will retry ${failed.join(', ')} at ${israelClock(at)}`);
    // One message for the first failure; a later one that is retried again stays quiet.
    if (tries === 1) await send(sock, jid, { text: `⚠️ לא הצלחתי להכין את ${what} (${reason}). אנסה שוב ב-${israelClock(at)}.` });
  } else {
    await send(sock, jid, {
      text: manual
        ? `לא הצלחתי להכין את ${what}: ${reason}`
        : `⚠️ לא הצלחתי להכין את ${what} גם אחרי ${tries} ניסיונות (${reason}). /תדריך מריץ אותו שוב.`,
    });
  }
}

/** The weekly summary with lessons learned, like the brief: read-only, in the owner's conversation. */
async function runWeekly(sock, { manual = false } = {}) {
  const p = proactiveState(state);
  const jid = ownerJid();
  if (!manual) {
    p.lastWeeklyDate = israelNow().date; // marked first, like the brief
    saveState();
  }
  log(manual ? 'weekly: asked for' : 'weekly: scheduled');
  await sock.sendPresenceUpdate('composing', jid).catch(() => {});
  try {
    const memory = readMemory(ROOT);
    const prompt = fillTemplate(readTemplate('weekly-prompt.md'), {
      today: todayLabel(), memory, open: openBlock(p), week: weekActivity(p, memory),
    });
    const reply = await askOwner(jid, prompt, { readOnly: true });
    await deliver(sock, jid, backgroundReply(reply), { web: false });
  } catch (e) {
    log('weekly failed:', e.message);
    await send(sock, jid, { text: `לא הצלחתי להכין את הסיכום השבועי: ${e.message.slice(0, 200)}` });
  } finally {
    await sock.sendPresenceUpdate('paused', jid).catch(() => {});
  }
  // His week in mail and Drive: read by the Google call only, sent straight to the chat.
  const google = await googleWeek().catch((e) => {
    log('google weekly failed:', e.message);
    return `📧📁 לא הצלחתי לסכם את המייל והדרייב: ${e.message.slice(0, 200)}`;
  });
  if (google) for (const chunk of splitReply(google).chunks) await send(sock, jid, { text: chunk });
}

/** The weekly summary's mail and Drive part, or null when there is nothing (or no Google link). */
async function googleWeek() {
  if (!gmailConfigured(ROOT) && !driveConfigured(ROOT)) return null;
  const answer = (await askGoogle(fillTemplate(readTemplate('google-weekly-prompt.md'), {
    today: todayLabel(), memory: readMemory(ROOT),
  }))).trim();
  return answer && !/^אין[.!]?$/.test(answer) ? `📧📁 *השבוע שלך במייל ובדרייב:*\n${answer}` : null;
}

/** A check between briefs: trainees and calendar, then mail. Silent unless something is urgent. */
async function runUrgentCheck(sock) {
  const p = proactiveState(state);
  p.lastCheckAt = Date.now();
  saveState();
  const vars = { today: todayLabel(), memory: readMemory(ROOT), open: openBlock(p) };
  const sources = [['trainees', () => checkInBackground(fillTemplate(readTemplate('urgent-prompt.md'), vars))]];
  if (gmailConfigured(ROOT)) sources.push(['mail', () => askGoogle(fillTemplate(readTemplate('mail-urgent-prompt.md'), vars))]);
  for (const [name, run] of sources) {
    try {
      await sendIfUrgent(sock, name, parseUrgent(await run()));
    } catch (e) {
      log(`urgent check (${name}) failed:`, e.message);
    }
  }
}

async function sendIfUrgent(sock, source, found) {
  const p = proactiveState(state);
  if (!found) {
    log(`urgent check (${source}): nothing urgent`);
    return;
  }
  if (!urgentAllowed(p, proactive, found.key)) {
    log('urgent check: held back (cap or already sent)', found.key);
    return;
  }
  const text = backgroundReply(found.text);
  const { chunks } = splitReply(text); // text only: no files from a check nobody asked for
  if (!chunks.length) return;
  const jid = ownerJid();
  for (const chunk of chunks) await send(sock, jid, { text: chunk });
  recordUrgent(p, found.key, chunks.join('\n'), Date.now(), { carry: source !== 'mail' });
  saveState();
  log('urgent alert sent:', found.key);
}

/** A scheduled task, run like the brief: read-only, in the owner's conversation. */
async function runTask(sock, task) {
  const p = proactiveState(state);
  const jid = ownerJid();
  taskRan(p, task); // marked first, like the brief: a failure is not retried all morning
  saveState();
  log(`task #${task.id}: ${task.title}`);
  try {
    const prompt = fillTemplate(readTemplate('task-prompt.md'), {
      today: todayLabel(), memory: readMemory(ROOT), open: openBlock(p), id: task.id, title: task.title, task: task.prompt,
    });
    const reply = await askOwner(jid, prompt, { readOnly: true });
    await deliver(sock, jid, backgroundReply(reply), { web: false });
  } catch (e) {
    log(`task #${task.id} failed:`, e.message);
    await send(sock, jid, { text: `המשימה המתוזמנת "${task.title}" נכשלה: ${e.message.slice(0, 200)}` });
  }
}

// ---- Background jobs: beside the chat, not in front of it ----

const JOB_TIMEOUT_MS = 20 * 60 * 1000;
const jobQueue = makeQueue({ max: 3 });
const runningJobs = new Set();

/** Sends a finished job's result now, or keeps it for the next connection if it can't be sent. */
async function deliverJobResult(text) {
  const p = proactiveState(state);
  const sock = liveSock;
  try {
    if (!sock) throw new Error('not connected');
    await deliver(sock, ownerJid(), text, { web: false });
  } catch (e) {
    p.undelivered = [...(p.undelivered || []), text].slice(-10);
    saveState();
    log('job result kept until the bot reconnects:', e.message);
    return;
  }
  carryNotice(p, text);
  saveState();
}

async function runJob(job) {
  const p = proactiveState(state);
  log(`job #${job.id} started`);
  let text;
  try {
    const raw = await checkInBackground(fillTemplate(readTemplate('job-prompt.md'), {
      today: todayLabel(), memory: readMemory(ROOT), id: job.id, job: job.text,
    }), { timeoutMs: JOB_TIMEOUT_MS });
    text = backgroundReply(raw) || `✅ משימת רקע #${job.id}: לא יצאה תוצאה.`;
  } catch (e) {
    log(`job #${job.id} failed:`, e.message);
    text = `משימת הרקע #${job.id} נכשלה: ${e.message.slice(0, 200)}`;
  }
  finishJob(p, job.id);
  saveState();
  log(`job #${job.id} done`);
  await deliverJobResult(text);
}

/** Queues a job unless it is already running; refuses past three at once. */
function startJob(job) {
  if (runningJobs.has(job.id)) return true;
  runningJobs.add(job.id);
  const { queued } = jobQueue.add(async () => {
    try {
      await runJob(job);
    } catch (e) {
      log(`job #${job.id} delivery failed:`, e.message);
    } finally {
      runningJobs.delete(job.id);
    }
  });
  if (!queued) {
    runningJobs.delete(job.id);
    finishJob(proactiveState(state), job.id);
    saveState();
  }
  return queued;
}

/** After a reconnect: results that finished while offline, and jobs a restart cut short. */
async function resumeJobs(sock) {
  const p = proactiveState(state);
  for (const job of p.jobs) startJob(job);
  // One at a time, each removed only once it went out: a drop midway keeps the rest.
  while (p.undelivered?.length) {
    const text = p.undelivered[0];
    await deliver(sock, ownerJid(), text, { web: false });
    p.undelivered = p.undelivered.slice(1);
    carryNotice(p, text);
    saveState();
  }
}

/**
 * Acts on the bridge markers in a reply from a turn שחף started, and returns
 * the reply without them plus one line per thing that changed, which the
 * bridge itself sends: what he reads is what was actually done.
 */
function applyMarkers(reply, { typed }) {
  const p = proactiveState(state);
  const m = takeMarkers(reply);
  const done = [];
  if (m.remember.length) {
    appendMemory(ROOT, m.remember);
    log('remembered', m.remember.length, 'note(s)');
  }
  for (const raw of m.open) {
    const item = addOpen(p, raw);
    if (item) done.push(`📌 פתוח #${item.id}: ${item.text}${item.due ? ` (אזכיר עד ${item.due})` : ''}`);
  }
  for (const id of m.closed) {
    const item = closeOpen(p, id);
    if (item) done.push(`✔️ נסגר #${id}: ${item.text}`);
  }
  for (const raw of m.schedule) {
    // A misheard time would quietly run at the wrong hour.
    if (!typed) {
      done.push('⚠️ משימה מתוזמנת נקבעת רק בהודעה כתובה. כתוב לי אותה שוב.');
      continue;
    }
    const v = validateTask(raw);
    const added = v.error ? v : addTask(p, v.task);
    done.push(added.error ? `⚠️ לא קבעתי משימה: ${added.error}.` : `⏰ נקבעה משימה #${added.task.id}: ${added.task.title}, ${whenLabel(added.task)}.`);
  }
  for (const id of m.cancel) {
    // Same rule as scheduling: a misheard number would delete the wrong task.
    if (!typed) {
      done.push('⚠️ ביטול משימה מתוזמנת רק בהודעה כתובה.');
      continue;
    }
    const t = cancelTask(p, id);
    done.push(t ? `🗑️ בוטלה משימה #${id}: ${t.title}.` : `⚠️ אין משימה #${id}.`);
  }
  // Harmless and easy to undo, so a voice message may change it too.
  for (const raw of m.logins) done.push(applyLogins(p, raw));
  for (const text of m.jobs) {
    const job = addJob(p, text);
    done.push(startJob(job)
      ? `🔄 עובד על זה ברקע (משימת רקע #${job.id}). אחזור אליך כשזה מוכן.`
      : '⚠️ יש כבר 3 משימות רקע בעבודה. נסה שוב כשאחת תסתיים.');
  }
  saveState();
  return { text: m.text, done };
}

let liveSock = null;
let proactiveBusy = false;

// Every minute: is the brief or a check due? Queued behind any message being
// answered, so it never runs alongside a turn in the same session.
/** The tool servers in mcp.json, by name. */
function mcpServerNames() {
  try {
    return Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp.json'), 'utf8')).mcpServers || {});
  } catch {
    return [];
  }
}

/** The skills in .claude/skills, each with the start of its description. */
function skillList() {
  const dir = path.join(ROOT, '.claude', 'skills');
  try {
    return fs.readdirSync(dir).sort().map((name) => {
      let about = '';
      try {
        const m = fs.readFileSync(path.join(dir, name, 'SKILL.md'), 'utf8').match(/^description:\s*(.+)$/m);
        about = m ? m[1].trim().split(/[.:]/)[0].slice(0, 80) : '';
      } catch {
        // a folder without SKILL.md is listed by name
      }
      return { name, about };
    });
  } catch {
    return [];
  }
}

/** Tells the agent what it can do and what the bridge does on its own, from what really runs. */
function describeSelf() {
  const emails = readAccounts(ROOT).map((a) => a.email).filter(Boolean);
  const def = String(process.env.GOOGLE_DEFAULT_ACCOUNT || '').trim().toLowerCase();
  setPromptExtra(selfDescription(proactiveState(state), proactive, {
    mail: gmailConfigured(ROOT),
    drive: driveConfigured(ROOT),
    editing: editingConfigured(ROOT),
    servers: mcpServerNames(),
    skills: skillList(),
    logins: fitAgent(ROOT) ? loginsLine(proactiveState(state)) : '',
    defaultAccount: emails.includes(def) ? def : emails.length === 1 ? emails[0] : '',
    otherAccounts: emails,
  }));
}

function proactiveTick() {
  if (!liveSock || proactiveBusy || queue.full) return;
  describeSelf();
  const p = proactiveState(state);
  // One at a time, in this order: the brief, the weekly summary, a scheduled task, a check.
  const brief = briefDue(p, proactive);
  const retry = !brief && briefRetryDue(p, proactive);
  const weekly = !brief && !retry && weeklyDue(p, proactive);
  const task = brief || retry || weekly ? null : dueTask(p, proactive);
  const due = brief ? 'brief' : retry ? 'retry' : weekly ? 'weekly' : task ? 'task' : checkDue(p, proactive) ? 'check' : null;
  if (!due) return;
  const sock = liveSock;
  proactiveBusy = true;
  queue.add(async () => {
    try {
      if (due === 'brief') await runBrief(sock);
      else if (due === 'retry') await runBrief(sock, { retry: p.briefRetry });
      else if (due === 'weekly') await runWeekly(sock);
      else if (due === 'task') await runTask(sock, task);
      else await runUrgentCheck(sock);
    } catch (e) {
      log(`proactive ${due} failed:`, e.message);
    } finally {
      proactiveBusy = false;
    }
  });
}

// Beside the queue, not in it: no Claude call, and an answer in progress
// should not hold up "X just signed in".
let loginsBusy = false;
async function loginsTick() {
  const p = proactiveState(state);
  const agent = fitAgent(ROOT);
  if (!liveSock || loginsBusy || !agent || !state.ownerJid || !loginsDue(p, proactive)) return;
  loginsBusy = true;
  try {
    const { fresh, commit } = newLogins(p, await readLogins(agent));
    if (fresh.length) {
      if (limiter.blockedUntil()) return; // send() would drop it quietly; the next check tells it
      await send(liveSock, ownerJid(), { text: loginText(fresh) });
      log(`login alert: ${fresh.length}`);
    }
    commit();
    saveState();
  } catch (e) {
    log('login check failed:', e.message);
  } finally {
    loginsBusy = false;
  }
}

/** /השהה, /המשך, /תדריך, /שבועי, /סטטוס, /משימות. */
async function runCommand(sock, jid, cmd) {
  const p = proactiveState(state);
  if (cmd === 'pause' || cmd === 'resume') {
    p.paused = cmd === 'pause';
    saveState();
    log('proactive', cmd);
    await send(sock, jid, { text: p.paused ? '⏸️ השהיתי את בדיקות הרקע והתדריך. /המשך כדי לחדש.' : '▶️ בדיקות הרקע והתדריך חזרו לפעול.' });
  } else if (cmd === 'brief') {
    await runBrief(sock, { manual: true });
  } else if (cmd === 'weekly') {
    await runWeekly(sock, { manual: true });
  } else if (cmd === 'tasks') {
    await send(sock, jid, { text: tasksList(p) });
  } else if (cmd === 'status') {
    const waiting = readPending(ROOT).edits.filter((e) => e.status === 'pending' && Date.now() - e.at < 24 * 60 * 60 * 1000);
    const edits = waiting.length ? `\nעריכות בדרייב שמחכות לאישור: ${waiting.map((e) => `ע${e.id}`).join(', ')}.` : '';
    await send(sock, jid, { text: statusLines(p, proactive, readMemory(ROOT)) + edits });
    const reply = await askOwner(jid, '[הודעה מהגשר: שחף כתב /סטטוס. כתוב רק רשימה קצרה של ההצעות שעדיין מחכות לאישור שלו בשיחה הזאת, עם המספרים שלהן. אם אין, כתוב: "אין הצעות שמחכות לאישור."]', { readOnly: true });
    await deliver(sock, jid, backgroundReply(reply), { web: false });
  }
}

let pairingRequested = false;
// Failed connections in a row. Cleared only by a connection that holds, so one
// that opens and drops at once keeps waiting longer.
let failedConnects = 0;
const STABLE_MS = 60 * 1000;

// One Claude call at a time, in arrival order — bounded, and visible.
const queue = makeQueue();

// A message WhatsApp could not decrypt normally arrives again within seconds.
// If it did not, שחף should know it never got here.
const RESEND_WAIT_MS = 90 * 1000;
function askToResend(sock, jid, id, ts) {
  setTimeout(() => {
    if (state.handledIds?.includes(id)) return;
    markHandled(id, ts);
    log('a message was never decrypted', id);
    send(liveSock || sock, jid, { text: `הודעה ששלחת ב-${israelClock(ts)} הגיעה אליי מוצפנת ולא נפתחה. אפשר לשלוח אותה שוב?` })
      .catch((e) => log('reply failed:', e.message));
  }, RESEND_WAIT_MS);
}

async function handle(sock, msg) {
  const jid = msg.key.remoteJid;
  let text = textOf(msg.message) || captionOf(msg.message);
  await sock.readMessages([msg.key]);
  // Before any work: a change must not be made when its answer can't be sent.
  if (await stoppedByLimit(sock, jid)) return;
  if (isOwnerKey(msg.key) && state.ownerJid !== jid) {
    state.ownerJid = jid;
    saveState();
  }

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

  const audio = audioOf(msg.message);
  if (audio) {
    await sock.sendPresenceUpdate('composing', jid);
    try {
      text = await hear(sock, msg, audio);
    } catch (e) {
      log('voice failed:', e.message);
      await send(sock, jid, { text: 'לא הצלחתי לתמלל את ההקלטה. אפשר לנסות שוב או לכתוב.' });
      return;
    } finally {
      await sock.sendPresenceUpdate('paused', jid);
    }
    if (!text) return;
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

  // A PDF becomes page images. Anything else the agent cannot open is described
  // to it, and it answers in its own words, by what was said so far.
  let pdf = false;
  const other = describeOther(msg.message);
  if (doc && isPdf(doc)) {
    await sock.sendPresenceUpdate('composing', jid);
    try {
      if (Number(String(doc.fileLength ?? 0)) > MAX_PDF_BYTES) throw new Error('הקובץ גדול מ-25MB');
      const pages = await savePdfPages(ROOT, await downloadFile(sock, msg));
      log(`<- pdf, ${pages.pages} page(s)`);
      prompt = pdfPrompt(documentName(doc), pages, text);
      pdf = true;
    } catch (e) {
      log('pdf failed:', e.message);
      prompt = otherPrompt(`${other}, והגשר לא הצליח לפתוח אותו (${e.message.slice(0, 120)})`, text);
    }
  } else if (other) prompt = otherPrompt(other, text);
  if (!prompt) return; // a voice note or photo path that already answered
  const attached = !!(img || other);
  if (!attached && /^\s*(\/new|חדש)[\s.]*$/.test(text)) {
    delete state.sessions[jid];
    saveState();
    await send(sock, jid, { text: 'התחלנו שיחה חדשה.' });
    return;
  }
  // "כן ע3" / "לא ע3": a Drive edit, handled here without the agent.
  const approval = !attached && parseApproval(text);
  if (approval) {
    log('<- drive edit', approval.yes ? 'yes' : 'no', approval.id);
    if (jid !== ownerJid()) await send(sock, jid, { text: 'אישור עריכות בדרייב שמור לשחף.' });
    else if (audio && approval.yes) await send(sock, jid, { text: 'עריכה בדרייב מאשרים רק בהודעה כתובה. כתוב לי: כן ע' + approval.id });
    else await runApproval(sock, jid, approval);
    return;
  }
  const cmd = !audio && !attached && parseCommand(text);
  if (cmd) {
    log('<- command', cmd);
    if (jid !== ownerJid()) {
      await send(sock, jid, { text: 'הפקודה הזאת שמורה לשחף.' });
      return;
    }
    try {
      await runCommand(sock, jid, cmd);
    } catch (e) {
      log('command failed:', e.message);
      await send(sock, jid, { text: `משהו נכשל: ${e.message.slice(0, 200)}` });
    }
    return;
  }

  log('<-', prompt.slice(0, 80));
  await sock.sendPresenceUpdate('composing', jid);
  try {
    // A question about a group never reaches the agent's session, so group
    // text never sits next to the fit-agent tools.
    // Group matching runs on שחף's own words only — never on the marker added
    // for a photo, and not at all when a photo arrived with no caption.
    const group = text && !other ? await findGroup(sock, text) : null;
    if (group) {
      const { chunks } = splitReply(await answerAboutGroup(group, text)); // no images from group answers
      for (const chunk of chunks) await send(sock, jid, { text: chunk });
      log('-> (group)', (chunks[0] || '').slice(0, 80));
      return;
    }

    const turn = audio ? `${VOICE_NOTE}\n${prompt}` : prompt;
    const isOwner = jid === ownerJid();
    // A PDF is someone else's text: like a voice note, it cannot lead to a change by itself.
    const readOnly = !!audio || pdf;
    // The owner's turns carry alerts and open items; anyone else's are plain.
    const reply = isOwner
      ? await askOwner(jid, turn, { readOnly, open: true })
      : await askInSession(jid, turn, { readOnly });
    // Memory, open items, scheduled tasks and background jobs belong to the
    // owner: from another allowed number they are dropped, not acted on.
    const { text: answer, done } = isOwner
      ? applyMarkers(reply, { typed: !readOnly })
      : { text: takeMarkers(reply).text, done: [] };
    if (answer || !done.length) await deliver(sock, jid, answer, { google: isOwner });
    if (done.length) await send(sock, jid, { text: done.join('\n') });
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

  let stableTimer;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    // With BOT_NUMBER set, link by an 8-character code typed on the phone
    // instead of a QR, which works when the PC's screen isn't in front of you.
    if (qr && process.env.BOT_NUMBER && !pairingRequested) {
      pairingRequested = true;
      let code;
      try {
        code = await sock.requestPairingCode(normalizeNumber(process.env.BOT_NUMBER));
      } catch (e) {
        // A crash here would restart the process and skip the growing wait.
        log('pairing code request failed:', e.message);
        return;
      }
      fs.writeFileSync(path.join(ROOT, 'pairing-code.txt'), code);
      log(`Pairing code: ${code}  (bot's WhatsApp > Linked devices > Link a device > Link with phone number instead)`);
    } else if (qr && !process.env.BOT_NUMBER) {
      qrTerminal.generate(qr, { small: true });
      await QRCode.toFile(QR_FILE, qr, { width: 400 });
      log(`Scan the QR from the bot's WhatsApp: Settings > Linked devices. Also saved to ${QR_FILE}`);
    }
    if (connection === 'open') {
      fs.rmSync(QR_FILE, { force: true });
      fs.rmSync(path.join(ROOT, 'pairing-code.txt'), { force: true });
      log('connected as', sock.user?.id);
      liveSock = sock;
      resumeJobs(sock).catch((e) => log('job resume failed:', e.message));
      stableTimer = setTimeout(() => {
        failedConnects = 0;
      }, STABLE_MS);
      // Tell שחף what he missed. He cannot be reached while the bot is down,
      // so the first moment it is back up is the first chance to say anything.
      reportIncidents(sock).catch((e) => log('incident report failed:', e.message));
      syncGroups(sock)
        .then(() => backfillGroups(sock))
        .catch((e) => log('group sync failed:', e.message));
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      clearTimeout(stableTimer);
      if (liveSock === sock) liveSock = null;
      const stop = stopReason(code);
      if (stop) {
        log(`STOPPED (${code}): ${stop}`);
        recordIncident(ROOT, { reason: `וואטסאפ סגר את החיבור (${code}): ${stop}` });
        releaseLock(ROOT);
        process.exit(STOP_EXIT_CODE);
      }
      // 515 is the normal restart right after linking, not a failure.
      const wait = reconnectDelay(code === DisconnectReason.restartRequired ? 0 : failedConnects++);
      log(`connection closed, reconnecting in ${wait / 1000}s`, code ?? '');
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
      // Reactions, edits, deletions and undecrypted messages are not answered.
      // An undecrypted one comes again with the same id, so it is not marked.
      const skip = noAnswerKind(msg.message);
      if (skip) {
        log(`no answer needed (${skip}):`, describeMessage(msg.message));
        if (skip === 'silent') markHandled(msg.key.id, ts);
        else if (msg.messageStubType === WAMessageStubType.CIPHERTEXT) askToResend(sock, jid, msg.key.id, ts);
        continue;
      }
      msg.message = unwrap(msg.message);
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
if (voiceInstalled()) warmUpVoice();
setInterval(() => {
  try {
    pruneGroups();
  } catch (e) {
    log('group prune failed:', e.message);
  }
}, DAY);

if (proactive.enabled) {
  setInterval(proactiveTick, 60 * 1000);
  setInterval(loginsTick, LOGIN_CHECK_MS);
  log(`proactive: brief at ${proactive.briefAt}, weekly on day ${proactive.weeklyDay} at ${proactive.weeklyAt}, `
    + `urgent checks every ${proactive.checkEveryHours}h (max ${proactive.maxUrgentPerDay}/day)`);
}

start();
