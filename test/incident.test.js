import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  clearIncidents, incidentMessage, incidentPath, readIncidents, recordIncident,
} from '../src/incident.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'incident-'));

test('nothing to report means no message at all', () => {
  assert.equal(incidentMessage([]), null);
  assert.equal(incidentMessage(undefined), null);
});

test('one fall is reported with its time and reason', () => {
  const text = incidentMessage([{ at: Date.parse('2026-12-14T16:09:00Z'), reason: 'וואטסאפ ניתק' }]);
  assert.match(text, /נפלתי וחזרתי/);
  assert.match(text, /וואטסאפ ניתק/);
  assert.ok(!text.includes('פעמים'));
});

test('repeated falls are counted and point at the log', () => {
  const many = Array.from({ length: 3 }, (_, i) => ({ at: Date.now(), reason: `נפילה ${i}` }));
  const text = incidentMessage(many);
  assert.match(text, /3 פעמים/);
  assert.match(text, /bot\.log/);
  // The newest reason is the one shown.
  assert.match(text, /נפילה 2/);
});

test('a stack trace is cut to its first line', () => {
  const text = incidentMessage([{ at: Date.now(), reason: 'Error: boom\n  at a()\n  at b()' }]);
  assert.match(text, /Error: boom/);
  assert.ok(!text.includes('at a()'), 'הודעה לטלפון היא לא stack trace');
});

test('a very long reason is trimmed', () => {
  const text = incidentMessage([{ at: Date.now(), reason: 'x'.repeat(500) }]);
  assert.ok(text.length < 300);
});

test('incidents survive a round trip and clear completely', () => {
  const root = tmp();
  try {
    recordIncident(root, { reason: 'ראשונה' });
    recordIncident(root, { reason: 'שנייה' });
    const all = readIncidents(root);
    assert.equal(all.length, 2);
    assert.equal(all[1].reason, 'שנייה');
    assert.ok(all[0].at > 0, 'לכל אחת יש זמן');

    clearIncidents(root);
    assert.deepEqual(readIncidents(root), []);
    assert.ok(!fs.existsSync(incidentPath(root)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('only the last ten are kept, so a crash loop cannot grow the file', () => {
  const root = tmp();
  try {
    for (let i = 0; i < 25; i += 1) recordIncident(root, { reason: `נפילה ${i}` });
    const all = readIncidents(root);
    assert.equal(all.length, 10);
    assert.equal(all[9].reason, 'נפילה 24');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a corrupt file does not lose the new report', () => {
  const root = tmp();
  try {
    fs.writeFileSync(incidentPath(root), '{ this is not json');
    recordIncident(root, { reason: 'אחרי קובץ פגום' });
    const all = readIncidents(root);
    assert.equal(all.length, 1);
    assert.equal(all[0].reason, 'אחרי קובץ פגום');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('clearing when there is nothing is not an error', () => {
  const root = tmp();
  try {
    assert.doesNotThrow(() => clearIncidents(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
