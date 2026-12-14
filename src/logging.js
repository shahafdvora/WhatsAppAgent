// Everything the bot says, to the screen and to a file.
//
// Until now the log lived only in the terminal window. Close it, or let the
// machine restart, and the one record of what happened was gone — which is
// why diagnosing 14/12/2026 needed a separate tool to read Claude's side of
// the conversation instead.
//
// The file is capped and rotated once, so a long-running bot cannot fill the
// disk: the write that would cross the cap moves bot.log to bot.log.1 first.

import fs from 'node:fs';
import path from 'node:path';

export const MAX_BYTES = 5 * 1024 * 1024;

export const logPath = (root) => path.join(root, 'bot.log');

export function rotateIfBig(root, max = MAX_BYTES) {
  const file = logPath(root);
  try {
    if (fs.statSync(file).size < max) return false;
  } catch {
    return false; // no file yet
  }
  try {
    fs.renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false;
  }
}

export function stamp(now = new Date()) {
  return now.toLocaleTimeString('he-IL');
}

/**
 * A log function that writes to the console and appends to the file.
 *
 * A failure to write must never take the bot down with it — a full disk or a
 * locked file is a reason to lose the log, not the service.
 */
export function makeLog(root, { console: out = console } = {}) {
  return (...parts) => {
    const line = [stamp(), ...parts.map((p) => (typeof p === 'string' ? p : String(p)))].join(' ');
    out.log(line);
    try {
      rotateIfBig(root);
      fs.appendFileSync(logPath(root), `${line}\n`);
    } catch {
      /* the log is not worth a crash */
    }
  };
}

/**
 * Catches what the code did not.
 *
 * Without this an unhandled throw anywhere — a Baileys event handler, a
 * promise nobody awaited — kills the process with a stack trace nobody is
 * watching for. The bot dies and the only symptom is that it stops answering.
 */
export function installCrashHandlers({ log, onFatal = () => {}, exit = (c) => process.exit(c) } = {}) {
  const fatal = (kind) => (err) => {
    const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    log(`!! ${kind}: ${message}`);
    try {
      onFatal({ kind, message });
    } catch {
      /* reporting must not block the exit */
    }
    exit(1);
  };
  process.on('uncaughtException', fatal('uncaughtException'));
  process.on('unhandledRejection', fatal('unhandledRejection'));
  return fatal;
}
