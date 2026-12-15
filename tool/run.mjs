// Keeps the bot running.
//
//   npm start
//
// On 14/12/2026 the bot stopped and stayed stopped: messages sat unanswered
// for an hour and a half because nothing noticed. This restarts it, backs off
// when it keeps failing, and leaves a note the bot delivers to שחף on
// WhatsApp the moment it is back up.
//
// Two exits are deliberate and are NOT restarted: another bot already holds
// the lock, and a configuration the bot refuses to start with. Restarting
// either would loop forever and bury the message that explains why.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeBackoff } from '../src/backoff.js';
import { makeLog } from '../src/logging.js';
import { recordIncident } from '../src/incident.js';
import { EXIT_NO_RESTART } from '../src/startup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOT = path.join(ROOT, 'src', 'index.js');
const log = makeLog(ROOT);

// A run that lasted this long counts as healthy: the next failure starts the
// backoff from the beginning rather than from where the last crash left it.
const HEALTHY_MS = 2 * 60 * 1000;
const backoff = makeBackoff({ first: 2000, max: 60_000 });

let child = null;
let stopping = false;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    child?.kill(signal);
    process.exit(0);
  });
}

function run() {
  const startedAt = Date.now();
  child = spawn(process.execPath, ['--env-file-if-exists=.env', BOT], {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });

  child.on('exit', (code, signal) => {
    if (stopping) return;
    const lived = Date.now() - startedAt;

    // The bot refused to start and said why: another bot holds the lock, the
    // configuration is wrong, WhatsApp unlinked the device. None of those get
    // better by trying again, and a restart loop would scroll the reason away.
    if (code === EXIT_NO_RESTART) {
      log('הבוט ביקש לא להפעיל מחדש. הסיבה כתובה למעלה. המפקח יוצא.');
      process.exit(code);
    }

    if (lived > HEALTHY_MS) backoff.reset();
    const wait = backoff.next();
    const why = signal ? `signal ${signal}` : `קוד ${code}`;
    log(`הבוט יצא (${why}) אחרי ${Math.round(lived / 1000)}s. מפעיל מחדש בעוד ${Math.round(wait / 1000)}s.`);
    recordIncident(ROOT, { reason: `הבוט יצא (${why}) ועלה מחדש` });
    setTimeout(run, wait);
  });

  child.on('error', (e) => {
    log('לא הצלחתי להפעיל את הבוט:', e.message);
    if (!stopping) setTimeout(run, backoff.next());
  });
}

log(`מפקח: מפעיל את הבוט, ומחזיר אותו אם ייפול. Ctrl+C לעצירה מלאה.`);
run();
