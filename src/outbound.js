// What the bot may send back: the agent's text split into WhatsApp-sized
// chunks, and the image/file paths it asked for — but only files the agents
// produced. Kept out of index.js so it can be tested without a WhatsApp socket.

import fs from 'node:fs';
import path from 'node:path';

export const MAX_CHUNK = 3500;

// Each agent writes its output under its own project root: the fit-agent's
// charts in charts/, Mentally_Coach's reports in output/reports/.
const OUTPUTS = [
  { sub: ['charts'], exts: ['.png'] },
  { sub: ['output', 'reports'], exts: ['.png', '.pdf'] },
];

/**
 * Where each MCP server actually lives, read from mcp.json.
 *
 * The folders used to be guessed as siblings of this repo. That guess was
 * wrong: שחף has two checkouts of SecondCoach, and mcp.json points at the one
 * that is NOT the sibling — so every chart the agent produced was refused as
 * "outside the allowed folders", silently. Reading the same file the CLI reads
 * means the two can no longer disagree.
 */
export function serverRoots(root, { readFile = fs.readFileSync } = {}) {
  let config;
  try {
    config = JSON.parse(readFile(path.join(root, 'mcp.json'), 'utf8'));
  } catch {
    return [];
  }
  const roots = [];
  for (const spec of Object.values(config.mcpServers ?? {})) {
    const entry = (spec.args ?? []).find((a) => typeof a === 'string' && !a.startsWith('-'));
    if (!entry) continue;
    // "<project>/src/index.js" -> "<project>". Two levels up from the entry
    // file, which is how every server here is laid out.
    roots.push(path.resolve(path.dirname(path.dirname(path.resolve(root, entry)))));
  }
  return roots;
}

/**
 * Only files the agents produce may be sent: fit-agent charts (PNG) and
 * Mentally_Coach diagnosis reports (PNG and PDF).
 *
 * Falls back to the sibling layout when there is no mcp.json, so a fresh
 * checkout still behaves, and keeps it alongside what mcp.json says: a path
 * listed twice costs nothing, a path missing costs a chart.
 */
export function defaultSendable(root, opts) {
  const roots = [
    ...serverRoots(root, opts),
    path.resolve(root, '..', 'SecondCoach'),
    path.resolve(root, '..', 'Mentally_Coach'),
  ];
  const seen = new Set();
  const out = [];
  for (const base of roots) {
    for (const { sub, exts } of OUTPUTS) {
      const dir = path.join(base, ...sub);
      const key = `${dir.toLowerCase()}|${exts.join()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ dir, exts });
    }
  }
  return out;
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
