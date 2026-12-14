// Downloads everything local transcription needs, into this repo's bin/.
//
//   npm run setup-voice
//
// About 1.5 GB, mostly the model. Safe to re-run: anything already there is
// left alone. Nothing is installed system-wide and nothing touches PATH.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  describeReleases, envLines, FFMPEG_REPO, MODEL_FILE, modelUrl,
  parseSums, pickFfmpeg, pickWhisper, WHISPER_REPO,
} from '../src/setup-voice.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin');

const say = (s) => console.log(s);

async function api(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'node', Accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`${url} -> ${res.status} ${res.statusText}`);
  return res.json();
}

async function download(url, dest) {
  if (fs.existsSync(dest)) {
    say(`  כבר קיים: ${path.basename(dest)}`);
    return dest;
  }
  say(`  מוריד ${path.basename(dest)} ...`);
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'node' } });
  if (!res.ok) throw new Error(`${url} -> ${res.status} ${res.statusText}`);
  // Through a temp name, so an interrupted download is never mistaken for a
  // finished one on the next run.
  const part = `${dest}.part`;
  fs.writeFileSync(part, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(part, dest);
  return dest;
}

function unzip(zip, into) {
  fs.mkdirSync(into, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync('powershell', ['-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${into}' -Force`], { stdio: 'inherit' });
  } else {
    execFileSync('unzip', ['-oq', zip, '-d', into], { stdio: 'inherit' });
  }
}

/** Finds a binary anywhere under a folder; the zips nest it differently. */
function find(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = find(full, name);
      if (hit) return hit;
    } else if (entry.name.toLowerCase() === name.toLowerCase()) {
      return full;
    }
  }
  return null;
}

const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);

async function main() {
  fs.mkdirSync(BIN, { recursive: true });

  say('\n=== whisper.cpp ===');
  // Binaries live on build tags (b5907), never on version tags (v1.9.6), and
  // releases/latest resolves to a version tag with no assets at all.
  const releases = await api(`https://api.github.com/repos/${WHISPER_REPO}/releases?per_page=30`);
  const whisperAsset = pickWhisper(releases);
  if (!whisperAsset) {
    say('לא נמצא בינארי x64 לוינדוס בשחרורים האחרונים. מה שיש:');
    say(describeReleases(releases));
    process.exit(1);
  }
  say(`  ${whisperAsset.tag} / ${whisperAsset.name}`);
  const whisperZip = await download(whisperAsset.url, path.join(BIN, whisperAsset.name));
  unzip(whisperZip, path.join(BIN, 'whisper'));
  const whisperBin = find(path.join(BIN, 'whisper'), exe('whisper-cli'));
  if (!whisperBin) throw new Error('whisper-cli לא נמצא בתוך הארכיון.');

  say('\n=== ffmpeg ===');
  const ffRelease = await api(`https://api.github.com/repos/${FFMPEG_REPO}/releases/latest`);
  const ffAsset = pickFfmpeg([ffRelease]);
  if (!ffAsset) {
    say('לא נמצאה גרסת win64 של ffmpeg. מה שיש:');
    say(describeReleases([ffRelease]));
    process.exit(1);
  }
  say(`  ${ffAsset.name}`);
  const ffZip = await download(ffAsset.url, path.join(BIN, ffAsset.name));
  unzip(ffZip, path.join(BIN, 'ffmpeg'));
  const ffBin = find(path.join(BIN, 'ffmpeg'), exe('ffmpeg'));
  if (!ffBin) throw new Error('ffmpeg לא נמצא בתוך הארכיון.');

  say('\n=== המודל העברי (ivrit.ai) ===');
  say('  כ-900MB. זה ייקח כמה דקות.');
  const model = await download(modelUrl(), path.join(BIN, MODEL_FILE));

  // The checksum is published next to the model; a half-downloaded 900MB file
  // otherwise fails later as an unreadable-model error that explains nothing.
  try {
    const sums = parseSums(await (await fetch(modelUrl('SHA256SUMS'))).text());
    const want = sums.get(MODEL_FILE);
    if (want) {
      const got = crypto.createHash('sha256').update(fs.readFileSync(model)).digest('hex');
      if (got !== want) {
        fs.unlinkSync(model);
        throw new Error('סכום הביקורת לא תואם. הקובץ נמחק — הרץ שוב.');
      }
      say('  סכום ביקורת תקין.');
    }
  } catch (e) {
    if (/לא תואם/.test(e.message)) throw e;
    say(`  לא הצלחתי לאמת סכום ביקורת (${e.message}). ממשיך.`);
  }

  say('\n=== הוסף את השורות האלה ל-.env ===\n');
  say(envLines({ ffmpeg: ffBin, whisper: whisperBin, model }));
  say('\nואז: npm start, ושלח הקלטה.');
}

main().catch((e) => {
  console.error(`\nנכשל: ${e.message}`);
  process.exit(1);
});
