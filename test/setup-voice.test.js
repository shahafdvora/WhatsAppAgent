import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  describeReleases,
  envLines,
  modelUrl,
  parseSums,
  pickFfmpeg,
  pickWhisper,
} from '../src/setup-voice.js';

// The real asset list, read off the API on 14/12/2026.
const b5907 = {
  tag_name: 'b5907',
  assets: [
    'whisper-b5907-xcframework.zip', 'whisper-bin-ubuntu-arm64.tar.gz',
    'whisper-bin-ubuntu-x64.tar.gz', 'whisper-bin-win-cpu-arm64.zip',
    'whisper-bin-win-cuda-11.8.0-x64.zip', 'whisper-bin-win-cuda-12.4.0-x64.zip',
    'whisper-bin-win-cuda-13.5-arm64.zip', 'whisper-bin-win-opencl-adreno-arm64.zip',
    'whisper-bin-Win32.zip', 'whisper-bin-x64.zip',
    'whisper-blas-bin-Win32.zip', 'whisper-blas-bin-x64.zip',
  ].map((name) => ({ name, browser_download_url: `https://example/${name}` })),
};
// Version tags carry no assets at all — the reason "releases/latest" fails.
const v196 = { tag_name: 'v1.9.6', assets: [] };

test('the build tag is used, not the empty version tag', () => {
  const pick = pickWhisper([v196, b5907]);
  assert.equal(pick.tag, 'b5907');
});

test('BLAS x64 wins, and no arm64 or 32-bit build can be chosen', () => {
  const pick = pickWhisper([b5907]);
  assert.equal(pick.name, 'whisper-blas-bin-x64.zip');
  assert.ok(!/arm64|Win32/i.test(pick.name));
});

test('without the BLAS build, plain x64 is taken — still not an arm one', () => {
  const noBlas = { ...b5907, assets: b5907.assets.filter((a) => !/blas/i.test(a.name)) };
  assert.equal(pickWhisper([noBlas]).name, 'whisper-bin-x64.zip');
});

test('"win" in the name is not what identifies the x64 build', () => {
  // whisper-bin-x64.zip has no "win"; whisper-bin-win-cpu-arm64.zip has one.
  // Matching on "win" would hand a 64-bit Intel machine an ARM binary.
  const armOnly = { tag_name: 'b1', assets: [{ name: 'whisper-bin-win-cpu-arm64.zip', browser_download_url: 'u' }] };
  assert.equal(pickWhisper([armOnly]), null);
});

test('nothing suitable returns null rather than a wrong guess', () => {
  assert.equal(pickWhisper([v196]), null);
  assert.equal(pickWhisper([]), null);
  assert.equal(pickWhisper(undefined), null);
});

test('the failure can be acted on: every tag and file is listed', () => {
  const text = describeReleases([v196, b5907]);
  assert.match(text, /v1\.9\.6: \(אין קבצים\)/);
  assert.match(text, /whisper-blas-bin-x64\.zip/);
});

test('ffmpeg prefers the full gpl build over a shared one', () => {
  const rel = {
    tag_name: 'latest',
    assets: ['ffmpeg-master-latest-win64-gpl-shared.zip', 'ffmpeg-master-latest-win64-gpl.zip']
      .map((name) => ({ name, browser_download_url: `https://example/${name}` })),
  };
  assert.equal(pickFfmpeg([rel]).name, 'ffmpeg-master-latest-win64-gpl.zip');
});

test('the model url points at the file the repository actually holds', () => {
  assert.equal(
    modelUrl(),
    'https://huggingface.co/shayptl/ivrit-whisper-large-v3-turbo-ggml-q8/resolve/main/ggml-ivrit-turbo-q8_0.bin'
  );
});

test('checksums are read in both plain and binary forms', () => {
  const sums = parseSums(
    `${'a'.repeat(64)}  ggml-ivrit-turbo-q8_0.bin\n${'b'.repeat(64)} *other.bin\nnonsense\n`
  );
  assert.equal(sums.get('ggml-ivrit-turbo-q8_0.bin'), 'a'.repeat(64));
  assert.equal(sums.get('other.bin'), 'b'.repeat(64));
  assert.equal(sums.size, 2);
});

test('the env block names all three paths plus the language', () => {
  const text = envLines({ ffmpeg: 'C:\\a\\ffmpeg.exe', whisper: 'C:\\b\\whisper-cli.exe', model: 'C:\\c\\m.bin' });
  for (const key of ['VOICE_FFMPEG', 'VOICE_WHISPER', 'VOICE_MODEL', 'VOICE_LANGUAGE=he']) {
    assert.match(text, new RegExp(key));
  }
});
