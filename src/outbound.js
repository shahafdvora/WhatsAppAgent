// What the bot may send back: the agent's text split into WhatsApp-sized
// chunks, and the image/file paths it asked for — but only files the agents
// produced. Kept out of index.js so it can be tested without a WhatsApp socket.

import fs from 'node:fs';
import path from 'node:path';

export const MAX_CHUNK = 3500;

/**
 * Only files the agents produce may be sent: fit-agent charts (PNG) and
 * Mentally_Coach diagnosis reports (PNG and PDF).
 */
export function defaultSendable(root) {
  return [
    { dir: path.resolve(root, '..', 'SecondCoach', 'charts'), exts: ['.png'] },
    { dir: path.resolve(root, '..', 'Mentally_Coach', 'output', 'reports'), exts: ['.png', '.pdf'] },
  ];
}

/** Pulls [[IMAGE: …]] and [[FILE: …]] out of the reply and splits the rest. */
export function splitReply(reply, maxChunk = MAX_CHUNK) {
  const images = [];
  const files = [];
  const text = String(reply ?? '')
    .replace(/\[\[IMAGE:\s*([^\]]+?)\s*\]\]/g, (_, p) => {
      images.push(p);
      return '';
    })
    .replace(/\[\[FILE:\s*([^\]]+?)\s*\]\]/g, (_, p) => {
      files.push(p);
      return '';
    })
    .trim();
  const chunks = [];
  for (let rest = text; rest.length; ) {
    let cut = rest.length <= maxChunk ? rest.length : rest.lastIndexOf('\n', maxChunk);
    if (cut <= 0) cut = maxChunk;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return { chunks: chunks.filter(Boolean), images, files };
}

/**
 * A path the agent asked to send, if it sits in an allowed folder with an
 * allowed extension. Anything else (a planted path, a key file, a `..` escape)
 * is refused. Resolving first is what defeats `reports/../../.env.pdf`.
 */
export function safeOutputPath(p, ext, sendable) {
  const full = path.resolve(String(p ?? ''));
  const lower = full.toLowerCase();
  if (!lower.endsWith(ext) || !fs.existsSync(full)) return null;
  const ok = sendable.some(
    ({ dir, exts }) => exts.includes(ext) && lower.startsWith(dir.toLowerCase() + path.sep),
  );
  return ok ? full : null;
}
