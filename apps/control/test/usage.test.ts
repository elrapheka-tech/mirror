// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { UsageStore, utcDay, utcMonth } from '../src/usage.ts';

const dirs: string[] = [];

async function freshUsage(): Promise<{ usage: UsageStore; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mirror-usage-'));
  dirs.push(dir);
  const file = path.join(dir, 'usage.json');
  const usage = new UsageStore(file);
  await usage.load();
  return { usage, file };
}

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const ORG = 'org-1';
const JAN = Date.UTC(2026, 0, 15, 12, 0, 0);
const NO_LIMITS = { participantMinutes: 0, storageGb: 0 };

test('a day is the UTC date, whatever the local zone', () => {
  assert.equal(utcDay(Date.UTC(2026, 0, 15, 23, 59, 0)), '2026-01-15');
  assert.equal(utcMonth(Date.UTC(2026, 0, 15, 23, 59, 0)), '2026-01');
});

// ---------- counting ----------

test('ten people for a minute is ten participant minutes', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 10, rooms: 1, recordingRooms: 0 }, 60, JAN);
  const month = usage.month(ORG, '2026-01');
  assert.equal(month.participantMinutes, 10);
  assert.equal(month.roomMinutes, 1);
  assert.equal(month.recordingMinutes, 0);
});

test('samples add up across a month, and peak is a high-water mark', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 4, rooms: 1, recordingRooms: 1 }, 60, JAN);
  usage.record(ORG, { participants: 9, rooms: 2, recordingRooms: 0 }, 60, JAN);
  usage.record(ORG, { participants: 2, rooms: 1, recordingRooms: 0 }, 60, JAN + 86_400_000);
  const month = usage.month(ORG, '2026-01');
  assert.equal(month.participantMinutes, 15);
  assert.equal(month.peakParticipants, 9);
  assert.equal(month.recordingMinutes, 1);
  assert.equal(month.days, 2);
});

test('a tick that ran late counts the time it actually covered', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 2, rooms: 1, recordingRooms: 0 }, 180, JAN);
  assert.equal(usage.month(ORG, '2026-01').participantMinutes, 6);
});

test('an empty instance adds nothing', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 0, rooms: 0, recordingRooms: 0 }, 60, JAN);
  const month = usage.month(ORG, '2026-01');
  assert.equal(month.participantMinutes, 0);
  // The sample still landed, so a gap in the record stays distinguishable from a quiet hour.
  assert.equal(usage.days(ORG)[0]?.samples, 1);
});

test('one month does not count another', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 5, rooms: 1, recordingRooms: 0 }, 60, Date.UTC(2026, 0, 31));
  usage.record(ORG, { participants: 7, rooms: 1, recordingRooms: 0 }, 60, Date.UTC(2026, 1, 1));
  assert.equal(usage.month(ORG, '2026-01').participantMinutes, 5);
  assert.equal(usage.month(ORG, '2026-02').participantMinutes, 7);
});

test('orgs are counted apart', async () => {
  const { usage } = await freshUsage();
  usage.record('a', { participants: 3, rooms: 1, recordingRooms: 0 }, 60, JAN);
  usage.record('b', { participants: 8, rooms: 1, recordingRooms: 0 }, 60, JAN);
  assert.equal(usage.month('a', '2026-01').participantMinutes, 3);
  assert.equal(usage.month('b', '2026-01').participantMinutes, 8);
});

// ---------- storage ----------

test('storage is a level, not a sum', async () => {
  const { usage } = await freshUsage();
  usage.recordStorage(ORG, 5e9, JAN);
  usage.recordStorage(ORG, 7e9, JAN);
  assert.equal(usage.month(ORG, '2026-01').storageBytes, 7e9, 'the later measurement replaces it');
});

test('a new day starts from the level the last one ended at', async () => {
  const { usage } = await freshUsage();
  usage.recordStorage(ORG, 4e9, JAN);
  usage.record(ORG, { participants: 1, rooms: 1, recordingRooms: 0 }, 60, JAN + 86_400_000);
  assert.equal(usage.days(ORG).at(-1)?.storageBytes, 4e9);
});

test('deleting recordings brings the level back down', async () => {
  const { usage } = await freshUsage();
  usage.recordStorage(ORG, 12e9, JAN);
  assert.equal(usage.quotas(ORG, { participantMinutes: 0, storageGb: 10 }, '2026-01').over, true);
  usage.recordStorage(ORG, 3e9, JAN);
  assert.equal(usage.quotas(ORG, { participantMinutes: 0, storageGb: 10 }, '2026-01').over, false);
});

// ---------- quotas ----------

test('a quota reports what is used, the limit, and the share', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 80, rooms: 1, recordingRooms: 0 }, 60, JAN);
  const report = usage.quotas(ORG, { participantMinutes: 100, storageGb: 10 }, '2026-01');
  assert.equal(report.participantMinutes.used, 80);
  assert.equal(report.participantMinutes.limit, 100);
  assert.equal(report.participantMinutes.share, 0.8);
  assert.equal(report.over, false);
  assert.equal(report.worstShare, 0.8);
});

test('reaching a limit exactly is over it', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 100, rooms: 1, recordingRooms: 0 }, 60, JAN);
  const report = usage.quotas(ORG, { participantMinutes: 100, storageGb: 0 }, '2026-01');
  assert.equal(report.participantMinutes.over, true);
  assert.equal(report.over, true);
});

test('either limit on its own is enough to be over', async () => {
  const { usage } = await freshUsage();
  usage.recordStorage(ORG, 20e9, JAN);
  const report = usage.quotas(ORG, { participantMinutes: 100_000, storageGb: 10 }, '2026-01');
  assert.equal(report.participantMinutes.over, false);
  assert.equal(report.storageGb.over, true);
  assert.equal(report.over, true);
});

test('a limit of zero means no limit, and never trips', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 5000, rooms: 90, recordingRooms: 20 }, 600, JAN);
  usage.recordStorage(ORG, 900e9, JAN);
  const report = usage.quotas(ORG, NO_LIMITS, '2026-01');
  assert.equal(report.over, false);
  assert.equal(report.worstShare, 0);
  assert.ok(report.participantMinutes.used > 0, 'but usage is still counted and shown');
});

// ---------- persistence ----------

test('usage survives a restart, and a quiet tick writes nothing', async () => {
  const { usage, file } = await freshUsage();
  usage.record(ORG, { participants: 6, rooms: 1, recordingRooms: 0 }, 60, JAN);
  await usage.flush();

  const reloaded = new UsageStore(file);
  await reloaded.load();
  assert.equal(reloaded.month(ORG, '2026-01').participantMinutes, 6);

  // Nothing changed since the load, so this flush must not rewrite the file.
  const before = (await import('node:fs/promises')).stat(file);
  await reloaded.flush();
  assert.equal(
    (await before).mtimeMs,
    (await (await import('node:fs/promises')).stat(file)).mtimeMs,
  );
});

test('deleting an org forgets what it used', async () => {
  const { usage } = await freshUsage();
  usage.record(ORG, { participants: 6, rooms: 1, recordingRooms: 0 }, 60, JAN);
  usage.forget(ORG);
  assert.equal(usage.month(ORG, '2026-01').participantMinutes, 0);
  assert.deepEqual(usage.days(ORG), []);
});
