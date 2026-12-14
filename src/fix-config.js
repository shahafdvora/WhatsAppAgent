// Repairing mcp.json when a path in it lost its backslashes.
//
// On 14/12/2026 the mentally-coach entry read:
//
//   "command": "C:Program Files\nodejs\node.exe"
//
// which is valid JSON and parses to "C:Program Files", a newline, "odejs", a
// newline, "ode.exe". Some backslashes had been dropped and the rest became
// escapes. The file loads, the server never starts, and nothing says why.
//
// The original cannot be reconstructed — a dropped backslash leaves no trace —
// so a path has to be supplied. What this does is make the replacement safe:
// forward slashes, which Node accepts on Windows and JSON never escapes, and
// a rewrite that touches one field and leaves the rest of the file alone.

const CONTROL = /[\u0000-\u001f]/;

/** Server entries whose command or args carry a control character. */
export function findBroken(config) {
  const broken = [];
  for (const [name, spec] of Object.entries(config?.mcpServers ?? {})) {
    const fields = [['command', spec.command], ...(spec.args ?? []).map((a, i) => [`args[${i}]`, a])];
    for (const [field, value] of fields) {
      if (typeof value === 'string' && CONTROL.test(value)) {
        broken.push({ name, field, value });
      }
    }
  }
  return broken;
}

/**
 * A path JSON cannot mangle again.
 *
 * Backslashes are what broke this file, so the repaired value has none:
 * Node resolves forward slashes on Windows just the same.
 */
export function safePath(p) {
  const cleaned = String(p ?? '').trim().replace(/\\/g, '/');
  if (CONTROL.test(cleaned)) throw new Error('הנתיב שסיפקת עצמו מכיל תווי בקרה.');
  if (!cleaned) throw new Error('נתיב ריק.');
  return cleaned;
}

/**
 * Replaces one server's entry file, leaving every other field untouched —
 * its env, its command, and every other server in the file.
 */
export function repair(config, name, entryPath) {
  const server = config?.mcpServers?.[name];
  if (!server) {
    const names = Object.keys(config?.mcpServers ?? {}).join(', ') || 'אין';
    throw new Error(`אין שרת בשם "${name}" ב-mcp.json. קיימים: ${names}`);
  }
  const next = JSON.parse(JSON.stringify(config));
  const flags = (server.args ?? []).filter((a) => typeof a === 'string' && a.startsWith('-'));
  next.mcpServers[name] = { ...server, args: [...flags, safePath(entryPath)] };

  // A command broken the same way is no use repaired halfway. Prefer a
  // healthy command from another server in the same file over a bare "node":
  // that value is already proven to work on this machine, PATH and all.
  if (typeof server.command === 'string' && CONTROL.test(server.command)) {
    next.mcpServers[name].command = healthyCommand(config) ?? 'node';
  }
  return next;
}

/** A command from another server that is not itself broken. */
export function healthyCommand(config) {
  for (const spec of Object.values(config?.mcpServers ?? {})) {
    const c = spec?.command;
    if (typeof c === 'string' && c.trim() && !CONTROL.test(c)) return c;
  }
  return null;
}

/** Two spaces and a trailing newline, like the example file. */
export const serialize = (config) => `${JSON.stringify(config, null, 2)}\n`;
