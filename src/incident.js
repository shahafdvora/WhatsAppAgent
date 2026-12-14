// How שחף finds out that the bot fell over.
//
// The bot cannot tell him itself while it is down, and the supervisor has no
// WhatsApp connection of its own. So the supervisor writes what happened, and
// the next bot to connect delivers it and clears it. The message arrives on
// his phone a few seconds after the bot is back, instead of being discovered
// hours later.

import fs from 'node:fs';
import path from 'node:path';

export const incidentPath = (root) => path.join(root, 'incident.json');
const MAX_KEPT = 10;

export function recordIncident(root, entry) {
  const file = incidentPath(root);
  let kept = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) kept = parsed;
  } catch {
    /* none yet, or unreadable: start fresh rather than lose the new one */
  }
  kept.push({ at: Date.now(), ...entry });
  try {
    fs.writeFileSync(file, JSON.stringify(kept.slice(-MAX_KEPT)));
  } catch {
    /* a report that cannot be written is not worth a crash */
  }
}

export function readIncidents(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(incidentPath(root), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function clearIncidents(root) {
  try {
    fs.unlinkSync(incidentPath(root));
  } catch {
    /* already gone */
  }
}

const when = (ts) =>
  new Date(ts).toLocaleString('he-IL', {
    timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  });

/**
 * One short WhatsApp message, or null when there is nothing to report.
 *
 * Deliberately short: it arrives unprompted on a phone, and its job is to say
 * that something happened and roughly what — not to paste a stack trace.
 */
export function incidentMessage(incidents) {
  if (!incidents?.length) return null;
  const last = incidents[incidents.length - 1];
  const head = incidents.length === 1
    ? `*נפלתי וחזרתי.*`
    : `*נפלתי וחזרתי (${incidents.length} פעמים).*`;
  const reason = String(last.reason || 'לא ידוע').split('\n')[0].slice(0, 160);
  return [
    head,
    `${when(last.at)} — ${reason}`,
    incidents.length > 2 ? 'זה חוזר. שווה להסתכל ב-bot.log.' : '',
  ].filter(Boolean).join('\n');
}
