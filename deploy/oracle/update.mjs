// Sends the code on this PC to the Oracle server: npm run deploy
//
// Runs the tests, copies what git knows about (so never .env, auth, groups,
// state.json or keys) and lets apply-update.sh swap it in, check that the bot
// connects, and put the previous version back if it doesn't.
// Files deleted here stay on the server; nothing is ever deleted there.
//
// Server: --server 1.2.3.4, or ORACLE_SERVER, or ~/.oci/server-ip.txt.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WA = path.resolve(HERE, '..', '..');
const AGENT = path.dirname(WA);
const REPOS = ['WhatsAppAgent', 'SecondCoach', 'Mentally_Coach', 'Mentally_Coach/vendor/SecondCoach'];
const KEY = process.env.ORACLE_KEY || path.join(os.homedir(), '.ssh', 'oracle-agent.key');
// Already ignored by git; a second lock in case someone changes .gitignore.
const PRIVATE = /(^|\/)(\.env|auth[^/]*\/.*|groups\/.*|state\.json|proactive-memory\.md|google-token[^/]*\.json|google-agent-token[^/]*|drive-pending\.json.*|client_secret.*\.json|mcp\.json|node_modules\/.*|.*\.key|.*\.pem|.*adminsdk.*\.json)$/;

function fail(text) {
  console.error(`\n${text}`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) fail(`${cmd}: ${r.error.message}`);
  return r;
}

function serverAddress() {
  const i = process.argv.indexOf('--server');
  if (i > 0) return process.argv[i + 1];
  if (process.env.ORACLE_SERVER) return process.env.ORACLE_SERVER;
  const file = path.join(os.homedir(), '.oci', 'server-ip.txt');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null;
}

const server = serverAddress();
if (!server) fail('No server address. Add --server <IP>.');
if (!fs.existsSync(KEY)) fail(`SSH key not found: ${KEY}`);

console.log('== tests');
const tests = fs.readdirSync(path.join(WA, 'test')).filter((f) => f.endsWith('.test.js')).map((f) => `test/${f}`);
if (run(process.execPath, ['--test', '--test-reporter=dot', ...tests], { cwd: WA }).status !== 0) {
  fail('Tests failed. Nothing was sent.');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-update-'));
try {
  const stage = path.join(tmp, 'files');
  for (const repo of REPOS) {
    const dir = path.join(AGENT, repo);
    if (!fs.existsSync(dir)) fail(`Missing ${dir}`);
    const list = run('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
    if (list.status !== 0) fail(`git ls-files failed in ${repo}: ${list.stderr}`);
    for (const f of new Set(list.stdout.split('\0').filter(Boolean))) {
      const from = path.join(dir, f);
      if (PRIVATE.test(f) || !fs.existsSync(from) || !fs.statSync(from).isFile()) continue;
      const to = path.join(stage, repo, f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
  }
  const bundle = path.join(tmp, 'update.tgz');
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  if (run(tar, ['-czf', '../update.tgz', '.'], { cwd: stage }).status !== 0) fail('tar failed');

  console.log(`== sending to ${server}`);
  const ssh = ['-i', KEY, '-o', 'ConnectTimeout=20'];
  const target = `ubuntu@${server}`;
  const script = path.join(HERE, 'apply-update.sh');
  if (run('scp', ['-q', ...ssh, bundle, script, `${target}:/tmp/`]).status !== 0) fail('Could not copy to the server. Nothing changed.');
  const r = run('ssh', [...ssh, target, "sed -i 's/\\r$//' /tmp/apply-update.sh && bash /tmp/apply-update.sh /tmp/update.tgz"]);
  process.exitCode = r.status ?? 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
