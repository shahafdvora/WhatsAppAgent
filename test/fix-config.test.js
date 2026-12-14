import { test } from 'node:test';
import assert from 'node:assert/strict';

import { findBroken, healthyCommand, repair, safePath, serialize } from '../src/fix-config.js';

// The real file from 14/12/2026, reconstructed: some backslashes dropped,
// the ones that survived turned into escapes.
const broken = {
  mcpServers: {
    'shahaf-fit-agent': {
      command: 'node',
      args: ['C:/Users/shahaf dvora/Desktop/Shahaf/Agent/SecondCoach/src/index.js'],
      env: { FIT_AGENT_INBOX_DIR: './inbox' },
    },
    'mentally-coach': {
      command: 'C:Program Files\nodejs\node.exe',
      args: ['C:Usersshahaf dvoraDesktopShahafAgentMentally_Coachsrcindex.js'],
    },
  },
};

test('the broken fields are found, and only those', () => {
  const found = findBroken(broken);
  const names = [...new Set(found.map((f) => f.name))];
  assert.deepEqual(names, ['mentally-coach']);
  assert.ok(found.some((f) => f.field === 'command'));
});

test('a healthy file reports nothing', () => {
  assert.deepEqual(findBroken({ mcpServers: { a: { command: 'node', args: ['x/y.js'] } } }), []);
  assert.deepEqual(findBroken({}), []);
  assert.deepEqual(findBroken(null), []);
});

test('the repaired path has no backslashes left to mangle', () => {
  assert.equal(safePath('C:\\Users\\x\\src\\index.js'), 'C:/Users/x/src/index.js');
  assert.equal(safePath('  C:/a/b.js  '), 'C:/a/b.js');
});

test('a path that is itself broken is refused rather than written', () => {
  assert.throws(() => safePath('C:/a\nb.js'), /תווי בקרה/);
  assert.throws(() => safePath(''), /ריק/);
});

test('repairing one server leaves every other field alone', () => {
  const fixed = repair(broken, 'mentally-coach', 'C:/Users/shahaf dvora/Desktop/Shahaf/Agent/Mentally_Coach/src/index.js');

  // The other server, and its env, are untouched.
  assert.deepEqual(fixed.mcpServers['shahaf-fit-agent'], broken.mcpServers['shahaf-fit-agent']);
  assert.equal(fixed.mcpServers['shahaf-fit-agent'].env.FIT_AGENT_INBOX_DIR, './inbox');

  assert.deepEqual(fixed.mcpServers['mentally-coach'].args,
    ['C:/Users/shahaf dvora/Desktop/Shahaf/Agent/Mentally_Coach/src/index.js']);
  // A command broken the same way is no use repaired halfway.
  assert.equal(fixed.mcpServers['mentally-coach'].command, 'node');
  assert.deepEqual(findBroken(fixed), [], 'אחרי התיקון אין שדות שבורים');
});

test('the original object is not modified', () => {
  const before = JSON.stringify(broken);
  repair(broken, 'mentally-coach', 'C:/x/src/index.js');
  assert.equal(JSON.stringify(broken), before);
});

test('a healthy command is kept as it is', () => {
  const cfg = { mcpServers: { a: { command: 'C:/tools/node.exe', args: ['old.js'] } } };
  assert.equal(repair(cfg, 'a', 'new.js').mcpServers.a.command, 'C:/tools/node.exe');
});

test('flags before the entry file survive the replacement', () => {
  const cfg = { mcpServers: { a: { command: 'node', args: ['--enable-source-maps', 'old.js'] } } };
  assert.deepEqual(repair(cfg, 'a', 'new.js').mcpServers.a.args, ['--enable-source-maps', 'new.js']);
});

test('an unknown server name lists what is actually there', () => {
  assert.throws(() => repair(broken, 'typo', 'x.js'), (e) => {
    assert.match(e.message, /mentally-coach/);
    assert.match(e.message, /shahaf-fit-agent/);
    return true;
  });
});

test('what is written parses back, and carries no BOM', () => {
  const text = serialize(repair(broken, 'mentally-coach', 'C:/a/src/index.js'));
  assert.ok(!text.startsWith('\uFEFF'), 'BOM היה מפיל את JSON.parse של Node');
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(findBroken(JSON.parse(text)), []);
});

test('a broken command takes the value another server proved works', () => {
  // Bare "node" relies on PATH. The file already holds a full path that the
  // other server starts with every day — use that instead of hoping.
  const fixed = repair(broken, 'mentally-coach', 'C:/x/src/index.js');
  assert.equal(fixed.mcpServers['mentally-coach'].command, 'node',
    'כאן fit-agent משתמש ב-node, אז זה מה שנלקח');

  const withFullPath = {
    mcpServers: {
      a: { command: 'C:/Program Files/nodejs/node.exe', args: ['a.js'] },
      b: { command: 'C:Program Files\nodejs\node.exe', args: ['b.js'] },
    },
  };
  assert.equal(
    repair(withFullPath, 'b', 'c.js').mcpServers.b.command,
    'C:/Program Files/nodejs/node.exe'
  );
});

test('with nothing healthy to copy, it falls back to node', () => {
  const allBroken = { mcpServers: { b: { command: 'C:Program Files\nodejs', args: ['b.js'] } } };
  assert.equal(repair(allBroken, 'b', 'c.js').mcpServers.b.command, 'node');
});
