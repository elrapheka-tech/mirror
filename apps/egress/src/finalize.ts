// SPDX-License-Identifier: Apache-2.0
// Recording post-processing, in two stages so live calls never wait on an encoder.
//
// 1. finalizeRoom, when a session stops: stream-copy each participant's raw IVF/Ogg into one
//    WebM per person. No decoding, about a second of CPU, and the raw copy-out is removed.
// 2. composeRoom, later and from a queue: decode the per-person files, lay the cameras out in
//    a grid, mix the audio, and encode one H.264 room.mp4. This is the expensive part, so it
//    runs single-threaded at the lowest priority and can be paused while meetings are live.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { RecordedTrack, VideoCodec } from '@mirror/protocol';

export interface ManifestFile {
  name: string;
  /** The participant for a "person" file; empty for the room file. */
  participantId: string;
  /** "person" is one participant's own audio and video. "screen" is one screen share, video only. "av" / "audio" / "video" describe the room file. "transcript" and "notes" come from the AI step. "raw" is an older unmuxed source. */
  kind: 'person' | 'screen' | 'av' | 'audio' | 'video' | 'transcript' | 'notes' | 'raw';
  bytes: number;
  sha256: string;
  /** Person files: when this participant's media starts, relative to the session start. */
  offsetMs?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
}

export interface Manifest {
  version: 1;
  roomId: string;
  startedAt: number;
  endedAt: number;
  codec: VideoCodec;
  /** "processing" means person files are ready and the room file is queued. */
  status: 'processing' | 'ready' | 'uploading' | 'uploaded';
  participants: Record<string, { name: string; identity: string }>;
  files: ManifestFile[];
  errors: string[];
  uploadedAt?: number;
  /** Present when AI transcription was on when the session stopped. Upload waits while either step is pending. */
  ai?: {
    transcript: 'pending' | 'ready' | 'failed';
    notes: 'pending' | 'ready' | 'failed' | 'off';
    provider?: string;
    errors: string[];
  };
}

export interface FinalizeInput {
  roomId: string;
  dir: string;
  tracks: RecordedTrack[];
  roster: Record<string, { name: string; identity: string }>;
  startedAt: number;
  endedAt: number;
  codec: VideoCodec;
  ffmpegPath: string;
  /** Queue a room file after the person files. False keeps only the person files. */
  compose: boolean;
  /** Queue AI transcription, and notes when `notes` is set. Null leaves the recording untranscribed. */
  ai: { notes: boolean } | null;
}

export const MANIFEST = 'manifest.json';
export const ROOM_FILE_NAME = 'room.mp4';

/** Grid cells are 16:9 like the room page. One camera fills the frame; the grid never exceeds 720p. */
const CELL_W = 640;
const CELL_H = 360;
const MAX_W = 1280;
const MAX_H = 720;
const ROOM_FPS = 24;
/** With a screen share, the screen takes this much of the width and cameras share the rest. */
const STAGE_W = 960;

export async function readManifest(dir: string): Promise<Manifest | null> {
  try {
    return JSON.parse(await readFile(path.join(dir, MANIFEST), 'utf8')) as Manifest;
  } catch {
    return null;
  }
}

const manifestLocks = new Map<string, Promise<unknown>>();

/**
 * Read-modify-write under a per-directory lock. The compose and transcription queues both
 * update the same manifest; without this, one would overwrite the other's change.
 */
export function updateManifest(dir: string, change: (m: Manifest) => Manifest): Promise<Manifest> {
  const previous = manifestLocks.get(dir) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const current = await readManifest(dir);
      if (!current) throw new Error(`no manifest in ${dir}`);
      const updated = change(current);
      await writeManifest(dir, updated);
      return updated;
    });
  manifestLocks.set(dir, next);
  void next.finally(() => {
    if (manifestLocks.get(dir) === next) manifestLocks.delete(dir);
  });
  return next;
}

/** Atomic write: a reader never sees a half-written manifest. */
export async function writeManifest(dir: string, manifest: Manifest): Promise<void> {
  const tmp = path.join(dir, `${MANIFEST}.tmp`);
  await writeFile(tmp, JSON.stringify(manifest, null, 2));
  await rename(tmp, path.join(dir, MANIFEST));
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

interface FfmpegRun {
  proc: ChildProcess;
  done: Promise<void>;
}

/** Runs ffmpeg under nice so it yields the CPU to the media workers. */
export function spawnFfmpeg(ffmpegPath: string, args: string[], niceness: number): FfmpegRun {
  const useNice = process.platform !== 'win32';
  const cmd = useNice ? 'nice' : ffmpegPath;
  const full = useNice ? ['-n', String(niceness), ffmpegPath, ...args] : args;
  const proc = spawn(cmd, full, { stdio: ['ignore', 'ignore', 'pipe'] });
  const done = new Promise<void>((resolve, reject) => {
    let stderr = '';
    proc.stderr!.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    proc.on('error', (err) => reject(new Error(`could not run ${ffmpegPath}: ${err.message}`)));
    proc.on('exit', (code, signal) => {
      if (code === 0) resolve();
      else if (signal) reject(new Error(`ffmpeg stopped by ${signal}`));
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`));
    });
  });
  return { proc, done };
}

export function probeDurationMs(ffmpegPath: string, file: string): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    const finish = () => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      if (!m) {
        resolve(0);
        return;
      }
      const ms = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
      resolve(Number.isFinite(ms) ? Math.round(ms) : 0);
    };
    proc.on('error', () => resolve(0));
    proc.on('exit', finish);
  });
}

async function nonEmpty(file: string): Promise<boolean> {
  try {
    return (await stat(file)).size > 0;
  } catch {
    return false;
  }
}

export async function describe(dir: string, name: string, participantId: string, kind: ManifestFile['kind']) {
  const file = path.join(dir, name);
  const [info, sha256] = await Promise.all([stat(file), sha256File(file)]);
  return { name, participantId, kind, bytes: info.size, sha256 } satisfies ManifestFile;
}

function even(n: number): number {
  const v = Math.floor(n) & ~1;
  return v >= 2 ? v : 2;
}

/** Row-major 16:9 grid, the same tile shape the room page uses. */
function gridShape(count: number): { cols: number; rows: number; cellW: number; cellH: number } {
  if (count <= 1) return { cols: 1, rows: 1, cellW: MAX_W, cellH: MAX_H };
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  let cellW = CELL_W;
  let cellH = CELL_H;
  if (cols * cellW > MAX_W) {
    cellW = even(MAX_W / cols);
    cellH = even((cellW * 9) / 16);
  }
  if (rows * cellH > MAX_H) {
    cellH = even(MAX_H / rows);
    cellW = even((cellH * 16) / 9);
  }
  return { cols, rows, cellW, cellH };
}

function sec(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(3);
}

interface Piece {
  participantId: string;
  audio?: RecordedTrack;
  video?: RecordedTrack;
}

/** Camera and microphone tracks, one piece per participant. Screen shares are handled apart. */
function groupTracks(tracks: RecordedTrack[]): Piece[] {
  const map = new Map<string, Piece>();
  for (const t of tracks) {
    if (t.kind === 'screen') continue;
    let piece = map.get(t.participantId);
    if (!piece) {
      piece = { participantId: t.participantId };
      map.set(t.participantId, piece);
    }
    piece[t.kind] = t;
  }
  return [...map.values()].sort((a, b) => {
    const ta = pieceStart(a);
    const tb = pieceStart(b);
    if (ta !== tb) return ta - tb;
    return a.participantId < b.participantId ? -1 : a.participantId > b.participantId ? 1 : 0;
  });
}

function pieceStart(p: Piece): number {
  return Math.min(p.audio?.startedAtMs ?? Infinity, p.video?.startedAtMs ?? Infinity);
}

/** "Ama Mensah" -> "ama-mensah.webm", made unique within the session. */
function personFileName(name: string | undefined, participantId: string, used: Set<string>): string {
  const slug =
    (name ?? '')
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .slice(0, 40) || participantId;
  let file = `${slug}.webm`;
  for (let n = 2; used.has(file); n++) file = `${slug}-${n}.webm`;
  used.add(file);
  return file;
}

interface TimedInput {
  index: number;
  offsetMs: number;
  durationMs: number;
  /** Filter label to read instead of the input's own video, when it is split for two layouts. */
  src?: string;
}

function videoIn(v: TimedInput): string {
  return v.src ? `[${v.src}]` : `[${v.index}:v]`;
}

/**
 * Presentation layout: the screen on the left, scaled to fit, and the cameras in a grid on the
 * right. Screens are padded with black outside their share, and as only one person shares at a
 * time, several shares merge into one stage by taking the brighter pixel.
 */
function buildPresentationFilter(
  screens: TimedInput[],
  videos: TimedInput[],
  roomMs: number,
): { chains: string[]; layout: string[]; labels: string[] } {
  const chains: string[] = [];
  const stageW = videos.length ? STAGE_W : MAX_W;
  screens.forEach((s, i) => {
    const tail = Math.max(0, roomMs - s.offsetMs - s.durationMs);
    chains.push(
      `${videoIn(s)}fps=${ROOM_FPS},scale=${stageW}:${MAX_H}:force_original_aspect_ratio=decrease,` +
        `pad=${stageW}:${MAX_H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,setpts=PTS-STARTPTS,format=yuv420p,` +
        `tpad=start_duration=${sec(s.offsetMs)}:stop_duration=${sec(tail)}:start_mode=add:stop_mode=add:color=black[s${i}]`,
    );
  });
  let stage = 's0';
  for (let i = 1; i < screens.length; i++) {
    chains.push(`[${stage}][s${i}]blend=all_mode=lighten:shortest=0[st${i}]`);
    stage = `st${i}`;
  }
  const labels = [stage];
  const layout = ['0_0'];
  if (videos.length) {
    // Up to four cameras stack in one column; more go two across.
    const stripW = MAX_W - STAGE_W;
    const cols = videos.length <= 4 ? 1 : 2;
    let cellW = even(stripW / cols);
    let cellH = even((cellW * 9) / 16);
    const rows = Math.ceil(videos.length / cols);
    if (rows * cellH > MAX_H) {
      cellH = even(MAX_H / rows);
      cellW = even((cellH * 16) / 9);
    }
    const top = even((MAX_H - rows * cellH) / 2);
    videos.forEach((v, i) => {
      const tail = Math.max(0, roomMs - v.offsetMs - v.durationMs);
      chains.push(
        `${videoIn(v)}fps=${ROOM_FPS},scale=${cellW}:${cellH}:force_original_aspect_ratio=increase,` +
          `crop=${cellW}:${cellH},setsar=1,setpts=PTS-STARTPTS,format=yuv420p,` +
          `tpad=start_duration=${sec(v.offsetMs)}:stop_duration=${sec(tail)}:start_mode=add:stop_mode=add:color=black[c${i}]`,
      );
      labels.push(`c${i}`);
      layout.push(`${STAGE_W + (i % cols) * cellW}_${top + Math.floor(i / cols) * cellH}`);
    });
  }
  return { chains, layout, labels };
}

function buildFilter(
  videos: TimedInput[],
  audios: TimedInput[],
  shape: { cols: number; cellW: number; cellH: number },
  roomMs: number,
  screens: TimedInput[] = [],
): string {
  const chains: string[] = [];
  const vlabels: string[] = [];
  // With a screen share, the camera grid plays as usual and the presentation layout covers it
  // only while someone shares. Each camera is split to feed both layouts.
  const presenting = screens.length > 0;
  const gridOut = presenting ? 'grid' : 'vout';
  if (presenting) {
    const pres = videos.map((v, i) => ({ ...v, src: `cp${i}` }));
    videos.forEach((v, i) => chains.push(`[${v.index}:v]fps=${ROOM_FPS},split=2[cg${i}][cp${i}]`));
    videos = videos.map((v, i) => ({ ...v, src: `cg${i}` }));
    const p = buildPresentationFilter(screens, pres, roomMs);
    chains.push(...p.chains);
    if (p.labels.length === 1) {
      chains.push(`[${p.labels[0]}]pad=${MAX_W}:${MAX_H}:(ow-iw)/2:0:color=black[pres]`);
    } else {
      chains.push(
        `[${p.labels.join('][')}]xstack=inputs=${p.labels.length}:layout=${p.layout.join('|')}:fill=black:shortest=0,` +
          `pad=${MAX_W}:${MAX_H}:0:0:color=black[pres]`,
      );
    }
    const windows = screens
      .map((s) => `between(t,${sec(s.offsetMs)},${sec(s.offsetMs + s.durationMs)})`)
      .join('+');
    if (videos.length) {
      chains.push(`[grid][pres]overlay=0:0:enable='${windows}':eof_action=pass[vout]`);
    } else {
      chains.push(`[pres]null[vout]`);
    }
  }
  videos.forEach((v, i) => {
    const label = videos.length === 1 ? gridOut : `v${i}`;
    vlabels.push(label);
    const tail = Math.max(0, roomMs - v.offsetMs - v.durationMs);
    // Lower the frame rate first so every later filter handles half the frames.
    // Cover-crop matches the room page (object-fit: cover) inside a 16:9 cell.
    chains.push(
      `${videoIn(v)}fps=${ROOM_FPS},scale=${shape.cellW}:${shape.cellH}:force_original_aspect_ratio=increase,` +
        `crop=${shape.cellW}:${shape.cellH},setsar=1,setpts=PTS-STARTPTS,format=yuv420p,` +
        `tpad=start_duration=${sec(v.offsetMs)}:stop_duration=${sec(tail)}:start_mode=add:stop_mode=add:color=black[${label}]`,
    );
  });
  if (videos.length > 1) {
    const layout = videos
      .map((_, i) => {
        const col = i % shape.cols;
        const row = Math.floor(i / shape.cols);
        return `${col * shape.cellW}_${row * shape.cellH}`;
      })
      .join('|');
    chains.push(`[${vlabels.join('][')}]xstack=inputs=${videos.length}:layout=${layout}:fill=black:shortest=0[${gridOut}]`);
  }

  const alabels: string[] = [];
  audios.forEach((a, i) => {
    const label = audios.length === 1 ? 'aout' : `a${i}`;
    alabels.push(label);
    chains.push(
      `[${a.index}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
        `adelay=${a.offsetMs}:all=1,apad=whole_dur=${sec(roomMs)}[${label}]`,
    );
  });
  if (audios.length > 1) {
    chains.push(
      `[${alabels.join('][')}]amix=inputs=${audios.length}:duration=longest:dropout_transition=0:normalize=0,` +
        `volume=${(1 / Math.sqrt(audios.length)).toFixed(4)}[aout]`,
    );
  }
  return chains.join(';');
}

/**
 * Stage 1: one WebM per participant by stream copy. Writes the manifest before deleting the
 * raw copy-out, so a crash in between just repeats this step on the next start.
 */
export async function finalizeRoom(input: FinalizeInput): Promise<Manifest> {
  const usable: RecordedTrack[] = [];
  for (const t of input.tracks) {
    if (await nonEmpty(t.path)) usable.push(t);
  }
  const base: Omit<Manifest, 'files' | 'errors' | 'status'> = {
    version: 1,
    roomId: input.roomId,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    codec: input.codec,
    participants: input.roster,
  };

  const files: ManifestFile[] = [];
  const errors: string[] = [];
  const copied: RecordedTrack[] = [];
  const pieces = groupTracks(usable);
  const screens = usable.filter((t) => t.kind === 'screen').sort((a, b) => a.startedAtMs - b.startedAtMs);
  const starts = [...pieces.map(pieceStart), ...screens.map((s) => s.startedAtMs)];
  const t0 = starts.length ? Math.min(...starts) : 0;
  const used = new Set<string>();
  for (const piece of pieces) {
    const name = personFileName(input.roster[piece.participantId]?.name, piece.participantId, used);
    const start = pieceStart(piece);
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    const maps: string[] = [];
    let index = 0;
    // Audio and video began at different moments; shift each so they line up in the file.
    if (piece.video) {
      args.push('-itsoffset', sec(piece.video.startedAtMs - start), '-i', piece.video.path);
      maps.push('-map', `${index++}:v`);
    }
    if (piece.audio) {
      args.push('-itsoffset', sec(piece.audio.startedAtMs - start), '-i', piece.audio.path);
      maps.push('-map', `${index++}:a`);
    }
    args.push(...maps, '-c', 'copy', path.join(input.dir, name));
    try {
      await spawnFfmpeg(input.ffmpegPath, args, 10).done;
      const file = await describe(input.dir, name, piece.participantId, 'person');
      files.push({ ...file, offsetMs: start - t0, hasVideo: Boolean(piece.video), hasAudio: Boolean(piece.audio) });
      copied.push(...[piece.video, piece.audio].filter((t): t is RecordedTrack => Boolean(t)));
    } catch (err) {
      errors.push(`${piece.participantId}: ${(err as Error).message}`);
    }
  }
  for (const screen of screens) {
    const name = personFileName(`${input.roster[screen.participantId]?.name ?? screen.participantId} screen`, screen.participantId, used);
    try {
      await spawnFfmpeg(
        input.ffmpegPath,
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', screen.path, '-map', '0:v', '-c', 'copy', path.join(input.dir, name)],
        10,
      ).done;
      const file = await describe(input.dir, name, screen.participantId, 'screen');
      files.push({ ...file, offsetMs: screen.startedAtMs - t0, hasVideo: true, hasAudio: false });
      copied.push(screen);
    } catch (err) {
      errors.push(`${screen.participantId} screen: ${(err as Error).message}`);
    }
  }
  if (pieces.length > 0 && files.length === 0) {
    // Nothing usable yet: keep the copy-out and write no manifest, so the next start retries.
    throw new Error(`could not copy any track: ${errors.join('; ')}`);
  }

  const status = input.compose && files.length > 0 ? 'processing' : 'ready';
  const manifest: Manifest = { ...base, status, files, errors };
  if (input.ai && files.some((f) => f.hasAudio)) {
    manifest.ai = { transcript: 'pending', notes: input.ai.notes ? 'pending' : 'off', errors: [] };
  }
  await writeManifest(input.dir, manifest);
  // Copied and empty tracks go. Tracks whose copy failed stay on disk for inspection.
  const copiedPaths = new Set(copied.map((t) => t.path));
  const failed = new Set(errors.length ? pieces.map((p) => p.participantId) : []);
  for (const f of files) failed.delete(f.participantId);
  await Promise.all(
    input.tracks
      .filter((t) => copiedPaths.has(t.path) || !failed.has(t.participantId))
      .map((t) => rm(t.path, { force: true })),
  );
  return manifest;
}

export interface ComposeJob {
  dir: string;
  done: Promise<Manifest>;
  /** SIGSTOP / SIGCONT: the encode keeps its memory but takes no CPU while paused. */
  pause(): void;
  resume(): void;
  readonly paused: boolean;
  /** Stops the encode and leaves the manifest at "processing", so it runs again later. */
  cancel(): void;
}

let libvpxCheck: Promise<boolean> | null = null;

/**
 * Whether this ffmpeg can decode VP9 with libvpx. Cameras send VP9 in three spatial layers, and
 * browsers mark every layer as shown: ffmpeg's own decoder then outputs three sizes per frame,
 * which the encoder refuses. libvpx, like a browser, outputs only the last (largest) one.
 */
function hasLibvpx(ffmpegPath: string): Promise<boolean> {
  libvpxCheck ??= new Promise((resolve) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-decoders'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    p.on('error', () => resolve(false));
    p.on('exit', () => resolve(/\blibvpx-vp9\b/.test(out)));
  });
  return libvpxCheck;
}

/**
 * Stage 2: build room.mp4 from the person files. One thread, lowest priority, 720p at 15 fps,
 * H.264 veryfast. On failure the person files remain the result and the error is recorded.
 */
export function composeRoom(dir: string, ffmpegPath: string): ComposeJob {
  let run: FfmpegRun | null = null;
  let paused = false;
  let cancelled = false;
  const out = path.join(dir, ROOM_FILE_NAME);

  const done = (async (): Promise<Manifest> => {
    const manifest = await readManifest(dir);
    if (!manifest) throw new Error(`no manifest in ${dir}`);
    const people = manifest.files.filter((f) => f.kind === 'person' || f.kind === 'screen');
    const durations = await Promise.all(people.map((f) => probeDurationMs(ffmpegPath, path.join(dir, f.name))));

    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    const videos: TimedInput[] = [];
    const audios: TimedInput[] = [];
    const screens: TimedInput[] = [];
    const vp9Decoder = manifest.codec === 'vp9' && (await hasLibvpx(ffmpegPath)) ? ['-c:v', 'libvpx-vp9'] : [];
    people.forEach((f, index) => {
      // One decoder thread per input: ten multi-threaded decoders would take every core.
      args.push('-threads', '1', ...(f.hasVideo !== false ? vp9Decoder : []), '-i', path.join(dir, f.name));
      const timed = { index, offsetMs: f.offsetMs ?? 0, durationMs: durations[index] ?? 0 };
      if (f.kind === 'screen') screens.push(timed);
      else if (f.hasVideo) videos.push(timed);
      if (f.hasAudio) audios.push(timed);
    });
    let roomMs = 0;
    for (const item of [...videos, ...audios, ...screens]) roomMs = Math.max(roomMs, item.offsetMs + item.durationMs);
    if (roomMs <= 0) roomMs = Math.max(1000, manifest.endedAt - manifest.startedAt);

    const shape = gridShape(videos.length);
    args.push('-filter_complex', buildFilter(videos, audios, shape, roomMs, screens), '-filter_complex_threads', '1');
    if (videos.length || screens.length) {
      args.push('-map', '[vout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-threads', '1');
      args.push('-pix_fmt', 'yuv420p', '-r', String(ROOM_FPS));
    }
    if (audios.length) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '96k');
    args.push('-movflags', '+faststart', out);

    try {
      run = spawnFfmpeg(ffmpegPath, args, 19);
      if (paused) run.proc.kill('SIGSTOP');
      await run.done;
      if (!(await nonEmpty(out))) throw new Error('ffmpeg wrote an empty room file');
    } catch (err) {
      await rm(out, { force: true });
      if (cancelled) throw new Error('compose cancelled');
      return updateManifest(dir, (m) => ({
        ...m,
        status: 'ready',
        errors: [...m.errors, `room file: ${(err as Error).message}`],
      }));
    }
    const anyVideo = videos.length > 0 || screens.length > 0;
    const kind: ManifestFile['kind'] = anyVideo && audios.length ? 'av' : anyVideo ? 'video' : 'audio';
    const room = await describe(dir, ROOM_FILE_NAME, '', kind);
    return updateManifest(dir, (m) => ({
      ...m,
      status: 'ready',
      files: [room, ...m.files.filter((f) => f.name !== ROOM_FILE_NAME)],
    }));
  })();

  return {
    dir,
    done,
    get paused() {
      return paused;
    },
    pause() {
      if (paused) return;
      paused = true;
      run?.proc.kill('SIGSTOP');
    },
    resume() {
      if (!paused) return;
      paused = false;
      run?.proc.kill('SIGCONT');
    },
    cancel() {
      cancelled = true;
      if (paused) run?.proc.kill('SIGCONT');
      run?.proc.kill('SIGTERM');
    },
  };
}

async function ivfCodec(file: string): Promise<VideoCodec> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(12);
    await fh.read(buf, 0, 12, 0);
    return buf.toString('latin1', 8, 12) === 'VP80' ? 'vp8' : 'vp9';
  } finally {
    await fh.close();
  }
}

const ROOM_FILE = /^room\.(mp4|webm)$/;

/**
 * Finalizes recording directories left without a manifest (server crash or worker exit).
 * Raw IVF/Ogg are streamable, so everything written before the crash is recoverable.
 * Directories left at "processing" need nothing here: the compose queue picks them up.
 * Must run before workers start so no live room is touched.
 */
export async function recoverIncompleteRooms(
  recordingsDir: string,
  ffmpegPath: string,
  compose: boolean,
  ai: { notes: boolean } | null,
): Promise<number> {
  let entries;
  try {
    entries = await readdir(recordingsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let recovered = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(recordingsDir, entry.name);
    if (await readManifest(dir)) continue;
    const names = await readdir(dir);
    const tracks: RecordedTrack[] = [];
    let codec: VideoCodec = 'vp9';
    let startedAt = Infinity;
    let endedAt = 0;
    for (const name of names) {
      const m = /^(.+?)-(audio|video|screen)(?:-\d+)?\.(ogg|ivf)$/.exec(name);
      if (!m) continue;
      const file = path.join(dir, name);
      const info = await stat(file);
      const kind = m[2] as 'audio' | 'video' | 'screen';
      if (kind !== 'audio') codec = await ivfCodec(file);
      startedAt = Math.min(startedAt, info.birthtimeMs || info.mtimeMs);
      endedAt = Math.max(endedAt, info.mtimeMs);
      tracks.push({
        participantId: m[1]!,
        kind,
        path: file,
        codec: kind === 'audio' ? 'opus' : codec,
        // Exact start times died with the worker; birth time is the closest record.
        startedAtMs: info.birthtimeMs || info.mtimeMs,
      });
    }
    const roomId = entry.name.replace(/-\d+$/, '');
    if (tracks.length === 0) {
      const roomName = names.find((name) => ROOM_FILE.test(name));
      if (!roomName) {
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      // An older single-stage compose finished but the manifest write did not.
      const info = await stat(path.join(dir, roomName));
      const file = await describe(dir, roomName, '', 'av');
      await writeManifest(dir, {
        version: 1,
        roomId,
        startedAt: info.birthtimeMs || info.mtimeMs,
        endedAt: info.mtimeMs,
        codec: roomName.endsWith('.webm') ? 'vp8' : 'vp9',
        status: 'ready',
        participants: {},
        files: [file],
        errors: [],
      });
      recovered++;
      continue;
    }
    try {
      await finalizeRoom({
        roomId,
        dir,
        tracks,
        roster: {},
        startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
        endedAt: endedAt || Date.now(),
        codec,
        ffmpegPath,
        compose,
        ai,
      });
      recovered++;
    } catch (err) {
      // Copy-out stays on disk with no manifest, so a later start can try again.
      console.error(`[egress] could not finalize ${entry.name}: ${(err as Error).message}`);
    }
  }
  return recovered;
}
