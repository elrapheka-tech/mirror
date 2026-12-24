// SPDX-License-Identifier: Apache-2.0
// What each org has used, by day.
//
// An instance does not report usage: it is asked. The meter polls every active instance's
// `/stats` and turns each answer into a slice of time — ten people in a call for a minute is ten
// participant-minutes — so usage is a sum of samples, not an event log. That keeps the file
// small and bounded, and survives an instance restarting mid-call, but it means a call shorter
// than the sampling interval can be missed entirely, and a figure is only ever accurate to about
// one interval per call.
//
// Storage is measured separately and far less often, because it costs a container run.
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { UsageLimits } from './config.ts';

export interface DayUsage {
  /** UTC date, `YYYY-MM-DD`. Months are billed on UTC, wherever the org is. */
  day: string;
  participantMinutes: number;
  roomMinutes: number;
  /** Minutes with at least one room recording, which is what costs disk. */
  recordingMinutes: number;
  peakParticipants: number;
  /** How many polls landed, so a gap in the record is visible rather than silent. */
  samples: number;
  /** The recordings volume as last measured on this day. Not a sum: a level. */
  storageBytes: number;
}

interface UsageFile {
  version: 1;
  orgs: Record<string, DayUsage[]>;
}

/** Usage older than this is dropped, so the file cannot grow without bound. */
const KEEP_DAYS = 400;

export function utcDay(at: number = Date.now()): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function utcMonth(at: number = Date.now()): string {
  return new Date(at).toISOString().slice(0, 7);
}

/** One sample of an instance's load, as `/stats` reports it. */
export interface LoadSample {
  participants: number;
  rooms: number;
  recordingRooms: number;
}

export interface MonthUsage {
  month: string;
  participantMinutes: number;
  roomMinutes: number;
  recordingMinutes: number;
  peakParticipants: number;
  storageBytes: number;
  days: number;
}

/** How much of a limit an org has used. `limit` of 0 means no limit, and `share` stays 0. */
export interface Quota {
  used: number;
  limit: number;
  share: number;
  over: boolean;
}

export interface QuotaReport {
  participantMinutes: Quota;
  storageGb: Quota;
  over: boolean;
  /** The highest share of any limit, for showing one number. */
  worstShare: number;
}

function quota(used: number, limit: number): Quota {
  if (limit <= 0) return { used, limit: 0, share: 0, over: false };
  return { used, limit, share: used / limit, over: used >= limit };
}

export class UsageStore {
  private file: string;
  private data: UsageFile = { version: 1, orgs: {} };
  private writing: Promise<void> = Promise.resolve();
  /** Set by a change, cleared by a flush, so a quiet minute writes nothing. */
  private dirty = false;

  constructor(file: string) {
    this.file = file;
  }

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8')) as Partial<UsageFile>;
      this.data = { version: 1, orgs: saved.orgs ?? {} };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /** Writes only when something changed, since the meter calls this on every tick. */
  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    const snapshot = JSON.stringify(this.data);
    this.writing = this.writing.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.file);
      await chmod(this.file, 0o600).catch(() => undefined);
    });
    return this.writing;
  }

  private today(orgId: string, day: string): DayUsage {
    const days = (this.data.orgs[orgId] ??= []);
    let entry = days.find((d) => d.day === day);
    if (!entry) {
      entry = {
        day,
        participantMinutes: 0,
        roomMinutes: 0,
        recordingMinutes: 0,
        peakParticipants: 0,
        samples: 0,
        // A new day starts at whatever the last known level was, not at zero.
        storageBytes: days.at(-1)?.storageBytes ?? 0,
      };
      days.push(entry);
      days.sort((a, b) => a.day.localeCompare(b.day));
      const cutoff = utcDay(Date.now() - KEEP_DAYS * 86_400_000);
      this.data.orgs[orgId] = days.filter((d) => d.day >= cutoff);
      return this.data.orgs[orgId]!.find((d) => d.day === day)!;
    }
    return entry;
  }

  /**
   * Counts `intervalSec` of whatever the instance was doing when it answered. The interval is
   * passed in rather than assumed, so a tick that ran late counts the time it actually covered.
   */
  record(orgId: string, sample: LoadSample, intervalSec: number, at: number = Date.now()): void {
    const minutes = intervalSec / 60;
    const day = this.today(orgId, utcDay(at));
    day.participantMinutes += sample.participants * minutes;
    day.roomMinutes += sample.rooms * minutes;
    day.recordingMinutes += sample.recordingRooms * minutes;
    day.peakParticipants = Math.max(day.peakParticipants, sample.participants);
    day.samples++;
    this.dirty = true;
  }

  /** The recordings volume as last measured. A level, so it replaces rather than adds. */
  recordStorage(orgId: string, bytes: number, at: number = Date.now()): void {
    this.today(orgId, utcDay(at)).storageBytes = bytes;
    this.dirty = true;
  }

  days(orgId: string, since?: string): DayUsage[] {
    const days = this.data.orgs[orgId] ?? [];
    return since ? days.filter((d) => d.day >= since) : [...days];
  }

  /** Month to date, or a whole past month. Storage is the latest level, never a sum. */
  month(orgId: string, month: string = utcMonth()): MonthUsage {
    const days = (this.data.orgs[orgId] ?? []).filter((d) => d.day.startsWith(month));
    const total: MonthUsage = {
      month,
      participantMinutes: 0,
      roomMinutes: 0,
      recordingMinutes: 0,
      peakParticipants: 0,
      storageBytes: days.at(-1)?.storageBytes ?? 0,
      days: days.length,
    };
    for (const d of days) {
      total.participantMinutes += d.participantMinutes;
      total.roomMinutes += d.roomMinutes;
      total.recordingMinutes += d.recordingMinutes;
      total.peakParticipants = Math.max(total.peakParticipants, d.peakParticipants);
    }
    total.participantMinutes = Math.round(total.participantMinutes);
    total.roomMinutes = Math.round(total.roomMinutes);
    total.recordingMinutes = Math.round(total.recordingMinutes);
    return total;
  }

  /**
   * Where an org stands against its limits this month. Storage is checked against the level it
   * is at now, not against anything accumulated, so deleting recordings brings it back under.
   */
  quotas(orgId: string, limits: UsageLimits, month: string = utcMonth()): QuotaReport {
    const used = this.month(orgId, month);
    const participantMinutes = quota(used.participantMinutes, limits.participantMinutes);
    const storageGb = quota(used.storageBytes / 1e9, limits.storageGb);
    return {
      participantMinutes,
      storageGb,
      over: participantMinutes.over || storageGb.over,
      worstShare: Math.max(participantMinutes.share, storageGb.share),
    };
  }

  /** Drops everything kept for an org, when its record goes. */
  forget(orgId: string): void {
    if (this.data.orgs[orgId]) {
      delete this.data.orgs[orgId];
      this.dirty = true;
    }
  }
}
