// Incoming photos. The file name is the whole contract with the fit-agent:
// it refuses any name carrying a separator, so what is generated here must
// never contain one, on Windows or anywhere else.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeMessage,
  imageOf,
  imagePrompt,
  inboxDir,
  inboxFilename,
  prune,
  saveIncomingImage,
  MAX_AGE_MS,
} from '../src/inbox.js';

test('a generated name carries no path structure', () => {
  const name = inboxFilename('image/jpeg', new Date('2026-12-14T09:12:33.456Z'));
  assert.match(name, /^2026-12-14T09-12-33-456-[a-z0-9]{4}\.jpg$/);
  for (const bad of ['/', '\\', ':', '..']) {
    assert.ok(!name.includes(bad), `name must not contain ${bad}`);
  }
  assert.equal(path.basename(name), name);
});

test('the extension follows the mime type, and defaults to jpg', () => {
  assert.ok(inboxFilename('image/png').endsWith('.png'));
  assert.ok(inboxFilename('image/webp').endsWith('.webp'));
  assert.ok(inboxFilename('image/jpeg; codecs=x').endsWith('.jpg'));
  assert.ok(inboxFilename(undefined).endsWith('.jpg'));
});

test('an image is found inside an ephemeral or view-once wrapper', () => {
  const img = { mimetype: 'image/jpeg' };
  assert.equal(imageOf({ imageMessage: img }), img);
  assert.equal(imageOf({ ephemeralMessage: { message: { imageMessage: img } } }), img);
  assert.equal(imageOf({ viewOnceMessage: { message: { imageMessage: img } } }), img);
  assert.equal(imageOf({ conversation: 'שלום' }), null);
  assert.equal(imageOf(null), null);
});

test('the prompt names the file so the agent never has to invent it', () => {
  const p = imagePrompt('a.jpg', 'תוסיף למאגר');
  assert.ok(p.includes('a.jpg'));
  assert.ok(p.includes('read_incoming_image'));
  assert.ok(p.includes('תוסיף למאגר'));
  assert.ok(imagePrompt('a.jpg', null).includes('a.jpg'));
});

test('saving writes the bytes and returns a bare name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  try {
    const name = saveIncomingImage(root, Buffer.from('bytes'), 'image/png');
    assert.equal(path.basename(name), name);
    const full = path.join(root, 'inbox', name);
    assert.equal(fs.readFileSync(full, 'utf8'), 'bytes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruning removes photos past the age limit and keeps the recent ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-'));
  try {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'old.jpg'), 'x');
    fs.utimesSync(path.join(dir, 'old.jpg'), new Date(now - MAX_AGE_MS - 1000), new Date(now - MAX_AGE_MS - 1000));
    fs.writeFileSync(path.join(dir, 'new.jpg'), 'x');

    assert.equal(prune(dir, now), 1);
    assert.deepEqual(fs.readdirSync(dir), ['new.jpg']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the example config points the MCP server at the folder the bridge writes', () => {
  // Two processes have to agree on one folder: the bridge saves the photo, and
  // the fit-agent MCP server reads it back. The server resolves
  // FIT_AGENT_INBOX_DIR against ITS OWN cwd, and the CLI is spawned with
  // cwd: ROOT (src/claude.js), which the server inherits — the same assumption
  // the relative "../SecondCoach/src/index.js" in this config already makes.
  // If either side moves, the agent reports a photo that is not there.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const config = JSON.parse(fs.readFileSync(path.join(root, 'mcp.example.json'), 'utf8'));
  const configured = config.mcpServers['shahaf-fit-agent'].env.FIT_AGENT_INBOX_DIR;

  assert.ok(configured, 'FIT_AGENT_INBOX_DIR חסר מקובץ הדוגמה');
  // Resolved from ROOT, the way the server will resolve it.
  assert.equal(path.resolve(root, configured), inboxDir(root));
});

test('the message shape names fields and never the words themselves', () => {
  const spoken = 'תשלח לי את גרף המשקל של שניר הרוש';
  const line = describeMessage({
    audioMessage: { seconds: 6, ptt: true },
    conversation: spoken,
  });

  assert.match(line, /audioMessage/);
  assert.match(line, /6s/);
  assert.match(line, /תמלול/);
  assert.match(line, new RegExp(String(spoken.length)));
  // A transcript is what someone said out loud. It is reported by length, and
  // never written to the log.
  assert.ok(!line.includes(spoken));
  assert.ok(!line.includes('שניר'));
});

test('audio with no text at all is reported as such', () => {
  const line = describeMessage({ audioMessage: { seconds: 3, ptt: true } });
  assert.match(line, /בלי טקסט כלל/);
});

test('a view-once wrapper does not hide what arrived', () => {
  const line = describeMessage({ viewOnceMessage: { message: { imageMessage: {} } } });
  assert.match(line, /viewOnce\.imageMessage/);
});
