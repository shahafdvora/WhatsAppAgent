import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultSendable, safeOutputPath, splitReply } from '../src/outbound.js';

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
