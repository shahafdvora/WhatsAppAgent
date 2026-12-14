import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultSendable, safeOutputPath, serverRoots, splitReply } from '../src/outbound.js';

// A fake Agent folder: WhatsAppAgent next to SecondCoach/charts and Mentally_Coach/output/reports.
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'));
const root = path.join(base, 'WhatsAppAgent');
const charts = path.join(base, 'SecondCoach', 'charts');
const reports = path.join(base, 'Mentally_Coach', 'output', 'reports');
for (const d of [root, charts, reports]) fs.mkdirSync(d, { recursive: true });
const touch = (p) => (fs.writeFileSync(p, 'x'), p);
const reportPng = touch(path.join(reports, 'report-1.png'));
const reportPdf = touch(path.join(reports, 'report-1.pdf'));
const chartPng = touch(path.join(charts, 'weight.png'));
const chartPdf = touch(path.join(charts, 'weight.pdf'));
const envFile = touch(path.join(base, 'Mentally_Coach', '.env.pdf'));
const sendable = defaultSendable(root);

test('report: one text line, then the image and the PDF', () => {
  const r = splitReply(`הדוח של דנה מצורף.\n[[IMAGE: ${reportPng}]]\n[[FILE: ${reportPdf}]]`);
  assert.deepEqual(r.chunks, ['הדוח של דנה מצורף.']);
  assert.deepEqual(r.images, [reportPng]);
  assert.deepEqual(r.files, [reportPdf]);
});

test('markers alone leave no empty text message', () => {
  assert.deepEqual(splitReply(`[[FILE: ${reportPdf}]]`).chunks, []);
});

test('long text splits on line breaks under the limit', () => {
  const line = 'שורה עם טקסט עברי באורך בינוני';
  const r = splitReply(Array.from({ length: 300 }, () => line).join('\n'), 1000);
  assert.ok(r.chunks.length > 1);
  assert.ok(r.chunks.every((c) => c.length <= 1000));
  assert.equal(r.chunks.join('\n').split('\n').length, 300, 'no line lost or cut');
});

test('reports folder: PNG and PDF are sendable', () => {
  assert.equal(safeOutputPath(reportPng, '.png', sendable), reportPng);
  assert.equal(safeOutputPath(reportPdf, '.pdf', sendable), reportPdf);
});

test('charts folder: PNG only', () => {
  assert.equal(safeOutputPath(chartPng, '.png', sendable), chartPng);
  assert.equal(safeOutputPath(chartPdf, '.pdf', sendable), null);
});

test('refuses anything outside the two folders', () => {
  assert.equal(safeOutputPath(envFile, '.pdf', sendable), null, 'file next to the reports folder');
  assert.equal(safeOutputPath(path.join(reports, '..', '..', '.env.pdf'), '.pdf', sendable), null, '.. escape');
  assert.equal(safeOutputPath(path.join(reports, 'missing.pdf'), '.pdf', sendable), null, 'missing file');
  assert.equal(safeOutputPath(reportPdf, '.png', sendable), null, 'wrong extension');
  assert.equal(safeOutputPath(undefined, '.pdf', sendable), null);
});

test('a folder that only starts with the same name is not the folder', () => {
  const twin = path.join(base, 'Mentally_Coach', 'output', 'reports-evil');
  fs.mkdirSync(twin, { recursive: true });
  assert.equal(safeOutputPath(touch(path.join(twin, 'x.pdf')), '.pdf', sendable), null);
});

// ---- Where output files are allowed to come from ----

test('the folders follow mcp.json, not a guess about siblings', () => {
  // The exact shape of שחף's machine on 14/12/2026: the bot lives in one
  // tree, and mcp.json points at a SecondCoach in a completely different one.
  const root = '/home/u/second-brain/agents/WhatsAppAgent';
  const readFile = () => JSON.stringify({
    mcpServers: {
      'shahaf-fit-agent': { command: 'node', args: ['/home/u/Desktop/Shahaf/Agent/SecondCoach/src/index.js'] },
      'mentally-coach': { command: 'node', args: ['../Mentally_Coach/src/index.js'] },
    },
  });

  const dirs = serverRoots(root, { readFile });
  assert.ok(dirs.includes(path.resolve('/home/u/Desktop/Shahaf/Agent/SecondCoach')), 'נתיב מוחלט');
  assert.ok(dirs.includes(path.resolve('/home/u/second-brain/agents/Mentally_Coach')), 'נתיב יחסי מול ROOT');

  const sendable = defaultSendable(root, { readFile });
  const charts = sendable.map((s) => s.dir);
  assert.ok(
    charts.includes(path.resolve('/home/u/Desktop/Shahaf/Agent/SecondCoach/charts')),
    'הגרפים של ה-SecondCoach שבאמת רץ חייבים להיות מותרים'
  );
});

test('a chart from the running SecondCoach is accepted; one from nowhere is not', () => {
  const root = path.join(os.tmpdir(), `bridge-${Date.now()}`);
  const other = path.join(os.tmpdir(), `coach-${Date.now()}`);
  const chartDir = path.join(other, 'charts');
  fs.mkdirSync(chartDir, { recursive: true });
  const chart = path.join(chartDir, 'weight.png');
  fs.writeFileSync(chart, 'x');
  try {
    const readFile = () => JSON.stringify({
      mcpServers: { 'shahaf-fit-agent': { command: 'node', args: [path.join(other, 'src', 'index.js')] } },
    });
    const sendable = defaultSendable(root, { readFile });
    assert.equal(safeOutputPath(chart, '.png', sendable), path.resolve(chart));

    // Still refuses anything outside, however it is spelled.
    assert.equal(safeOutputPath(path.join(other, 'secret.png'), '.png', sendable), null);
    assert.equal(safeOutputPath(`${chartDir}/../../../etc/passwd.png`, '.png', sendable), null);
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('without mcp.json the sibling layout still works', () => {
  const root = '/home/u/agents/WhatsAppAgent';
  const readFile = () => { throw new Error('no file'); };
  const dirs = defaultSendable(root, { readFile }).map((s) => s.dir);
  assert.ok(dirs.includes(path.resolve('/home/u/agents/SecondCoach/charts')));
  assert.ok(dirs.includes(path.resolve('/home/u/agents/Mentally_Coach/output/reports')));
});

test('a broken path in mcp.json does not drop the other server', () => {
  // The real mcp.json had Mentally_Coach's path written with single
  // backslashes, which JSON turns into control characters.
  const root = '/home/u/agents/WhatsAppAgent';
  const readFile = () => JSON.stringify({
    mcpServers: {
      'shahaf-fit-agent': { command: 'node', args: ['/real/SecondCoach/src/index.js'] },
      'mentally-coach': { command: 'node', args: ['Usersshahafdvora\nodejs'] },
    },
  });
  const dirs = defaultSendable(root, { readFile }).map((s) => s.dir);
  assert.ok(dirs.includes(path.resolve('/real/SecondCoach/charts')), 'השרת התקין עדיין מותר');
});

test('a PDF is allowed only from the reports folder, never from charts', () => {
  const root = '/home/u/agents/WhatsAppAgent';
  const readFile = () => { throw new Error('none'); };
  const sendable = defaultSendable(root, { readFile });
  const chartsEntry = sendable.find((s) => s.dir.endsWith(path.join('SecondCoach', 'charts')));
  assert.deepEqual(chartsEntry.exts, ['.png'], 'אסור לשלוח PDF מתיקיית הגרפים');
});
