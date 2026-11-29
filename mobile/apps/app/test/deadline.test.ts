import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCustomDeadline, presetDeadline } from '../src/core/deadline';

test('deadline presets are relative to now', () => {
  const now = 1_700_000_000_000;
  assert.equal(presetDeadline('none', now), undefined);
  assert.equal(presetDeadline('1h', now), now + 3_600_000);
  assert.equal(presetDeadline('24h', now), now + 86_400_000);
  assert.equal(presetDeadline('7d', now), now + 7 * 86_400_000);
});

test('custom deadline parses local time and rejects past or invalid dates', () => {
  const now = new Date(2026, 0, 1, 10, 0, 0, 0).getTime();
  const parsed = parseCustomDeadline('2026-01-02 11:30', now);
  assert.ok(parsed !== null);
  const date = new Date(parsed);
  assert.equal(date.getFullYear(), 2026);
  assert.equal(date.getMonth(), 0);
  assert.equal(date.getDate(), 2);
  assert.equal(date.getHours(), 11);
  assert.equal(date.getMinutes(), 30);
  assert.equal(parseCustomDeadline('2025-12-31 10:00', now), null);
  assert.equal(parseCustomDeadline('2026-02-31 10:00', now), null);
  assert.equal(parseCustomDeadline('tomorrow', now), null);
});
