// Picking the right download, and saying why when there isn't one.
//
// Two traps live here, both found by looking rather than assuming:
//
// 1. whisper.cpp publishes binaries under BUILD tags (b5907), not under the
//    version tags (v1.9.6). "releases/latest" resolves to a version tag and
//    carries NO assets at all, so the obvious call returns nothing.
// 2. The Windows x64 asset is `whisper-bin-x64.zip` — no "win" in the name —
//    while the arm64 one IS `whisper-bin-win-cpu-arm64.zip`. Matching on
//    "win" silently picks the wrong architecture.

export const WHISPER_REPO = 'ggml-org/whisper.cpp';
export const FFMPEG_REPO = 'BtbN/FFmpeg-Builds';
export const MODEL_REPO = 'shayptl/ivrit-whisper-large-v3-turbo-ggml-q8';
export const MODEL_FILE = 'ggml-ivrit-turbo-q8_0.bin';

export const modelUrl = (file = MODEL_FILE) =>
  `https://huggingface.co/${MODEL_REPO}/resolve/main/${file}`;

// BLAS first: same weights, faster on a CPU. Plain x64 is the fallback.
const WHISPER_WANTED = [/^whisper-blas-bin-x64\.zip$/i, /^whisper-bin-x64\.zip$/i];
// gpl = the full build (it has the codecs); "shared" needs loose DLLs beside it.
const FFMPEG_WANTED = [/^ffmpeg-master-latest-win64-gpl\.zip$/i, /win64-gpl\.zip$/i];

/**
 * The first release that actually carries one of the wanted assets.
 * `releases` comes from the API in newest-first order.
 */
export function pickAsset(releases, wanted = WHISPER_WANTED) {
  for (const pattern of wanted) {
    for (const release of releases ?? []) {
      const asset = (release.assets ?? []).find((a) => pattern.test(a.name));
      if (asset) return { tag: release.tag_name, name: asset.name, url: asset.browser_download_url };
    }
  }
  return null;
}

export const pickWhisper = (releases) => pickAsset(releases, WHISPER_WANTED);
export const pickFfmpeg = (releases) => pickAsset(releases, FFMPEG_WANTED);

/** Everything a release carries, for an error that can be acted on. */
export function describeReleases(releases) {
  return (releases ?? [])
    .map((r) => `  ${r.tag_name}: ${(r.assets ?? []).map((a) => a.name).join(', ') || '(אין קבצים)'}`)
    .join('\n');
}

/** Parses a SHA256SUMS file into {filename: hash}. */
export function parseSums(text) {
  const out = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m) out.set(m[2].trim(), m[1].toLowerCase());
  }
  return out;
}

/** The three lines to paste into .env, in the order the bridge reads them. */
export function envLines({ ffmpeg, whisper, model }) {
  return [
    `VOICE_FFMPEG=${ffmpeg}`,
    `VOICE_WHISPER=${whisper}`,
    `VOICE_MODEL=${model}`,
    'VOICE_LANGUAGE=he',
  ].join('\n');
}
