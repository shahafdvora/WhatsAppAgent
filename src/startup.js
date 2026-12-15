// Two things that went wrong on 14/12/2026, and must not go wrong silently
// again:
//
// 1. A second copy of the bot was started while one was already running.
//    WhatsApp allows one connection per linked device, so it logged BOTH out
//    and the bot was dead until someone noticed.
// 2. `npm start` was run in the SecondCoach folder by mistake. That starts the
//    MCP server, which prints "ready" and sits there looking healthy — while
//    no bot is running at all and every message goes unanswered.
//
// Neither announced itself. Both do now.

import fs from 'node:fs';
import path from 'node:path';

/**
 * Exit code meaning: this will not work on a retry — a person has to act.
 * The supervisor never restarts on it, so the reason stays on screen instead
 * of scrolling away under a restart loop. 78 is the conventional EX_CONFIG.
 */
export const EXIT_NO_RESTART = 78;

export const lockPath = (root) => path.join(root, 'bot.lock');

/** True when a process with this pid is alive. Signal 0 only tests. */
export function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to another user — still running.
    return e.code === 'EPERM';
  }
}

export function readLock(root) {
  try {
    const pid = Number(fs.readFileSync(lockPath(root), 'utf8').trim());
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Refuses to start when another bot already holds the lock. A lock left behind
 * by a crash is taken over, because a stale file must never be the reason the
 * bot will not start.
 */
export function claimLock(root, pid = process.pid) {
  const held = readLock(root);
  if (held !== null && held !== pid && isRunning(held)) {
    return { ok: false, pid: held };
  }
  fs.writeFileSync(lockPath(root), String(pid));
  return { ok: held === null || held === pid ? true : 'stale', pid };
}

export function releaseLock(root, pid = process.pid) {
  if (readLock(root) === pid) {
    try {
      fs.unlinkSync(lockPath(root));
    } catch {
      /* already gone */
    }
  }
}

export function alreadyRunningMessage(pid) {
  return [
    '',
    `עוצר: בוט אחר כבר רץ (תהליך ${pid}).`,
    '',
    'שני בוטים על אותו מכשיר מקושר גורמים ל-WhatsApp לנתק את שניהם.',
    'זה מה שקרה ב-14/12/2026 ב-13:38.',
    '',
    'סגור את החלון השני, או עצור אותו:',
    `  Stop-Process -Id ${pid}`,
    '',
  ].join('\n');
}

/**
 * What is running, and against which SecondCoach. The second line is the one
 * that matters: two checkouts of SecondCoach existed, and the bot loaded the
 * one that was never updated.
 */
export function banner(root, { name = 'shahaf-whatsapp-agent' } = {}) {
  const lines = [`${name} — ${root}`];
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'mcp.json'), 'utf8'));
    for (const [server, spec] of Object.entries(config.mcpServers ?? {})) {
      const arg = (spec.args ?? []).find((a) => !a.startsWith('-'));
      if (!arg) continue;
      const full = path.resolve(root, arg);
      lines.push(`  ${server}: ${full}${fs.existsSync(full) ? '' : '   <<< לא קיים'}`);
    }
  } catch {
    lines.push('  (אין mcp.json — העתק את mcp.example.json)');
  }
  return lines.join('\n');
}
