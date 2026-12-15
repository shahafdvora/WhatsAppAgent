import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENT_ARGS } from '../src/claude.js';
import { inboxDir } from '../src/inbox.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Reads back the tool names a flag carries. Both flags take ONE
// comma-separated value, but collect everything up to the next --flag anyway,
// so a value accidentally split back into several is still seen and checked.
function toolsAfter(flag) {
  const at = AGENT_ARGS.indexOf(flag);
  assert.notEqual(at, -1, `${flag} חסר מהארגומנטים`);
  const out = [];
  for (let i = at + 1; i < AGENT_ARGS.length; i += 1) {
    if (AGENT_ARGS[i].startsWith('--')) break;
    out.push(AGENT_ARGS[i]);
  }
  return out.join(',').split(',').map((t) => t.trim()).filter(Boolean);
}

const declared = toolsAfter('--tools');
const allowed = toolsAfter('--allowedTools');

test('no tool can touch the disk or the shell', () => {
  // The agent runs on שחף's own machine against his trainees' data. Anything
  // here that reads, writes or executes would run unattended, with no human to
  // approve it. Adding one of these is never a routine change.
  for (const banned of ['Bash', 'Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep']) {
    assert.ok(!declared.includes(banned), `${banned} אסור ברשימת הכלים`);
    assert.ok(!allowed.includes(banned), `${banned} אסור ברשימת המאושרים`);
  }
});

test('every declared built-in is also pre-approved', () => {
  // --tools says which built-ins exist; --allowedTools says which run without a
  // human approving. Headless `-p` has nobody to ask, so a tool named in the
  // first list and missing from the second is silently denied at run time —
  // the failure mode this test exists to catch.
  for (const tool of declared) {
    assert.ok(allowed.includes(tool), `${tool} מוצהר אך לא מאושר — ייחסם בהרצה`);
  }
});

test('Skill is declared, or no skill can ever run', () => {
  // Verified 14/12/2026: with `--tools ''` the agent reports no Skill tool and
  // no skills at all, which makes .claude/skills dead weight.
  assert.ok(declared.includes('Skill'));
});

test('both MCP servers stay pre-approved', () => {
  assert.ok(allowed.includes('mcp__shahaf-fit-agent'));
  assert.ok(allowed.includes('mcp__mentally-coach'));
});

test('MCP config is strict, so only the two servers above load', () => {
  assert.ok(AGENT_ARGS.includes('--strict-mcp-config'));
});

test('each tool flag carries exactly one comma-separated value', () => {
  // Verified 14/12/2026: the CLI refuses a multi-value list — "for a tool list,
  // use one value, such as --allowedTools \"Read,Grep\"" — and stops before
  // granting any tool, so every tool would be silently denied at run time.
  for (const flag of ['--tools', '--allowedTools']) {
    const at = AGENT_ARGS.indexOf(flag);
    const next = AGENT_ARGS[at + 2];
    assert.ok(
      next === undefined || next.startsWith('--'),
      `${flag} מקבל יותר מערך אחד — ה-CLI ידחה את זה`
    );
  }
});

test('the bridge hands the agent an absolute inbox path', () => {
  // The photo only reaches the agent if both sides resolve to one folder. The
  // bridge sets this itself so that nothing depends on a relative path kept in
  // mcp.json by hand — the failure mode is a file name the agent is given and
  // a file it cannot find.
  const source = readFileSync(new URL('../src/claude.js', import.meta.url), 'utf8');
  assert.match(source, /FIT_AGENT_INBOX_DIR: inboxDir\(ROOT\)/);
  assert.ok(path.isAbsolute(inboxDir(ROOT)), 'נתיב הנכנסות חייב להיות מוחלט');
});

test('a voice turn gets the same rules, and nothing that writes', async () => {
  const { READ_ONLY_AGENT_ARGS: args } = await import('../src/claude.js');
  const after = (flag) => args[args.indexOf(flag) + 1].split(',');
  assert.deepEqual(after('--tools'), declared);
  const ok = after('--allowedTools');
  assert.ok(!ok.includes('mcp__shahaf-fit-agent'), 'the whole server would include the tools that write');
  for (const t of ok.filter((t) => t.startsWith('mcp__'))) {
    assert.doesNotMatch(t, /__(add|remove|set|save|create|update|delete|duplicate|rename|activate|renew|apply|undo|send|log|catalog_add|repair|clean|sync|attach|replace|backup)/, t);
  }
});

test('web text never enters the session that holds trainee data', () => {
  // web.js runs each search in a separate call that has no other tool.
  assert.ok(!declared.includes('WebSearch') && !allowed.includes('WebSearch'));
});
