// Voice notes -> text, entirely on this machine.
//
// WhatsApp sends a voice note as OGG/Opus; whisper.cpp reads 16 kHz mono
// 16-bit WAV and nothing else, so ffmpeg converts in between. Both binaries
// and the model are pointed at by .env, because where they live is a property
// of the machine, not of the code.
//
//   VOICE_FFMPEG   path to ffmpeg
//   VOICE_WHISPER  path to whisper-cli
//   VOICE_MODEL    path to the ggml model file
//
// With any of them unset, transcription is simply off and a voice note gets
// the same honest answer as before. It is never a crash.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_SECONDS = 300;
const TIMEOUT_MS = 3 * 60 * 1000;

export function voiceConfig(env = process.env) {
  const ffmpeg = env.VOICE_FFMPEG?.trim();
  const whisper = env.VOICE_WHISPER?.trim();
  const model = env.VOICE_MODEL?.trim();
  if (!ffmpeg || !whisper || !model) return null;
  return { ffmpeg, whisper, model, language: env.VOICE_LANGUAGE?.trim() || 'he' };
}

/** Why transcription is off, in words a person can act on. */
export function voiceStatus(env = process.env) {
  const missing = ['VOICE_FFMPEG', 'VOICE_WHISPER', 'VOICE_MODEL'].filter((k) => !env[k]?.trim());
  if (!missing.length) return 'תמלול הודעות קוליות פעיל.';
  return `תמלול כבוי. חסר ב-.env: ${missing.join(', ')}.`;
}

/**
 * 16 kHz mono 16-bit PCM. whisper.cpp refuses anything else, and the error it
 * gives for a wrong sample rate does not say so.
 */
export function wavArgs(input, output) {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', input,
    '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', output];
}

export function whisperArgs({ model, language }, wav) {
  // -nt drops timestamps: the agent wants the sentence, not a subtitle file.
  return ['-m', model, '-f', wav, '-l', language, '-nt', '-np'];
}

/**
 * whisper.cpp prints the text to stdout, sometimes with leading blank lines
 * and bracketed non-speech markers such as [MUSIC] or (רעש). Those are not
 * words anyone said, and passing them on invites the agent to answer them.
 */
export function parseTranscript(stdout) {
  return String(stdout ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/^[[(][^\])]*[\])]$/u, ''))
    .filter(Boolean)
    .join(' ')
    .trim();
}

function run(cmd, args, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${path.basename(cmd)} לא הסתיים בזמן`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`${path.basename(cmd)}: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${path.basename(cmd)} נכשל (${code}): ${err.slice(0, 300)}`));
      else resolve(out);
    });
  });
}

/** Returns the transcript, or '' when transcription is off or heard nothing. */
export async function transcribe(buffer, { config = voiceConfig(), seconds = 0 } = {}) {
  if (!config) return '';
  if (seconds > MAX_SECONDS) throw new Error(`ההקלטה ארוכה מדי (${seconds}s).`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-'));
  const ogg = path.join(dir, 'in.ogg');
  const wav = path.join(dir, 'out.wav');
  try {
    fs.writeFileSync(ogg, buffer);
    await run(config.ffmpeg, wavArgs(ogg, wav));
    return parseTranscript(await run(config.whisper, whisperArgs(config, wav)));
  } finally {
    // Audio of a trainee's session has no reason to outlive the turn.
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function audioOf(message) {
  const m = message?.ephemeralMessage?.message || message;
  return m?.audioMessage || m?.viewOnceMessage?.message?.audioMessage || null;
}

/**
 * What the agent is told about a voice note.
 *
 * It is marked as a transcript rather than passed off as typed text: a
 * transcript can be wrong, and the agent should be able to say "did you mean"
 * instead of acting confidently on a misheard trainee name.
 */
export function voicePrompt(text) {
  return `[שחף שלח הודעה קולית. זה התמלול, והוא עלול להכיל שגיאות — אם שם של מתאמן נשמע לא סביר, שאל לפני שאתה פועל.]\n${text}`;
}
