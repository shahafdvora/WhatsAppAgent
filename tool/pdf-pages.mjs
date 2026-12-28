// Renders the pages of one PDF to PNG files. Run by src/incoming.js in its own
// process: node tool/pdf-pages.mjs <pdf> <out dir> <name prefix> <max pages>
// Prints { pages, files } as JSON.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

const [pdf, dir, prefix, max] = process.argv.slice(2);
const home = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
// pdfjs wants a trailing "/", on Windows too.
const asset = (name) => `${path.join(home, name).replaceAll('\\', '/')}/`;
const LONG_SIDE = 1600;

const doc = await getDocument({
  data: new Uint8Array(fs.readFileSync(pdf)),
  standardFontDataUrl: asset('standard_fonts'),
  cMapUrl: asset('cmaps'),
  wasmUrl: asset('wasm'),
  verbosity: VerbosityLevel.ERRORS,
}).promise.catch((e) => {
  console.error(e.name === 'PasswordException' ? 'הקובץ מוגן בסיסמה' : `הקובץ לא נקרא: ${e.message}`);
  process.exit(1);
});

const files = [];
for (let n = 1; n <= Math.min(doc.numPages, Number(max)); n += 1) {
  const page = await doc.getPage(n);
  const size = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: LONG_SIDE / Math.max(size.width, size.height) });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport, background: '#ffffff' }).promise;
  const name = `${prefix}-p${String(n).padStart(2, '0')}.png`;
  fs.writeFileSync(path.join(dir, name), canvas.toBuffer('image/png'));
  files.push(name);
  page.cleanup();
}
process.stdout.write(JSON.stringify({ pages: doc.numPages, files }), () => process.exit(0));
