// How long to wait before trying again.
//
// The reconnect was a flat 3 seconds, forever. A fault that lasts — no
// network, WhatsApp refusing the device — turned into a steady knock on their
// servers at twenty tries a minute, which is how a device gets blocked.
//
// Doubling with a cap backs off from that, and a little randomness keeps a
// restart loop from landing on the same rhythm every time.

export const FIRST_MS = 3000;
export const MAX_MS = 60_000;

/** Delay for attempt n (1-based), doubling to the cap, ±20%. */
export function delayFor(attempt, { first = FIRST_MS, max = MAX_MS, jitter = Math.random } = {}) {
  // Math.max(1, NaN) is NaN, not 1 — so NaN has to be ruled out on its own, or
  // a bad counter turns every wait into NaN and setTimeout fires immediately.
  const n = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const base = Math.min(first * 2 ** (n - 1), max);
  const spread = base * 0.2;
  return Math.round(base - spread + jitter() * spread * 2);
}

/** Counts attempts, and forgets them once something works. */
export function makeBackoff(options = {}) {
  let attempt = 0;
  return {
    next() {
      attempt += 1;
      return delayFor(attempt, options);
    },
    reset() {
      attempt = 0;
    },
    get attempt() {
      return attempt;
    },
  };
}
