import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installCrashHandlers, logPath, makeLog, rotateIfBig } from '../src/logging.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'log-'));

test('a line reaches both the screen and the file', () => {
  const root = tmp();
  try {
    const seen = [];
    makeLog(root, { console: { log: (l) => seen.push(l) } })('שלום', 'עולם');
    assert.equal(seen.length, 1);
    assert.match(fs.readFileSync(logPath(root), 'utf8'), /שלום עולם/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('non-string arguments do not break the line', () => {
  const root = tmp();
  try {
    const seen = [];
    makeLog(root, { console: { log: (l) => seen.push(l) } })('קוד', 408, undefined, null);
    assert.match(seen[0], /408/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a log that cannot be written never takes the bot down', () => {
  const seen = [];
  // A path that cannot exist as a directory: appending must fail, quietly.
  const log = makeLog(path.join(os.tmpdir(), 'no-such-dir-' + Date.now()), {
    console: { log: (l) => seen.push(l) },
  });
  assert.doesNotThrow(() => log('still logged to screen'));
  assert.equal(seen.length, 1);
});

test('the file rotates instead of growing without end', () => {
  const root = tmp();
  try {
    fs.writeFileSync(logPath(root), 'x'.repeat(100));
    assert.equal(rotateIfBig(root, 1000), false, 'מתחת לתקרה — לא מסובב');
    assert.equal(rotateIfBig(root, 50), true);
    assert.ok(fs.existsSync(`${logPath(root)}.1`));
    assert.ok(!fs.existsSync(logPath(root)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rotating when there is no log yet is not an error', () => {
  const root = tmp();
  try {
    assert.equal(rotateIfBig(root, 1), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an uncaught throw is logged, reported and exits', () => {
  const lines = [];
  const reported = [];
  const exits = [];
  const fatal = installCrashHandlers({
    log: (l) => lines.push(l),
    onFatal: (i) => reported.push(i),
    exit: (c) => exits.push(c),
  });
  // Call the handler directly: actually throwing would end the test run.
  fatal('uncaughtException')(new Error('הכל התפוצץ'));

  assert.match(lines[0], /uncaughtException/);
  assert.match(lines[0], /הכל התפוצץ/);
  assert.equal(reported[0].kind, 'uncaughtException');
  assert.deepEqual(exits, [1]);
  process.removeAllListeners('uncaughtException');
  process.removeAllListeners('unhandledRejection');
});

test('a rejection with a non-Error value is still handled', () => {
  const lines = [];
  const exits = [];
  const fatal = installCrashHandlers({ log: (l) => lines.push(l), exit: (c) => exits.push(c) });
  fatal('unhandledRejection')('just a string');
  assert.match(lines[0], /just a string/);
  assert.deepEqual(exits, [1]);
  process.removeAllListeners('uncaughtException');
  process.removeAllListeners('unhandledRejection');
});

test('a reporter that throws does not stop the exit', () => {
  const exits = [];
  const fatal = installCrashHandlers({
    log: () => {},
    onFatal: () => { throw new Error('גם הדיווח נשבר'); },
    exit: (c) => exits.push(c),
  });
  assert.doesNotThrow(() => fatal('uncaughtException')(new Error('x')));
  assert.deepEqual(exits, [1]);
  process.removeAllListeners('uncaughtException');
  process.removeAllListeners('unhandledRejection');
});
