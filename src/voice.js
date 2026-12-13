// Voice messages: hands the audio to src/transcribe.py, which runs on this
// machine. Nothing is sent to a transcription service.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VOICE_DIR = process.env.VOICE_DIR || path.resolve(ROOT, '..', 'voice');
const PYTHON = path.join(VOICE_DIR, 'venv', 'bin', 'python');
const MODEL = path.join(VOICE_DIR, 'model');

export const MAX_VOICE_SECONDS = 3 * 60;
// About 35s per 30s of speech on the server, plus loading the model.
const TIMEOUT_MS = 8 * 60 * 1000;

export const voiceInstalled = () => fs.existsSync(PYTHON) && fs.existsSync(path.join(MODEL, 'model.bin'));

/** The message's voice note or audio file, or null. */
export function audioOf(message) {
  const m = message?.ephemeralMessage?.message || message;
  return m?.audioMessage || null;
}

/**
 * Runs one worker and matches its answers to requests. A worker that dies
 * fails what it was doing and is started again on the next request.
 */
export function createTranscriber(start, timeoutMs = TIMEOUT_MS) {
  let child = null;
  let nextId = 1;
  const waiting = new Map();

  function worker() {
    if (child) return child;
    const c = start();
    child = c;
    let lastError = '';
    c.stderr.on('data', (d) => (lastError = String(d).trim().slice(-300)));
    c.stdin.on('error', () => {}); // reported by 'close'
    readline.createInterface({ input: c.stdout }).on('line', (line) => {
      let res;
      try {
        res = JSON.parse(line);
      } catch {
        return;
      }
      const w = waiting.get(res.id);
      if (!w) return;
      if (res.error) w.reject(new Error(res.error));
      else w.resolve(res.text || '');
    });
    const gone = (why) => {
      if (child !== c) return;
      child = null;
      for (const w of [...waiting.values()]) w.reject(new Error(`transcriber stopped: ${why}`));
    };
    c.on('error', (e) => gone(e.message));
    c.on('close', (code) => gone(`code ${code} ${lastError}`));
    return c;
  }

  function transcribe(buffer) {
    const c = worker();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.kill(); // stuck: start clean next time
        waiting.get(id)?.reject(new Error('transcription timed out'));
      }, timeoutMs);
      const settle = (fn) => (v) => {
        clearTimeout(timer);
        waiting.delete(id);
        fn(v);
      };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      c.stdin.write(JSON.stringify({ id, audio: buffer.toString('base64') }) + '\n');
    });
  }

  return { transcribe, warmUp: worker };
}

const transcriber = createTranscriber(() => spawn(PYTHON, [path.join(ROOT, 'src', 'transcribe.py'), MODEL]));
export const transcribe = transcriber.transcribe;
/** Loads the model ahead of the first voice message. */
export const warmUpVoice = transcriber.warmUp;
