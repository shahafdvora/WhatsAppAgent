// Keeps a fault from looking like abuse to WhatsApp: when to stop for good,
// how long to wait between connection attempts, and how many messages may go out.

// Exit code for "a person has to look at this". systemd (RestartPreventExitStatus)
// and start-bot.cmd do not restart the bot after it.
export const STOP_EXIT_CODE = 78;

// Connecting again can't fix these, and repeated attempts may make a ban worse.
const STOP_REASONS = {
  401: 'WhatsApp unlinked this device. Delete the auth folder and run again to re-link.',
  402: 'WhatsApp temporarily banned the account. Open WhatsApp on the bot\'s phone and wait it out.',
  403: 'WhatsApp banned or blocked the account. Open WhatsApp on the bot\'s phone to request a review.',
  406: 'WhatsApp banned or blocked the account. Open WhatsApp on the bot\'s phone to request a review.',
  411: 'The account no longer accepts linked devices in this form.',
  440: 'Another copy of the bot connected with the same keys. Run only one.',
};

/** Why the bot must stop after this disconnect code, or null to reconnect. */
export function stopReason(code) {
  return STOP_REASONS[code] || null;
}

const RECONNECT_BASE_MS = 3000;
const RECONNECT_MAX_MS = 5 * 60 * 1000;

/** Wait before attempt n (from 0): 3s, 6s, 12s … up to 5 minutes. */
export function reconnectDelay(attempt) {
  return Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);
}

const HOUR = 60 * 60 * 1000;
export const SEND_LIMITS = [
  { max: 60, ms: HOUR },
  { max: 250, ms: 24 * HOUR },
];

/**
 * Counts what was sent, in a list the caller persists, so a crash and restart
 * doesn't reset the count.
 */
export function createSendLimiter({ times = [], limits = SEND_LIMITS, save = () => {}, now = Date.now } = {}) {
  const longest = Math.max(...limits.map((l) => l.ms));
  let sent = [...times];

  /** When sending is allowed again, or 0 if it is allowed now. */
  function blockedUntil() {
    const t = now();
    let until = 0;
    for (const { max, ms } of limits) {
      const inWindow = sent.filter((s) => s > t - ms);
      if (inWindow.length >= max) until = Math.max(until, inWindow[inWindow.length - max] + ms);
    }
    return until;
  }

  function record() {
    const t = now();
    sent = [...sent.filter((s) => s > t - longest), t];
    save(sent);
  }

  return { blockedUntil, record };
}
