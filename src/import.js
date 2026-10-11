// Reads a WhatsApp "Export chat" file (iPhone .zip with _chat.txt inside, or
// Android .txt) into { ts, name, text } messages. Pure functions: nothing
// here touches the disk, and the file is never saved.

import { createHash } from 'node:crypto';
import zlib from 'node:zlib';

export const MAX_FILE_BYTES = 150 * 1024 * 1024; // an export with media; only the text inside is read
const MAX_TEXT_BYTES = 50 * 1024 * 1024;

/** The chat text from a .zip or .txt export. Throws on anything else or anything too big. */
export function exportText(buffer) {
  const isZip = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
  const raw = isZip ? chatFromZip(buffer) : buffer;
  return raw.toString('utf8').replace(/^﻿/, '');
}

// Minimal zip reader on Node's zlib: finds the .txt entry through the central
// directory and inflates only that one, with a cap on the inflated size.
function chatFromZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a valid zip');

  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('broken zip directory');
    const nameLen = buf.readUInt16LE(p + 28);
    entries.push({
      method: buf.readUInt16LE(p + 10),
      size: buf.readUInt32LE(p + 20),
      fullSize: buf.readUInt32LE(p + 24),
      offset: buf.readUInt32LE(p + 42),
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }

  const txt = entries.filter((e) => /\.txt$/i.test(e.name));
  const entry = txt.find((e) => /(^|\/)_chat\.txt$/i.test(e.name)) || txt[0];
  if (!entry) throw new Error('no chat text inside the zip');
  if (entry.fullSize > MAX_TEXT_BYTES) throw new Error('chat text too big');

  const h = entry.offset;
  if (buf.readUInt32LE(h) !== 0x04034b50) throw new Error('broken zip entry');
  const start = h + 30 + buf.readUInt16LE(h + 26) + buf.readUInt16LE(h + 28);
  const data = buf.subarray(start, start + entry.size);
  if (entry.method === 0) return data;
  if (entry.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_TEXT_BYTES });
  throw new Error(`unsupported zip compression ${entry.method}`);
}

// Direction marks WhatsApp puts around names, times and media notes.
const MARKS = /[‎‏‪-‮⁦-⁩]/g;

// [11.10.2026, 6:34:33] Name: text      (iPhone)
// 11/10/2026, 06:34 - Name: text        (Android)
// 10/11/26, 6:34:33 PM / 6:34 אחה"צ     (12-hour clocks)
const HEADER =
  /^\[?(\d{1,4})[./-](\d{1,2})[./-](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[\s ]*([AaPp]\.?\s?[Mm]\.?|לפנה["״]צ|אחה["״]צ))?\]?\s*(?:-\s+)?(.*)$/;

const DELETED = /^(this message was deleted|you deleted this message|הודעה זו נמחקה|ההודעה הזו נמחקה|ההודעה נמחקה|מחקת את ההודעה)/i;
// iPhone marks some notes with a left-to-right mark right after "Name: ";
// Android wraps them in <...>. Plain text that merely contains these words is
// left alone.
const MEDIA = /(omitted|הושמט|לא נכלל|attached|מצורף)/i;
// Unmarked notes seen in a real export: "סטיקר הושמט", "התמונה הושמטה", "GIF הושמט".
const MEDIA_NOTE = /^[\p{L}\s]{0,25}(omitted|הושמט|הושמטה|לא נכלל|לא נכללה)$/iu;
// Group events, gendered with a slash in Hebrew: "הצטרף/הצטרפה", "הוסיף/ה".
const EVENT = /\/|joined|left|added|removed|changed|created/i;
const EDITED = /\s*<(this message was edited|ההודעה נערכה)>\s*$/i;

/**
 * What a "Name: text" line is: 'text', 'media' (a note standing in for a
 * photo, sticker...), 'deleted', or 'system' (X joined, X added Y). Events are
 * written under the person's own name: "דנה הצטרף/הצטרפה דרך ההזמנה שלך".
 */
export function classify(name, text, marked = false) {
  if (DELETED.test(text) || (marked && /deleted|נמחק/i.test(text))) return 'deleted';
  if (/^<[^>]+>$/.test(text) || MEDIA_NOTE.test(text) || (marked && MEDIA.test(text))) return 'media';
  if (marked || (text.startsWith(`${name} `) && EVENT.test(text))) return 'system';
  return 'text';
}

/**
 * { messages: [{ ts, name, text }], system, deleted, sample }.
 * System notes ("X added Y") are lines without "Name: ", or ones classify()
 * calls system. Day/month order is inferred from the whole file, defaulting
 * to day first. Times are local.
 */
export function parseExport(text) {
  const raw = [];
  let sample = null;
  for (const line of text.split(/\r?\n/)) {
    const clean = line.replace(MARKS, '');
    if (!sample && clean.trim()) sample = clean;
    const m = clean.match(HEADER);
    if (m) {
      raw.push({ parts: m, body: m[8], marked: /:\s?‎/.test(line) });
    } else if (raw.length) {
      raw[raw.length - 1].body += `\n${line.replace(MARKS, '')}`;
    }
  }

  // 11/10 vs 10/11: any first field over 12 means day first, any second means month first.
  const firsts = raw.map((r) => Number(r.parts[1]));
  const seconds = raw.map((r) => Number(r.parts[2]));
  const yearFirst = firsts.some((n) => n > 31);
  const monthFirst = !yearFirst && !firsts.some((n) => n > 12) && seconds.some((n) => n > 12);

  const messages = [];
  let system = 0;
  let deleted = 0;
  for (const { parts, body, marked } of raw) {
    const [, a, b, c, hh, mm, ss, ampm] = parts;
    let [y, mo, d] = yearFirst ? [a, b, c] : monthFirst ? [c, a, b] : [c, b, a];
    y = Number(y) < 100 ? 2000 + Number(y) : Number(y);
    let h = Number(hh);
    if (ampm) {
      const pm = /^p|אחה/i.test(ampm);
      if (pm && h < 12) h += 12;
      if (!pm && h === 12) h = 0;
    }
    const ts = new Date(y, Number(mo) - 1, Number(d), h, Number(mm), Number(ss || 0)).getTime();

    const sep = body.indexOf(': ');
    if (Number.isNaN(ts) || sep <= 0) {
      system++;
      continue;
    }
    const name = displayName(body.slice(0, sep).trim());
    let msgText = body.slice(sep + 2).replace(EDITED, '').trim();
    const kind = classify(name, msgText, marked);
    if (kind === 'deleted') {
      deleted++;
      continue;
    }
    if (kind === 'system') {
      system++;
      continue;
    }
    if (kind === 'media') msgText = '[מדיה]';
    if (!msgText) continue;
    messages.push({ ts, name, text: msgText });
  }
  return { messages, system, deleted, sample };
}

// A sender missing from the exporter's contacts shows up as a phone number.
// Only the last 4 digits are kept, so no full number lands on disk.
function displayName(raw) {
  const name = raw.replace(/^~[\s ]*/, ''); // iPhone's "~ Name" for non-contacts
  const digits = name.replace(/\D/g, '');
  return /^[+\d\s()-]+$/.test(name) && digits.length >= 7 ? `…${digits.slice(-4)}` : name;
}

/** Same message, same id: importing the same file twice adds nothing. */
export function importId(m) {
  return `imp-${createHash('sha1').update(`${m.ts}|${m.name}|${m.text}`).digest('hex').slice(0, 16)}`;
}

/** The parser's view of a line with letters hidden, for the log when nothing parses. */
export function shapeOf(line) {
  return String(line || '').slice(0, 60).replace(/\p{L}/gu, 'א');
}
