// Repairs a path in mcp.json.
//
//   npm run fix-config                                  -- what is broken
//   npm run fix-config -- mentally-coach "C:/path/src/index.js"
//
// Writes UTF-8 with no BOM, because Node's JSON.parse rejects a BOM — which
// is how PowerShell's Set-Content would have replaced one fault with another.
// Backs up to mcp.json.bak first.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findBroken, repair, serialize } from '../src/fix-config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, 'mcp.json');
const [name, entry] = process.argv.slice(2);

if (!fs.existsSync(FILE)) {
  console.error(`אין ${FILE}. העתק את mcp.example.json ל-mcp.json.`);
  process.exit(1);
}

let config;
try {
  config = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
} catch (e) {
  console.error(`mcp.json אינו JSON תקין: ${e.message}`);
  process.exit(1);
}

const broken = findBroken(config);

if (!name) {
  console.log(`\n=== שרתים ב-${FILE} ===\n`);
  for (const [server, spec] of Object.entries(config.mcpServers ?? {})) {
    const file = (spec.args ?? []).find((a) => !a.startsWith('-'));
    const full = file ? path.resolve(ROOT, file) : null;
    const state = !full ? 'אין נתיב' : fs.existsSync(full) ? 'קיים' : 'לא קיים';
    console.log(`${server}:`);
    console.log(`  command: ${JSON.stringify(spec.command)}`);
    console.log(`  entry:   ${JSON.stringify(file)}  [${state}]`);
  }
  if (broken.length) {
    console.log('\n⚠ שדות עם תווי בקרה (לוכסנים שנאכלו):');
    for (const b of broken) console.log(`  ${b.name} ${b.field}`);
    console.log('\nלתיקון:');
    console.log(`  npm run fix-config -- ${broken[0].name} "C:/נתיב/מלא/src/index.js"`);
  } else {
    console.log('\nאין שדות שבורים.');
  }
  process.exit(0);
}

if (!entry) {
  console.error('חסר נתיב. דוגמה:\n  npm run fix-config -- mentally-coach "C:/.../src/index.js"');
  process.exit(1);
}

let next;
try {
  next = repair(config, name, entry);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

fs.copyFileSync(FILE, `${FILE}.bak`);
// Explicit utf8 with no BOM, and the file re-read to prove it parses.
fs.writeFileSync(FILE, serialize(next), { encoding: 'utf8' });
JSON.parse(fs.readFileSync(FILE, 'utf8'));

const full = path.resolve(ROOT, entry.replace(/\\/g, '/'));
console.log(`\n✓ ${name} מצביע עכשיו על:`);
console.log(`  ${full}  [${fs.existsSync(full) ? 'קיים' : 'לא קיים — בדוק את הנתיב'}]`);
console.log(`\nגיבוי: ${FILE}.bak`);
console.log('עכשיו: npm run doctor, ואז הפעל מחדש את הבוט.');
