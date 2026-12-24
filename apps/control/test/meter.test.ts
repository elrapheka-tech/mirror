// SPDX-License-Identifier: Apache-2.0
// The meter stops a paying customer's server, so what makes it do that is worth pinning down.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { loadControlConfig, type ControlConfig } from '../src/config.ts';
import { Meter, type MeterDeps } from '../src/meter.ts';
import { OrgStore, type OrgRecord } from '../src/orgs.ts';
import { UsageStore, utcMonth, type LoadSample } from '../src/usage.ts';

const dirs: string[] = [];

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function config(extra: NodeJS.ProcessEnv = {}): ControlConfig {
  return loadControlConfig({
    CONTROL_BASE_DOMAIN: 'meet.example.com',
    CONTROL_ANNOUNCED_IP: '203.0.113.10',
    CONTROL_METER_INTERVAL_SEC: '60',
    ...extra,
  });
}

interface Harness {
  store: OrgStore;
  usage: UsageStore;
  meter: Meter;
  /** Advances the clock one metering interval and runs a tick. */
  tick(): Promise<void>;
  org: OrgRecord;
  stopped: string[];
  measured: string[];
  setSample(sample: LoadSample | null): void;
  setStorage(bytes: number): void;
}

async function harness(extra: NodeJS.ProcessEnv = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mirror-meter-'));
  dirs.push(dir);
  const cfg = config(extra);
  const store = new OrgStore(path.join(dir, 'orgs.json'), 'secret', cfg.baseDomain);
  await store.load();
  const usage = new UsageStore(path.join(dir, 'usage.json'));
  await usage.load();

  const { org } = await store.signUp({
    email: 'ada@example.com',
    name: 'Ada',
    password: 'correct horse battery',
    orgName: 'Acme',
    slug: 'acme',
  });
  await store.setInstance(org.id, {
    container: 'mirror-org-acme',
    dataVolume: 'mirror-org-acme-data',
    recordingsVolume: 'mirror-org-acme-recordings',
    mediaPortBase: 41000,
    workerCount: 2,
    apiKey: 'api-key',
    adminApiKey: 'admin-key',
    jwtSecret: 'jwt-secret',
  });
  await store.setStatus(org.id, 'active');

  let sample: LoadSample | null = { participants: 0, rooms: 0, recordingRooms: 0 };
  let storage = 0;
  const stopped: string[] = [];
  const measured: string[] = [];
  const deps: MeterDeps = {
    pollStats: async () => sample,
    measureStorage: async (volume) => {
      measured.push(volume);
      return storage;
    },
    stopInstance: async (target, s) => {
      stopped.push(target.slug);
      await s.setStatus(target.id, 'suspended');
    },
  };

  const meter = new Meter(store, usage, cfg, deps);
  // Each tick covers one whole interval, as it does in practice once the timer is running.
  let clock = Date.now();
  const tick = async () => {
    clock += cfg.meterIntervalSec * 1000;
    await meter.tick(clock);
  };

  return {
    store,
    usage,
    meter,
    tick,
    org: store.orgById(org.id)!,
    stopped,
    measured,
    setSample: (s) => {
      sample = s;
    },
    setStorage: (b) => {
      storage = b;
    },
  };
}

test('a tick turns what an instance reports into usage', async () => {
  const h = await harness();
  h.setSample({ participants: 6, rooms: 2, recordingRooms: 1 });
  await h.tick();
  const month = h.usage.month(h.org.id);
  assert.ok(month.participantMinutes > 0, 'something was counted');
  assert.equal(month.peakParticipants, 6);
  assert.equal(h.stopped.length, 0);
});

test('an instance that cannot be reached contributes no sample at all', async () => {
  const h = await harness();
  h.setSample(null);
  await h.tick();
  assert.equal(h.usage.days(h.org.id).at(-1)?.samples ?? 0, 0, 'no sample, rather than a zero');
});

test('only running instances are polled', async () => {
  const h = await harness();
  await h.store.setStatus(h.org.id, 'suspended');
  h.setSample({ participants: 50, rooms: 5, recordingRooms: 0 });
  await h.tick();
  assert.equal(h.usage.month(h.org.id).participantMinutes, 0);
});

test('storage is measured on the first tick, then left alone', async () => {
  const h = await harness({ CONTROL_STORAGE_INTERVAL_SEC: '3600' });
  h.setStorage(2e9);
  await h.tick();
  assert.deepEqual(h.measured, ['mirror-org-acme-recordings']);
  await h.tick();
  assert.equal(h.measured.length, 1, 'not re-measured within the interval');
  assert.equal(h.usage.month(h.org.id).storageBytes, 2e9);
});

test('passing the storage limit stops the instance and says why', async () => {
  const h = await harness({ CONTROL_PLAN_STORAGE_GB: '10', CONTROL_PLAN_PARTICIPANT_MINUTES: '0' });
  h.setStorage(11e9);
  await h.tick();
  assert.deepEqual(h.stopped, ['acme']);
  const org = h.store.orgById(h.org.id)!;
  assert.equal(org.status, 'suspended');
  assert.equal(org.suspendedReason, 'quota');
});

test('passing the minutes limit stops the instance', async () => {
  const h = await harness({ CONTROL_PLAN_PARTICIPANT_MINUTES: '10', CONTROL_PLAN_STORAGE_GB: '0' });
  h.setSample({ participants: 20, rooms: 1, recordingRooms: 0 });
  await h.tick();
  assert.deepEqual(h.stopped, ['acme']);
});

test('staying under the limit stops nothing', async () => {
  const h = await harness({
    CONTROL_PLAN_PARTICIPANT_MINUTES: '10000',
    CONTROL_PLAN_STORAGE_GB: '10',
  });
  h.setSample({ participants: 3, rooms: 1, recordingRooms: 0 });
  h.setStorage(1e9);
  await h.tick();
  assert.equal(h.stopped.length, 0);
  assert.equal(h.store.orgById(h.org.id)!.status, 'active');
});

test('with enforcement off, usage is still counted but nothing is stopped', async () => {
  const h = await harness({
    CONTROL_PLAN_STORAGE_GB: '10',
    CONTROL_QUOTA_ENFORCE: 'false',
  });
  h.setStorage(50e9);
  await h.tick();
  assert.equal(h.stopped.length, 0);
  assert.equal(h.store.orgById(h.org.id)!.status, 'active');
  assert.equal(h.usage.month(h.org.id).storageBytes, 50e9, 'but it is measured and shown');
});

test('an org with no limits is never stopped', async () => {
  const h = await harness({ CONTROL_PLAN_PARTICIPANT_MINUTES: '0', CONTROL_PLAN_STORAGE_GB: '0' });
  h.setSample({ participants: 500, rooms: 40, recordingRooms: 10 });
  h.setStorage(900e9);
  await h.tick();
  assert.equal(h.stopped.length, 0);
});

test('a per-org limit overrides the plan', async () => {
  const h = await harness({ CONTROL_PLAN_STORAGE_GB: '10' });
  await h.store.setLimits(h.org.id, { participantMinutes: 0, storageGb: 100 });
  h.setStorage(50e9);
  await h.tick();
  assert.equal(h.stopped.length, 0, 'under its own, higher limit');

  await h.store.setLimits(h.org.id, { participantMinutes: 0, storageGb: 20 });
  await h.store.setStatus(h.org.id, 'active');
  await h.tick();
  assert.deepEqual(h.stopped, ['acme'], 'and over a lower one');
});

test('the approaching-limit warning is marked once a month', async () => {
  const h = await harness({
    CONTROL_PLAN_STORAGE_GB: '10',
    CONTROL_PLAN_PARTICIPANT_MINUTES: '0',
    CONTROL_QUOTA_WARN_PERCENT: '80',
  });
  h.setStorage(8.5e9);
  await h.tick();
  assert.equal(h.store.orgById(h.org.id)!.quotaWarnedMonth, utcMonth());
  assert.equal(h.stopped.length, 0, 'warned, not stopped');
  await h.tick();
  assert.equal(h.store.orgById(h.org.id)!.quotaWarnedMonth, utcMonth(), 'still just the once');
});

test('overQuota is what refuses a resume that would only bounce back', async () => {
  const h = await harness({ CONTROL_PLAN_STORAGE_GB: '10', CONTROL_PLAN_PARTICIPANT_MINUTES: '0' });
  assert.equal(h.meter.overQuota(h.org), false);
  h.setStorage(11e9);
  await h.tick();
  assert.equal(h.meter.overQuota(h.store.orgById(h.org.id)!), true);
  // Freeing storage lets them back in without waiting for the month to turn over.
  h.setStorage(1e9);
  h.usage.recordStorage(h.org.id, 1e9);
  assert.equal(h.meter.overQuota(h.store.orgById(h.org.id)!), false);
});
