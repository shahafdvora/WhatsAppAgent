// Incoming photos. The file name is the whole contract with the fit-agent:
// it refuses any name carrying a separator, so what is generated here must
// never contain one, on Windows or anywhere else.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  imageOf,
  imagePrompt,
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
