// SPDX-License-Identifier: Apache-2.0
// Transcribes finished recordings and writes meeting notes, one recording at a time.
//
// Each participant's own audio is transcribed separately, so every line already knows its
// speaker; the lines are then merged in time order. Audio is cut into chunks by stream copy
// (no decoding), so the CPU cost here is negligible: the work is waiting on the provider.
// The exception is a self-hosted Whisper server, which needs 16 kHz WAV: that is decoded at
// low priority, still far cheaper than the transcription it feeds.
// Like the compose queue, pending work is found from the manifests on disk.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  CHUNK_SECONDS,
  needsWav,
  transcribe,
  writeNotes,
  type NotesProvider,
  type ProviderConfig,
  type TranscribeProvider,
} from './ai.ts';
import { describe, probeDurationMs, readManifest, spawnFfmpeg, updateManifest, type Manifest, type ManifestFile } from './finalize.ts';

export interface AiSettings {
  transcribe: ProviderConfig<TranscribeProvider> | null;
  notes: ProviderConfig<NotesProvider> | null;
}

export interface TranscribeQueueOptions {
  dir: string;
  ffmpegPath: string;
  /** Read on every job, so admin changes apply to the next recording without a restart. */
  ai: () => AiSettings;
  pollMs?: number;
}

export interface TranscribeQueue {
  kick(): void;
  status(): Promise<{ pending: number; running: string | null }>;
  stop(): void;
}

export interface TranscriptLine {
  start: number;
  end: number;
  speaker: string;
  participantId: string;
  text: string;
}

const TMP = '.ai-chunks';

function clock(sec: number, millis = false): string {
  const total = Math.max(0, sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const base = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return millis ? `${base}.${String(Math.round((total % 1) * 1000)).padStart(3, '0')}` : base;
}

export function transcriptText(lines: TranscriptLine[]): string {
  return lines.map((l) => `[${clock(l.start)}] ${l.speaker}: ${l.text}`).join('\n') + '\n';
}

function transcriptVtt(lines: TranscriptLine[]): string {
  const cues = lines.map(
    (l) => `${clock(l.start, true)} --> ${clock(Math.max(l.end, l.start + 0.5), true)}\n<v ${l.speaker.replace(/[<>]/g, '')}>${l.text}`,
  );
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

function needsWork(m: Manifest | null): boolean {
  return Boolean(m?.ai && (m.ai.transcript === 'pending' || m.ai.notes === 'pending'));
}

async function pendingDirs(root: string): Promise<string[]> {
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
    const m = await readManifest(dir);
    if (needsWork(m)) out.push({ dir, endedAt: m!.endedAt });
  }
  return out.sort((a, b) => a.endedAt - b.endedAt).map((d) => d.dir);
}

/** Cuts one person file's audio into chunks of at most CHUNK_SECONDS, by stream copy or as WAV. */
async function audioChunks(ffmpegPath: string, file: string, outDir: string, prefix: string, wav: boolean) {
  const ext = wav ? 'wav' : 'ogg';
  await spawnFfmpeg(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      file,
      '-map',
      '0:a:0',
      '-vn',
      ...(wav ? ['-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le'] : ['-c:a', 'copy']),
      '-f',
      'segment',
      '-segment_time',
      String(CHUNK_SECONDS),
      '-reset_timestamps',
      '1',
      path.join(outDir, `${prefix}-%03d.${ext}`),
    ],
    10,
  ).done;
  const names = (await readdir(outDir)).filter((n) => n.startsWith(`${prefix}-`)).sort();
  const chunks: { file: string; offsetSec: number; durationSec: number }[] = [];
  let offset = 0;
  for (const name of names) {
    const chunkFile = path.join(outDir, name);
    const durationSec = (await probeDurationMs(ffmpegPath, chunkFile)) / 1000;
    chunks.push({ file: chunkFile, offsetSec: offset, durationSec });
    offset += durationSec;
  }
  return chunks;
}

async function runTranscript(dir: string, manifest: Manifest, opts: TranscribeQueueOptions): Promise<void> {
  const cfg = opts.ai().transcribe;
  if (!cfg) throw new Error('transcription was turned off before this recording was processed');
  const tmp = path.join(dir, TMP);
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  try {
    const lines: TranscriptLine[] = [];
    const people = manifest.files.filter((f) => f.kind === 'person' && f.hasAudio);
    for (const [index, person] of people.entries()) {
      const speaker = manifest.participants[person.participantId]?.name || person.name.replace(/\.webm$/, '');
      const wav = needsWav(cfg.provider);
      const chunks = await audioChunks(opts.ffmpegPath, path.join(dir, person.name), tmp, `p${index}`, wav);
      for (const chunk of chunks) {
        if (chunk.durationSec < 0.3) continue;
        const segments = await transcribe(cfg, {
          data: await readFile(chunk.file),
          name: path.basename(chunk.file),
          mime: wav ? 'audio/wav' : 'audio/ogg',
          durationSec: chunk.durationSec,
        });
        const base = (person.offsetMs ?? 0) / 1000 + chunk.offsetSec;
        for (const seg of segments) {
          if (!seg.text) continue;
          lines.push({
            start: base + seg.start,
            end: base + seg.end,
            speaker,
            participantId: person.participantId,
            text: seg.text,
          });
        }
      }
    }
    lines.sort((a, b) => a.start - b.start || a.speaker.localeCompare(b.speaker));
    await writeFile(
      path.join(dir, 'transcript.json'),
      JSON.stringify({ version: 1, provider: cfg.provider, model: cfg.model, language: cfg.language ?? null, lines }, null, 2),
    );
    await writeFile(path.join(dir, 'transcript.txt'), transcriptText(lines));
    await writeFile(path.join(dir, 'transcript.vtt'), transcriptVtt(lines));
    const files = await Promise.all(
      ['transcript.txt', 'transcript.vtt', 'transcript.json'].map((name) => describe(dir, name, '', 'transcript')),
    );
    await updateManifest(dir, (m) => ({
      ...m,
      files: [...m.files.filter((f) => !files.some((t) => t.name === f.name)), ...files],
      ai: { ...m.ai!, transcript: 'ready', provider: `${cfg.provider}/${cfg.model}` },
    }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function runNotes(dir: string, manifest: Manifest, opts: TranscribeQueueOptions): Promise<void> {
  const cfg = opts.ai().notes;
  if (!cfg) throw new Error('meeting notes were turned off before this recording was processed');
  const transcript = await readFile(path.join(dir, 'transcript.txt'), 'utf8');
  const date = new Date(manifest.startedAt).toISOString().slice(0, 16).replace('T', ' ');
  const header = `# ${manifest.roomId}\n\n${date} UTC · ${Object.values(manifest.participants)
    .map((p) => p.name)
    .join(', ')}\n\n`;
  const body = transcript.trim()
    ? await writeNotes(cfg, `Meeting: ${manifest.roomId}\n\n${transcript}`)
    : '## Summary\n\nNobody spoke while this recording was running.';
  if (!body) throw new Error(`${cfg.provider} returned empty notes`);
  await writeFile(path.join(dir, 'notes.md'), `${header}${body}\n`);
  const file: ManifestFile = await describe(dir, 'notes.md', '', 'notes');
  await updateManifest(dir, (m) => ({
    ...m,
    files: [...m.files.filter((f) => f.name !== 'notes.md'), file],
    ai: { ...m.ai!, notes: 'ready' },
  }));
}

async function processDir(dir: string, opts: TranscribeQueueOptions): Promise<void> {
  const name = path.basename(dir);
  let manifest = await readManifest(dir);
  if (!manifest?.ai) return;
  if (manifest.ai.transcript === 'pending') {
    const started = Date.now();
    try {
      await runTranscript(dir, manifest, opts);
      console.log(`[ai] ${name}: transcript ready in ${Math.round((Date.now() - started) / 1000)}s`);
    } catch (err) {
      const message = (err as Error).message;
      console.error(`[ai] ${name}: transcription failed: ${message}`);
      await updateManifest(dir, (m) => ({
        ...m,
        ai: {
          ...m.ai!,
          transcript: 'failed',
          notes: m.ai!.notes === 'pending' ? 'failed' : m.ai!.notes,
          errors: [...m.ai!.errors, `transcript: ${message}`],
        },
      }));
      return;
    }
    manifest = await readManifest(dir);
  }
  if (manifest?.ai?.notes === 'pending' && manifest.ai.transcript === 'ready') {
    try {
      await runNotes(dir, manifest, opts);
      console.log(`[ai] ${name}: notes ready`);
    } catch (err) {
      const message = (err as Error).message;
      console.error(`[ai] ${name}: notes failed: ${message}`);
      await updateManifest(dir, (m) => ({
        ...m,
        ai: { ...m.ai!, notes: 'failed', errors: [...m.ai!.errors, `notes: ${message}`] },
      }));
    }
  }
}

export function startTranscribeQueue(opts: TranscribeQueueOptions): TranscribeQueue {
  let running: string | null = null;
  let stopped = false;
  let again = false;

  const tick = async () => {
    if (running) {
      again = true;
      return;
    }
    do {
      again = false;
      if (stopped) return;
      const [next] = await pendingDirs(opts.dir);
      if (!next) return;
      running = next;
      let progressed = true;
      try {
        await processDir(next, opts);
      } catch (err) {
        // The manifest did not move on, so retry on the next poll instead of spinning.
        progressed = false;
        console.error(`[ai] ${path.basename(next)}: ${(err as Error).message}`);
      } finally {
        running = null;
      }
      again = again || progressed;
    } while (again && !stopped);
  };

  const timer = setInterval(() => void tick(), opts.pollMs ?? 20_000);
  timer.unref();
  void tick();

  return {
    kick: () => void tick(),
    async status() {
      return { pending: (await pendingDirs(opts.dir)).length, running: running ? path.basename(running) : null };
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
