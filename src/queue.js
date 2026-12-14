// One Claude turn at a time, in arrival order — but visible, and bounded.
//
// A turn can take up to six minutes. Five messages in a row meant the last one
// waited half an hour with nothing said, and the chain could grow without
// limit. Now the caller can tell שחף how many are ahead of his message, and a
// queue past the cap is refused instead of silently swallowing the message.

export const MAX_WAITING = 10;

export function makeQueue({ max = MAX_WAITING } = {}) {
  let chain = Promise.resolve();
  let waiting = 0;

  return {
    /** Messages queued but not yet started — what to tell שחף he is behind. */
    get waiting() {
      return waiting;
    },
    get full() {
      return waiting >= max;
    },
    /** Runs fn after everything queued before it. Rejects immediately when full. */
    add(fn) {
      if (waiting >= max) return { queued: false, ahead: waiting };
      const ahead = waiting;
      waiting += 1;
      chain = chain
        .then(() => fn())
        .catch(() => {})
        .finally(() => {
          waiting -= 1;
        });
      return { queued: true, ahead };
    },
  };
}

/**
 * What to say when a message lands behind others, or nothing when it is next.
 * Silence for the common case matters: a note on every single message would
 * be noise, and שחף would stop reading it.
 */
export function waitNotice(ahead) {
  if (ahead <= 0) return null;
  if (ahead === 1) return 'יש הודעה אחת לפניך, אני עונה עליה קודם.';
  return `יש ${ahead} הודעות לפניך, אני עונה עליהן לפי הסדר.`;
}

export const fullNotice = (max = MAX_WAITING) =>
  `יש כבר ${max} הודעות בתור ולא הוספתי את זו. חכה שאסיים ושלח שוב.`;
