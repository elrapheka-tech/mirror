// SPDX-License-Identifier: Apache-2.0
// Recordings for the web client: list, detail, file streaming, and delete.
//
// Each finished session is a folder in RECORDINGS_DIR with a manifest.json, so the manifests
// are the index. Members see the recordings of meetings they were in (matched by the account
// id on their meeting token); admins see all of them. Files are served only if the manifest
// lists them, with byte ranges so the browser can seek in a video.
import { createReadStream } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';

import { readManifest, updateManifest, type Manifest, type ManifestFile } from '@mirror/egress';

import type { PublicUser } from './accounts.ts';

const DIR_NAME = /^[A-Za-z0-9_-]{1,80}$/;
const ROOM_KINDS = new Set<ManifestFile['kind']>(['av', 'audio', 'video']);

export interface RecordingSummary {
  id: string;
  roomId: string;
  startedAt: number;
  endedAt: number;
  people: string[];
  status: Manifest['status'];
  /** The combined room file, once built. */
  roomFile: { name: string; kind: ManifestFile['kind']; bytes: number } | null;
  transcript: 'pending' | 'ready' | 'failed' | 'off';
  notes: 'pending' | 'ready' | 'failed' | 'off';
  bytes: number;
}

export class RecordingAccessError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function canSee(manifest: Manifest, user: PublicUser): boolean {
  if (user.role === 'admin') return true;
  return Object.values(manifest.participants).some((p) => p.identity === user.id);
}

function summarize(id: string, m: Manifest): RecordingSummary {
  const room = m.files.find((f) => ROOM_KINDS.has(f.kind));
  return {
    id,
    roomId: m.roomId,
    startedAt: m.startedAt,
    endedAt: m.endedAt,
    people: [...new Set(Object.values(m.participants).map((p) => p.name))],
    status: m.status,
    roomFile: room ? { name: room.name, kind: room.kind, bytes: room.bytes } : null,
    transcript: m.ai?.transcript ?? 'off',
    notes: m.ai?.notes ?? 'off',
    bytes: m.files.reduce((sum, f) => sum + f.bytes, 0),
  };
}

/** The manifest of one recording, if it exists and the user may see it. */
async function open(root: string, id: string, user: PublicUser): Promise<{ dir: string; manifest: Manifest }> {
  if (!DIR_NAME.test(id)) throw new RecordingAccessError('No such recording.', 404);
  const dir = path.join(root, id);
  const manifest = await readManifest(dir);
  // A recording someone may not see answers like a missing one, so ids reveal nothing.
  if (!manifest || !canSee(manifest, user)) throw new RecordingAccessError('No such recording.', 404);
  return { dir, manifest };
}

export async function listRecordings(root: string, user: PublicUser): Promise<RecordingSummary[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: RecordingSummary[] = [];
  await Promise.all(
    entries.map(async (e) => {
      if (!e.isDirectory() || !DIR_NAME.test(e.name)) return;
      // Folders without a manifest are sessions still recording.
      const manifest = await readManifest(path.join(root, e.name));
      if (manifest && canSee(manifest, user)) out.push(summarize(e.name, manifest));
    }),
  );
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

export async function recordingDetail(root: string, id: string, user: PublicUser) {
  const { dir, manifest } = await open(root, id, user);
  const read = async (name: string) =>
    manifest.files.some((f) => f.name === name) ? readFile(path.join(dir, name), 'utf8').catch(() => null) : null;
  const [transcriptJson, notes] = await Promise.all([read('transcript.json'), read('notes.md')]);
  let transcript: { start: number; end: number; speaker: string; text: string }[] | null = null;
  if (transcriptJson) {
    try {
      const parsed = JSON.parse(transcriptJson) as { lines?: { start: number; end: number; speaker: string; text: string }[] };
      transcript = (parsed.lines ?? []).map(({ start, end, speaker, text }) => ({ start, end, speaker, text }));
    } catch {
      transcript = null;
    }
  }
  const people = Object.entries(manifest.participants).map(([participantId, p]) => {
    const file = manifest.files.find((f) => f.kind === 'person' && f.participantId === participantId);
    return {
      name: p.name,
      guest: p.identity.startsWith('guest-'),
      file: file ? { name: file.name, bytes: file.bytes, hasVideo: file.hasVideo !== false, offsetMs: file.offsetMs ?? 0 } : null,
    };
  });
  return {
    ...summarize(id, manifest),
    people,
    files: manifest.files
      .filter((f) => f.kind !== 'raw')
      .map(({ name, kind, bytes, participantId, offsetMs }) => ({
        name,
        kind,
        bytes,
        offsetMs: offsetMs ?? 0,
        // Screen shares are labelled with the presenter's name.
        by: kind === 'screen' ? (manifest.participants[participantId]?.name ?? '') : undefined,
      })),
    transcriptLines: transcript,
    notes,
    errors: [...manifest.errors, ...(manifest.ai?.errors ?? [])],
  };
}

const TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
};

/** Streams one listed file, honoring a single byte range so video can seek. */
export async function serveRecordingFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  root: string,
  id: string,
  name: string,
  user: PublicUser,
  download: boolean,
): Promise<void> {
  const { dir, manifest } = await open(root, id, user);
  const listed = manifest.files.find((f) => f.name === name && f.kind !== 'raw');
  if (!listed) throw new RecordingAccessError('No such file.', 404);
  const file = path.join(dir, listed.name);
  const size = (await stat(file).catch(() => null))?.size;
  if (size === undefined) throw new RecordingAccessError('This file is no longer on the server.', 410);

  const headers: Record<string, string> = {
    'content-type': TYPES[path.extname(name)] ?? 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
  };
  if (download) {
    const base = `${manifest.roomId}-${new Date(manifest.startedAt).toISOString().slice(0, 10)}-${name}`.replace(/[^\w.-]/g, '_');
    headers['content-disposition'] = `attachment; filename="${base}"`;
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(end, size - 1);
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
      return;
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) });
    if (req.method === 'HEAD') return void res.end();
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'content-length': String(size) });
  if (req.method === 'HEAD') return void res.end();
  createReadStream(file).pipe(res);
}

/**
 * Queues the AI steps a recording is missing: a transcript (when it has none, or it failed) and
 * notes (when a notes provider is set). Used for recordings made before AI was turned on.
 */
export async function requestTranscript(
  root: string,
  id: string,
  user: PublicUser,
  ai: { transcribe: boolean; notes: boolean },
): Promise<Manifest> {
  const { dir, manifest } = await open(root, id, user);
  if (!ai.transcribe) {
    throw new RecordingAccessError('Transcription is off on this server. An admin can turn it on under Settings > Server.', 409);
  }
  if (manifest.status === 'uploading' || manifest.status === 'uploaded') {
    throw new RecordingAccessError('This recording was moved to storage and is no longer on the server.', 410);
  }
  if (!manifest.files.some((f) => f.kind === 'person' && f.hasAudio !== false)) {
    throw new RecordingAccessError('This recording has no audio to transcribe.', 409);
  }
  const current = manifest.ai;
  const transcript = current?.transcript === 'ready' ? 'ready' : 'pending';
  const notes = ai.notes ? (current?.notes === 'ready' ? 'ready' : 'pending') : (current?.notes ?? 'off');
  if (transcript === 'ready' && notes !== 'pending') {
    throw new RecordingAccessError('This recording already has a transcript.', 409);
  }
  if (current?.transcript === 'pending' || (current?.notes === 'pending' && transcript === 'ready')) {
    throw new RecordingAccessError('This recording is already being transcribed.', 409);
  }
  return updateManifest(dir, (m) => ({
    ...m,
    // Earlier AI errors are cleared so the page shows only what happens on this try.
    ai: { transcript, notes, provider: m.ai?.provider, errors: [] },
  }));
}

/** Deletes a recording. Refused while its room file or transcript is still being made. */
export async function deleteRecording(root: string, id: string, user: PublicUser): Promise<void> {
  if (user.role !== 'admin') throw new RecordingAccessError('Only admins can delete recordings.', 403);
  const { dir, manifest } = await open(root, id, user);
  if (manifest.status === 'processing' || manifest.status === 'uploading' || manifest.ai?.transcript === 'pending' || manifest.ai?.notes === 'pending') {
    throw new RecordingAccessError('This recording is still being processed. Try again when it is done.', 409);
  }
  await rm(dir, { recursive: true, force: true });
}
