// SPDX-License-Identifier: Apache-2.0
// Builds room files one at a time, when the server has CPU to spare.
//
// The queue is the recordings directory itself: every manifest at "processing" is a pending
// job, so nothing is lost across restarts. Modes:
//   idle       start only while no meeting is live; pause a running job when one starts
//   night      start only inside the nightly window
//   immediate  start as soon as a job is waiting
//   off        never build room files; person files are the result
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import type { ComposeMode } from './config.ts';
import { composeRoom, readManifest, type ComposeJob } from './finalize.ts';

export interface ComposeQueueOptions {
  dir: string;
  ffmpegPath: string;
  mode: ComposeMode;
  /** Nightly window start "HH:MM" and length, used by the night mode. */
  nightStart: string;
  nightHours: number;
  liveRooms: () => number;
  pollMs?: number;
  now?: () => Date;
}

export interface ComposeQueue {
  /** Re-check now: a recording was staged, or a meeting started or ended. */
  kick(): void;
  status(): Promise<{ pending: number; running: string | null; paused: boolean }>;
  stop(): Promise<void>;
}

export function inWindow(start: string, hours: number, now: Date): boolean {
  const [h, m] = start.split(':').map(Number) as [number, number];
  const minutes = now.getHours() * 60 + now.getMinutes();
  return (minutes - (h * 60 + m) + 1440) % 1440 < hours * 60;
}

async function pendingDirs(root: string): Promise<{ dir: string; endedAt: number }[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { dir: string; endedAt: number }[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    const manifest = await readManifest(dir);
    if (manifest?.status === 'processing') out.push({ dir, endedAt: manifest.endedAt });
  }
  return out.sort((a, b) => a.endedAt - b.endedAt);
}

export function startComposeQueue(opts: ComposeQueueOptions): ComposeQueue {
  const now = opts.now ?? (() => new Date());
  let job: ComposeJob | null = null;
  let ticking = false;
  let again = false;
  let stopped = false;

  const mayStart = () => {
    if (opts.mode === 'immediate') return true;
    if (opts.mode === 'idle') return opts.liveRooms() === 0;
    if (opts.mode === 'night') return inWindow(opts.nightStart, opts.nightHours, now());
    return false;
  };

  const tick = async () => {
    if (ticking) {
      again = true;
      return;
    }
    ticking = true;
    try {
      do {
        again = false;
        if (stopped) return;
        if (job) {
          if (opts.mode === 'idle') {
            const busy = opts.liveRooms() > 0;
            if (busy && !job.paused) {
              job.pause();
              console.log(`[compose] paused ${path.basename(job.dir)}: a meeting is live`);
            } else if (!busy && job.paused) {
              job.resume();
              console.log(`[compose] resumed ${path.basename(job.dir)}`);
            }
          }
          continue;
        }
        if (!mayStart()) continue;
        const [next] = await pendingDirs(opts.dir);
        if (!next || stopped) continue;
        const started = Date.now();
        const current = composeRoom(next.dir, opts.ffmpegPath);
        job = current;
        console.log(`[compose] building room file for ${path.basename(next.dir)}`);
        current.done
          .then((m) => {
            const secs = Math.round((Date.now() - started) / 1000);
            const failed = m.errors.find((e) => e.startsWith('room file:'));
            if (failed) console.error(`[compose] ${path.basename(next.dir)}: ${failed}`);
            else console.log(`[compose] ${path.basename(next.dir)} ready in ${secs}s`);
          })
          .catch((err: Error) => console.error(`[compose] ${path.basename(next.dir)}: ${err.message}`))
          .finally(() => {
            if (job === current) job = null;
            void tick();
          });
      } while (again);
    } finally {
      ticking = false;
    }
  };

  const timer = setInterval(() => void tick(), opts.pollMs ?? 15_000);
  timer.unref();
  void tick();

  return {
    kick: () => void tick(),
    async status() {
      const pending = await pendingDirs(opts.dir);
      return { pending: pending.length, running: job ? path.basename(job.dir) : null, paused: job?.paused ?? false };
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      const current = job;
      if (!current) return;
      current.cancel();
      await current.done.catch(() => undefined);
    },
  };
}
