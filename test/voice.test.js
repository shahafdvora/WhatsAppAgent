// The conversion is tested against real ffmpeg on a real Opus file, because a
// wrong sample rate is exactly the kind of error whisper.cpp reports badly.
// whisper-cli itself is stubbed: its output format is what matters here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseTranscript,
  transcribe,
  voiceConfig,
  voiceStatus,
  wavArgs,
  whisperArgs,
} from '../src/voice.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('transcription is off unless all three paths are set', () => {
  assert.equal(voiceConfig({}), null);
  assert.equal(voiceConfig({ VOICE_FFMPEG: 'a', VOICE_WHISPER: 'b' }), null);

  const config = voiceConfig({ VOICE_FFMPEG: 'a', VOICE_WHISPER: 'b', VOICE_MODEL: 'c' });
  assert.equal(config.language, 'he', 'עברית היא ברירת המחדל');
});

test('the status names what is missing, not just that it is off', () => {
  const status = voiceStatus({ VOICE_FFMPEG: 'a' });
  assert.match(status, /VOICE_WHISPER/);
  assert.match(status, /VOICE_MODEL/);
  assert.ok(!status.includes('VOICE_FFMPEG'), 'מה שמוגדר לא אמור להופיע כחסר');
});

test('whisper is told the language explicitly', () => {
  // The Hebrew fine-tune has degraded language detection, so leaving it to
  // auto-detect produces confident nonsense in another language.
  const args = whisperArgs({ model: 'm.bin', language: 'he' }, 'a.wav');
  assert.deepEqual(args.slice(args.indexOf('-l'), args.indexOf('-l') + 2), ['-l', 'he']);
  assert.ok(args.includes('-nt'), 'בלי חותמות זמן');
});

test('non-speech markers are dropped, speech is kept', () => {
  assert.equal(parseTranscript('\n [MUSIC] \nשלח לי את גרף המשקל\n(רעש)\n'), 'שלח לי את גרף המשקל');
  assert.equal(parseTranscript(''), '');
  assert.equal(parseTranscript(null), '');
});

test('transcription off returns nothing rather than throwing', async () => {
  assert.equal(await transcribe(Buffer.from('x'), { config: null }), '');
});

test('a recording past the limit is refused by length, not by waiting', async () => {
  await assert.rejects(
    () => transcribe(Buffer.from('x'), { config: { ffmpeg: 'f', whisper: 'w', model: 'm' }, seconds: 999 }),
    /ארוכה מדי/
  );
});

test('ffmpeg really produces 16 kHz mono PCM from Opus', { skip: !hasFfmpeg }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-test-'));
  try {
    const ogg = path.join(dir, 'tone.ogg');
    const wav = path.join(dir, 'tone.wav');
    // A real Opus file, as WhatsApp sends: 48 kHz stereo source.
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-ac', '2', '-ar', '48000', '-c:a', 'libopus', ogg]);

    execFileSync('ffmpeg', wavArgs(ogg, wav));

    const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=sample_rate,channels,codec_name',
      '-of', 'csv=p=0', wav]).toString().trim();
    assert.equal(probe, 'pcm_s16le,16000,1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('end to end with a stubbed whisper, and the audio is deleted after', { skip: !hasFfmpeg || process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-stub-'));
  try {
    const stub = path.join(dir, 'whisper-stub.sh');
    const seen = path.join(dir, 'seen.txt');
    fs.writeFileSync(stub, `#!/bin/sh\necho "$@" > ${seen}\necho "[MUSIC]"\necho "מה הנפח של החזה השבוע"\n`);
    fs.chmodSync(stub, 0o755);

    const ogg = path.join(dir, 'in.ogg');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', ogg]);

    const text = await transcribe(fs.readFileSync(ogg), {
      config: { ffmpeg: 'ffmpeg', whisper: stub, model: 'model.bin', language: 'he' },
    });

    assert.equal(text, 'מה הנפח של החזה השבוע');
    const args = fs.readFileSync(seen, 'utf8');
    assert.match(args, /-l he/);
    assert.match(args, /\.wav/);

    // The temp dir the audio passed through is gone.
    const wavPath = args.match(/(\S+\.wav)/)[1];
    assert.ok(!fs.existsSync(wavPath), 'קובץ האודיו נמחק אחרי התמלול');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a voice note is marked as a transcript, not passed off as typed text', async () => {
  const { voicePrompt, audioOf } = await import('../src/voice.js');
  const prompt = voicePrompt('תשלח לי את גרף המשקל של שניר הרוש');

  assert.match(prompt, /הודעה קולית/);
  assert.match(prompt, /עלול להכיל שגיאות/);
  // The words themselves must survive intact, or the agent answers the warning.
  assert.ok(prompt.includes('תשלח לי את גרף המשקל של שניר הרוש'));

  assert.ok(audioOf({ audioMessage: { seconds: 3 } }));
  assert.ok(audioOf({ ephemeralMessage: { message: { audioMessage: { seconds: 3 } } } }));
  assert.equal(audioOf({ imageMessage: {} }), null);
});
