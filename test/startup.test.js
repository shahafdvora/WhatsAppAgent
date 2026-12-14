// Guards for the two failures that took an afternoon on 14/12/2026: a second
// bot logging the first out of WhatsApp, and the MCP server being mistaken for
// the bot.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  alreadyRunningMessage, banner, claimLock, isRunning, lockPath, readLock, releaseLock,
} from '../src/startup.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));

test('a second bot is refused while the first is alive', () => {
  const root = tmp();
  try {
    assert.equal(claimLock(root, process.pid).ok, true);

    // Another process trying to start, with the real pid still running.
    const second = claimLock(root, process.pid + 1);
    assert.equal(second.ok, false);
    assert.equal(second.pid, process.pid);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a lock left by a crash is taken over, never a reason not to start', () => {
  const root = tmp();
  try {
    // A pid that cannot be running: beyond any pid_max.
    fs.writeFileSync(lockPath(root), '4294967200');
    const claim = claimLock(root, process.pid);
    assert.equal(claim.ok, 'stale');
    assert.equal(readLock(root), process.pid);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('garbage in the lock file does not block a start', () => {
  const root = tmp();
  try {
    fs.writeFileSync(lockPath(root), 'not a pid');
    assert.notEqual(claimLock(root, process.pid).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('only the holder releases the lock', () => {
  const root = tmp();
  try {
    claimLock(root, process.pid);
    releaseLock(root, process.pid + 1); // someone else: must not remove it
    assert.equal(readLock(root), process.pid);

    releaseLock(root, process.pid);
    assert.equal(readLock(root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('isRunning answers for this process and refuses nonsense', () => {
  assert.equal(isRunning(process.pid), true);
  for (const bad of [0, -1, NaN, null, 1.5]) assert.equal(isRunning(bad), false);
});

test('the refusal says why, and how to stop the other one', () => {
  const text = alreadyRunningMessage(1234);
  assert.match(text, /1234/);
  assert.match(text, /לנתק את שניהם/);
  assert.match(text, /Stop-Process -Id 1234/);
});

test('the banner names the app and flags a SecondCoach path that is not there', () => {
  const root = tmp();
  try {
    fs.writeFileSync(path.join(root, 'mcp.json'), JSON.stringify({
      mcpServers: {
        'shahaf-fit-agent': { command: 'node', args: ['../SecondCoach/src/index.js'] },
      },
    }));
    const text = banner(root);
    assert.match(text, /shahaf-whatsapp-agent/);
    assert.match(text, /shahaf-fit-agent/);
    // The exact trap of 14/12: the config pointed at a checkout that was never
    // updated. A missing path must be visible at a glance.
    assert.match(text, /<<< לא קיים/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an existing path is shown without the warning', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, 'here'));
    fs.writeFileSync(path.join(root, 'here', 'index.js'), '');
    fs.writeFileSync(path.join(root, 'mcp.json'), JSON.stringify({
      mcpServers: { 'shahaf-fit-agent': { command: 'node', args: ['here/index.js'] } },
    }));
    assert.ok(!banner(root).includes('לא קיים'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a missing mcp.json says so instead of throwing', () => {
  const root = tmp();
  try {
    assert.match(banner(root), /אין mcp\.json/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
