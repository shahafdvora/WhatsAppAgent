// Gmail and Drive through Google's own MCP servers, instead of src/google-mcp.js.
//
// Since November 2026 Google runs MCP servers for Workspace, and from
// 1 February 2027 it asks AI agents to reach Workspace data through them
// rather than through the REST APIs. This file builds the --mcp-config for the
// separate Google call (claude.js: googleArgs) when GOOGLE_MCP_MODE=official.
// With the variable unset or "local", nothing here is used and the bot works
// exactly as before, which is the whole rollback.
//
// What stays the same in official mode:
//   - mail and files are read only in the separate Google call, never in the
//     session with the trainee tools;
//   - only read tools are allowed (READ_TOOLS); every write tool the servers
//     offer is also listed in --disallowedTools, a second lock;
//   - a Drive edit is still only proposed (src/google-mcp.js, propose-only)
//     and runs after שחף's "כן ע<n>", as before.
//
// Why /mcp/v1self and not /mcp/v1: v1 asks the user questions through forms
// (MCP elicitation), and claude -p cancels those because nobody is there.
// v1self is Google's endpoint for hosts without forms, and it does not offer
// send_message, reply, forward or share_file at all.
//
// Sign-in: claude -p cannot run an OAuth flow, so each server gets a
// headersHelper (tool/google-mcp-headers.mjs) that turns the saved refresh
// token into a Bearer header on every connect.
//
// The token files come from a NEW OAuth client marked "Use this client for an
// AI-powered agent" (Google refuses MCP calls from other clients):
//   npm run google-auth -- --agent-client <client_secret_….json>
// They are google-agent-token.json and google-agent-token-<address>.json, next
// to the bot, and like google-token.json they never go to git or the deploy.

import fs from 'node:fs';
import path from 'node:path';

import { DRIVE_SCOPE, GMAIL_SCOPE } from './google.js';

export const AGENT_TOKEN_FILE = 'google-agent-token.json';
const EXTRA_AGENT_TOKEN = /^google-agent-token-[^/\\]+\.json$/;

/** The endpoints, one per service. */
export const SERVICES = {
  gmail: { url: 'https://gmailmcp.googleapis.com/mcp/v1self', scope: GMAIL_SCOPE },
  drive: { url: 'https://drivemcp.googleapis.com/mcp/v1self', scope: DRIVE_SCOPE },
};

// Checked against the servers' own tools/list on 19/12/2026: these are the
// tools marked readOnlyHint, the only ones the Google call may run.
export const READ_TOOLS = {
  gmail: ['search_threads', 'get_thread', 'get_message', 'list_labels'],
  drive: ['search_files', 'list_recent_files', 'read_file_content', 'get_file_metadata'],
};

// Every tool on those endpoints that changes something (same check). Listed
// so that a write tool is refused by name, even if an allow rule ever grows.
export const WRITE_TOOLS = {
  gmail: [
    'create_draft', 'update_draft', 'label_thread', 'unlabel_thread', 'trash_thread', 'untrash_thread',
    'mark_thread_spam', 'unmark_thread_spam', 'label_message', 'update_message_labels', 'unlabel_message',
    'trash_message', 'untrash_message', 'mark_message_spam', 'unmark_message_spam', 'create_label',
    'create_filter', 'update_label',
    // Only on /mcp/v1 today; listed in case Google adds them to v1self.
    'send_message', 'reply', 'forward', 'apply_sensitive_message_label', 'apply_sensitive_thread_label',
  ],
  drive: [
    'copy_file', 'create_file', 'trash_file', 'update_file',
    'share_file', 'upload_file_revision', 'add_comment_reply', 'resolve_comment_thread', 'request_access',
  ],
};

/** "official" or "local" (the default, and anything that is not "official"). */
export function googleMode(env = process.env) {
  return String(env.GOOGLE_MCP_MODE || '').trim().toLowerCase() === 'official' ? 'official' : 'local';
}

/** Every saved agent token file, the first account first. */
export function agentTokenPaths(root) {
  let extra = [];
  try {
    extra = fs.readdirSync(root).filter((f) => EXTRA_AGENT_TOKEN.test(f)).sort().map((f) => path.join(root, f));
  } catch {
    // no folder, no accounts
  }
  return [path.join(root, AGENT_TOKEN_FILE), ...extra];
}

function readAgentToken(file) {
  try {
    const t = JSON.parse(fs.readFileSync(file, 'utf8'));
    return t.client_id && t.client_secret && t.refresh_token ? t : null;
  } catch {
    return null;
  }
}

/** Linked agent accounts: [{ email, file, scopes }], the first account first. */
export function agentAccounts(root) {
  return agentTokenPaths(root)
    .map((file) => ({ file, creds: readAgentToken(file) }))
    .filter((a) => a.creds)
    .map(({ file, creds }) => ({
      email: String(creds.email || '').toLowerCase(),
      file,
      scopes: String(creds.scope || '').split(/\s+/).filter(Boolean),
    }));
}

/** Whether any agent account was granted this scope. */
export const agentHasScope = (root, scope) => agentAccounts(root).some((a) => a.scopes.includes(scope));

/**
 * The account a server name stands for. The first account's servers are
 * "gmail" and "drive"; the second's "gmail2" and "drive2", and so on. MCP
 * names allow only letters, digits, - and _, so an address cannot be one.
 */
export const serverName = (service, index) => (index === 0 ? service : `${service}${index + 1}`);

/** A value quoted for the shell Claude Code runs headersHelper in (sh, or cmd on Windows). */
export function shellQuote(value) {
  const s = String(value);
  if (/["\r\n]/.test(s)) throw new Error(`cannot quote a path with a quote or a line break: ${s}`);
  return `"${s}"`;
}

/**
 * The official servers for the linked accounts.
 * Returns { mcpServers, allowed, disallowed, accounts: [{ server, service, email, file }] }.
 */
export function officialServers(root, { node = process.execPath, helper } = {}) {
  const helperPath = helper || path.join(root, 'tool', 'google-mcp-headers.mjs');
  const mcpServers = {};
  const allowed = [];
  const disallowed = [];
  const accounts = [];
  agentAccounts(root).forEach((acct, i) => {
    for (const [service, { url, scope }] of Object.entries(SERVICES)) {
      if (!acct.scopes.includes(scope)) continue;
      const name = serverName(service, i);
      mcpServers[name] = {
        type: 'http',
        url,
        headersHelper: `${shellQuote(node)} ${shellQuote(helperPath)} ${shellQuote(acct.file)}`,
      };
      allowed.push(...READ_TOOLS[service].map((t) => `mcp__${name}__${t}`));
      disallowed.push(...WRITE_TOOLS[service].map((t) => `mcp__${name}__${t}`));
      accounts.push({ server: name, service, email: acct.email, file: acct.file });
    }
  });
  return { mcpServers, allowed, disallowed, accounts };
}

/** One line per server, so the model knows which account each one reads. */
export function describeAccounts(accounts, defaultEmail = '') {
  if (!accounts.length) return '';
  const def = String(defaultEmail || '').toLowerCase();
  const lines = accounts.map((a) => `• ${a.server}: ${a.email || 'חשבון ללא כתובת'}${a.email && a.email === def ? ' (ברירת המחדל)' : ''}`);
  const emails = [...new Set(accounts.map((a) => a.email))];
  const rule = emails.length > 1
    ? 'השתמש רק בשרתים של חשבון ברירת המחדל (או של החשבון הראשון אם אין ברירת מחדל), אלא אם שחף ביקש בשאלה הזו חשבון אחר בשמו או "כל החשבונות". בכל תוצאה ציין מאיזה חשבון היא.'
    : '';
  return ['החשבונות שמחוברים, לפי שם השרת:', ...lines, rule].filter(Boolean).join('\n');
}
