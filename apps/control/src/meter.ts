// SPDX-License-Identifier: Apache-2.0
// The meter: asks every running instance what it is doing, and acts on what it finds.
//
// Each tick polls `/stats` on every active instance with that org's own API key, turns the
// answer into usage (see usage.ts), warns an owner approaching a limit, and stops an instance
// that has passed one. Storage is measured far less often, because it costs a container run.
//
// Instances are polled over their public hostname, through Traefik, because that is the only
// HTTP path to them — the control plane is not on the proxy network and instances publish no
// HTTP port on the host. A poll that fails is not usage of zero: it is no sample at all, so a
// stopped or unreachable instance simply contributes nothing rather than resetting an average.
import type { ControlConfig } from './config.ts';
import * as docker from './docker.ts';
import { sendQuotaSuspended, sendQuotaWarning } from './mail.ts';
import type { OrgRecord, OrgStore } from './orgs.ts';
import { instanceUrl, suspend } from './provision.ts';
import { utcMonth, type LoadSample, type UsageStore } from './usage.ts';

/** A slow instance must not hold up the tick for every other one. */
const POLL_TIMEOUT_MS = 8000;

interface StatsBody {
  participants?: number;
  rooms?: number;
  recordingRooms?: number;
}

async function pollStats(org: OrgRecord, config: ControlConfig): Promise<LoadSample | null> {
  if (!org.instance) return null;
  try {
    const res = await fetch(`${instanceUrl(org, config)}/stats`, {
      headers: { authorization: `Bearer ${org.instance.apiKey}` },
      signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as StatsBody;
    return {
      participants: Math.max(0, Number(body.participants) || 0),
      rooms: Math.max(0, Number(body.rooms) || 0),
      recordingRooms: Math.max(0, Number(body.recordingRooms) || 0),
    };
  } catch {
    // Unreachable, mid-restart, or TLS not issued yet. No sample, not a zero.
    return null;
  }
}

/**
 * What the meter does to the outside world. Real ones by default; a test supplies its own, so
 * the part that stops a customer's server can be exercised without a Docker daemon.
 */
export interface MeterDeps {
  pollStats(org: OrgRecord, config: ControlConfig): Promise<LoadSample | null>;
  measureStorage(volume: string, image: string): Promise<number>;
  stopInstance(org: OrgRecord, store: OrgStore): Promise<void>;
}

const REAL_DEPS: MeterDeps = {
  pollStats,
  measureStorage: docker.volumeSizeBytes,
  stopInstance: suspend,
};

export class Meter {
  private store: OrgStore;
  private usage: UsageStore;
  private config: ControlConfig;
  private deps: MeterDeps;
  private timer: NodeJS.Timeout | null = null;
  /** When each org's volume was last measured, so storage is not re-measured every tick. */
  private storageCheckedAt = new Map<string, number>();
  private lastTickAt = Date.now();
  private running = false;

  constructor(
    store: OrgStore,
    usage: UsageStore,
    config: ControlConfig,
    deps: MeterDeps = REAL_DEPS,
  ) {
    this.store = store;
    this.usage = usage;
    this.config = config;
    this.deps = deps;
  }

  start(): void {
    if (this.config.meterIntervalSec <= 0) {
      console.log('[control] metering is off (CONTROL_METER_INTERVAL_SEC=0)');
      return;
    }
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => void this.tick(), this.config.meterIntervalSec * 1000);
    // Node should not be held open by the meter alone.
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One pass over every active org. Polls run together, so a host with many instances still
   * finishes within a tick. Overlapping runs are skipped rather than queued.
   *
   * `now` is the clock, which a test supplies to cover a stretch of time without waiting for it.
   */
  async tick(now: number = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    // The time this tick actually covers, so a late or delayed run counts honestly. Capped at
    // three intervals, so a long pause (a laptop asleep, a stuck poll) cannot inflate a month.
    const elapsedSec = Math.min(
      Math.max((now - this.lastTickAt) / 1000, 1),
      this.config.meterIntervalSec * 3,
    );
    this.lastTickAt = now;
    try {
      const active = this.store.allOrgs().filter((org) => org.status === 'active' && org.instance);
      await Promise.all(active.map((org) => this.meterOne(org, elapsedSec, now)));
      await this.usage.flush();
      for (const org of active) await this.enforce(org);
    } catch (err) {
      console.error('[control] metering tick failed:', err);
    } finally {
      this.running = false;
    }
  }

  private async meterOne(org: OrgRecord, elapsedSec: number, now: number): Promise<void> {
    const sample = await this.deps.pollStats(org, this.config);
    if (sample) this.usage.record(org.id, sample, elapsedSec, now);

    const checked = this.storageCheckedAt.get(org.id) ?? 0;
    if (now - checked >= this.config.storageIntervalSec * 1000 && org.instance) {
      this.storageCheckedAt.set(org.id, now);
      try {
        const bytes = await this.deps.measureStorage(
          org.instance.recordingsVolume,
          this.config.image,
        );
        this.usage.recordStorage(org.id, bytes, now);
      } catch (err) {
        console.error(`[control] could not measure ${org.slug}'s recordings:`, err);
      }
    }
  }

  /** Warns an owner nearing a limit, and stops an instance that has passed one. */
  private async enforce(org: OrgRecord): Promise<void> {
    const limits = this.store.limitsFor(org, this.config.planLimits);
    if (limits.participantMinutes <= 0 && limits.storageGb <= 0) return;
    const month = utcMonth();
    const report = this.usage.quotas(org.id, limits, month);
    const owner = this.store.ownerById(org.ownerId);

    if (report.over) {
      if (!this.config.quotaEnforce) return;
      const what = report.participantMinutes.over ? 'participant minutes' : 'recording storage';
      console.log(`[control] suspending ${org.slug}: over its ${what} limit`);
      await this.deps.stopInstance(org, this.store);
      await this.store.setSuspendedReason(org.id, 'quota');
      if (owner) {
        await sendQuotaSuspended(this.config, owner.email, owner.name, {
          name: org.name,
          what,
          report,
        }).catch((err: unknown) => console.error('[control] could not send the limit email:', err));
      }
      return;
    }

    const threshold = this.config.quotaWarnPercent / 100;
    if (report.worstShare >= threshold && org.quotaWarnedMonth !== month) {
      // Marked before sending, so a mail server that is down cannot cause a warning every tick.
      await this.store.markQuotaWarned(org.id, month);
      if (owner) {
        await sendQuotaWarning(this.config, owner.email, owner.name, {
          name: org.name,
          report,
        }).catch((err: unknown) =>
          console.error('[control] could not send the warning email:', err),
        );
      }
    }
  }

  /** Whether an org may run right now, which is what refuses a resume that would bounce back. */
  overQuota(org: OrgRecord): boolean {
    if (!this.config.quotaEnforce) return false;
    const limits = this.store.limitsFor(org, this.config.planLimits);
    return this.usage.quotas(org.id, limits).over;
  }
}
