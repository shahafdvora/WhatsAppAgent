// Incoming media: photos שחף sends, saved so the agent can look at them.
//
// The agent runs with `--tools ''` — no Read, no Bash — on שחף's own machine,
// and that stays. Instead the fit-agent exposes `read_incoming_image`, which
// opens exactly one directory and nothing else. This module owns the writing
// end of that directory.
//
// Kept out of index.js so it can be tested without a WhatsApp socket, the same
// way outbound.js is.

import fs from 'node:fs';
import path from 'node:path';

/** Photos are transient context, not an archive: old ones are pruned. */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_FILES = 40;

const EXT = new Map([
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
]);

export function inboxDir(root) {
  return path.resolve(root, 'inbox');
}

/** The image part of a direct message, or null. */
export function imageOf(message) {
  const m = message?.ephemeralMessage?.message || message;
  return m?.imageMessage || m?.viewOnceMessage?.message?.imageMessage || null;
}

/**
 * A file name that is safe on both sides: the fit-agent refuses anything with
 * a separator, so the name must carry no structure at all. Colons are out
 * because Windows treats `a:b` as an alternate data stream.
 */
export function inboxFilename(mimetype, now = new Date()) {
  const ext = EXT.get(String(mimetype || '').split(';')[0].trim().toLowerCase()) || '.jpg';
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace('Z', '');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${rand}${ext}`;
}

/** Deletes photos older than MAX_AGE_MS, and the oldest beyond MAX_FILES. */
export function prune(dir, now = Date.now()) {
  if (!fs.existsSync(dir)) return 0;
  const files = fs
    .readdirSync(dir)
    .map((name) => {
      try {
        return { name, mtime: fs.statSync(path.join(dir, name)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);

  let removed = 0;
  files.forEach((f, i) => {
    if (now - f.mtime <= MAX_AGE_MS && i < MAX_FILES) return;
    try {
      fs.unlinkSync(path.join(dir, f.name));
      removed += 1;
    } catch {
      /* already gone */
    }
  });
  return removed;
}

/** Writes the bytes into the inbox and returns the bare file name. */
export function saveIncomingImage(root, buffer, mimetype) {
  const dir = inboxDir(root);
  fs.mkdirSync(dir, { recursive: true });
  prune(dir);
  const name = inboxFilename(mimetype);
  fs.writeFileSync(path.join(dir, name), buffer);
  return name;
}

/**
 * What the agent is told about a photo.
 *
 * The file name is given plainly rather than hidden behind a marker: the agent
 * has to pass it to `read_incoming_image`, and a name it cannot see is a name
 * it will invent.
 */
export function imagePrompt(filename, caption) {
  const head = `[שחף שלח תמונה. שם הקובץ: ${filename} — קרא אותה עם read_incoming_image.]`;
  return caption ? `${head}\n${caption}` : head;
}

/**
 * What a message actually carries, as field names only.
 *
 * A voice note sometimes reaches the agent as plain text and sometimes not,
 * and the code cannot tell the two apart: WhatsApp's own transcription rides
 * along in `conversation`, so `textOf` reads it without ever knowing an audio
 * message was involved. This reports the shape so the difference can be seen
 * instead of guessed.
 *
 * Field NAMES and lengths only — never the text. A transcript is whatever שחף
 * or a trainee said out loud, and it has no business in a log file.
 */
export function describeMessage(message) {
  const m = message?.ephemeralMessage?.message || message || {};
  const inner = m.viewOnceMessage?.message;
  const keys = [...Object.keys(m), ...(inner ? Object.keys(inner).map((k) => `viewOnce.${k}`) : [])];

  const text = m.conversation || m.extendedTextMessage?.text || '';
  const parts = [`שדות: ${keys.join(', ') || 'אין'}`];
  if (m.audioMessage) {
    parts.push(`אודיו: ${m.audioMessage.seconds ?? '?'}s, ptt=${m.audioMessage.ptt ?? false}`);
    parts.push(text ? `הגיע גם טקסט (${text.length} תווים) — כנראה תמלול` : 'בלי טקסט כלל');
  }
  return parts.join(' | ');
}
