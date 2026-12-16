// SPDX-License-Identifier: Apache-2.0
// Signaling server: HTTP API, WebSocket signaling, static web client, worker supervision.
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';

import { WebSocketServer, type WebSocket } from 'ws';

import type { ClientMessage, ServerMessage, WorkerStats } from '@mirror/protocol';
import {
  createS3Uploader,
  freeBytes,
  recoverIncompleteRooms,
  runCleanup,
  startCleanupScheduler,
  startComposeQueue,
  startTranscribeQueue,
  transcribe,
  writeNotes,
  NOTES_PROVIDERS,
  KEYLESS_PROVIDERS,
  needsWav,
  TRANSCRIBE_PROVIDERS,
  type ComposeQueue,
  type TranscribeQueue,
} from '@mirror/egress';

import { loadConfig } from './config.ts';
import { ROOM_NAME, signToken, verifyToken } from './jwt.ts';
import { JoinError, RoomManager } from './rooms.ts';
import { SettingsStore, type SettingsPatch } from './settings.ts';
import { WorkerPool } from './workers.ts';

const config = loadConfig();
function envProvider<T extends { provider: string; apiKey: string; baseUrl?: string }>(
  name: string,
  p: T | null,
  allowed: readonly string[],
) {
  if (!p) return null;
  if (!allowed.includes(p.provider)) {
    console.warn(`[signaling] ignoring ${name}_PROVIDER="${p.provider}"; use one of ${allowed.join(', ')}`);
    return null;
  }
  if (KEYLESS_PROVIDERS.includes(p.provider)) {
    if (!p.baseUrl) {
      console.warn(`[signaling] ignoring ${name}_PROVIDER: ${name}_BASE_URL is not set`);
      return null;
    }
  } else if (!p.apiKey) {
    console.warn(`[signaling] ignoring ${name}_PROVIDER: ${name}_API_KEY is not set`);
    return null;
  }
  return p;
}
const settings = new SettingsStore(config.settingsFile, {
  recordingEnabled: config.recordingEnabled,
  ai: {
    transcribe: envProvider('TRANSCRIBE', config.aiDefaults.transcribe, TRANSCRIBE_PROVIDERS),
    notes: envProvider('NOTES', config.aiDefaults.notes, NOTES_PROVIDERS),
  },
});
const pool = new WorkerPool(config);
const rooms = new RoomManager(config, pool, settings);
let composeQueue: ComposeQueue | null = null;
let transcribeQueue: TranscribeQueue | null = null;

/** Sends a tiny request with the saved settings, so an admin learns at once whether a key works. */
async function testAi(kind: 'transcribe' | 'notes'): Promise<string> {
  const ai = settings.resolvedAi();
  if (kind === 'notes') {
    if (!ai.notes) {
      const saved = settings.get().ai.notes;
      throw new Error(saved ? 'turn on transcription first; notes are written from it' : 'meeting notes are off');
    }
    const notes = await writeNotes(ai.notes, '[00:00:01] Ama: This is a connection test. Please reply with a one-line summary.');
    if (!notes) throw new Error(`${ai.notes.provider} answered with no text`);
    return `${ai.notes.provider}/${ai.notes.model} answered`;
  }
  if (!ai.transcribe) throw new Error('transcription is off');
  // Two seconds of tone, generated locally: enough to prove the key, model, and upload work.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mirror-ai-test-'));
  try {
    const wav = needsWav(ai.transcribe.provider);
    const name = wav ? 'test.wav' : 'test.ogg';
    const file = path.join(dir, name);
    const codec = wav ? ['-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le'] : ['-c:a', 'libopus'];
    await new Promise<void>((resolve, reject) => {
      const p = spawn(config.egress.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', ...codec, '-y', file]);
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}`))));
    });
    await transcribe(ai.transcribe, { data: await readFile(file), name, mime: wav ? 'audio/wav' : 'audio/ogg', durationSec: 2 });
    return `${ai.transcribe.provider}/${ai.transcribe.model} accepted the audio`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface WorkerSample {
  stats: WorkerStats;
  at: number;
  txMbps: number;
  rxMbps: number;
  txPps: number;
}
const samples = new Map<number, WorkerSample>();

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function authorized(req: http.IncomingMessage): boolean {
  if (!config.apiKey) return true;
  return req.headers.authorization === `Bearer ${config.apiKey}`;
}

function adminAuthorized(req: http.IncomingMessage): boolean {
  if (config.adminApiKey) {
    const given = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${config.adminApiKey}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
  const ip = req.socket.remoteAddress ?? '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (!parsed || typeof parsed !== 'object') throw new Error('expected a JSON object');
  return parsed as Record<string, unknown>;
}

function currentTxMbps(): number {
  let total = 0;
  for (const s of samples.values()) total += s.txMbps;
  return total;
}

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const aliases: Record<string, string> = { '/': '/index.html', '/admin': '/admin.html' };
  // App pages (/settings, /<meeting-code>) are routed in the browser; files always have an extension.
  const page = ROOM_NAME.test(url.pathname.slice(1));
  const rel = aliases[url.pathname] ?? (page ? '/index.html' : decodeURIComponent(url.pathname));
  const file = path.normalize(path.join(config.publicDir, rel));
  if (!file.startsWith(config.publicDir + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404).end('not found');
  }
}

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const live = pool.workers.filter((w) => w.alive).length;
      sendJson(res, live > 0 ? 200 : 503, { ok: live > 0, workers: live });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/config') {
      sendJson(res, 200, { iceServers: config.iceServers, tokenRequiresApiKey: Boolean(config.apiKey) });
      return;
    }
    const presence = /^\/rooms\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && presence) {
      if (!authorized(req)) return sendJson(res, 401, { error: 'missing or wrong API key' });
      const roomId = decodeURIComponent(presence[1]!);
      if (!ROOM_NAME.test(roomId)) return sendJson(res, 400, { error: 'room must match [A-Za-z0-9_-]{1,48}' });
      return sendJson(res, 200, rooms.presence(roomId) ?? { count: 0, names: [], recording: false });
    }
    if (req.method === 'POST' && url.pathname === '/tokens') {
      if (!authorized(req)) return sendJson(res, 401, { error: 'missing or wrong API key' });
      const body = await readJson(req);
      const room = String(body.room ?? '');
      const identity = String(body.identity ?? '').slice(0, 128);
      if (!ROOM_NAME.test(room)) {
        return sendJson(res, 400, { error: 'room must match [A-Za-z0-9_-]{1,48}' });
      }
      if (!identity) return sendJson(res, 400, { error: 'identity is required' });
      const ttl = Math.min(Math.max(Number(body.ttlSec) || 3600, 60), 24 * 3600);
      const token = signToken(
        {
          sub: identity,
          name: String(body.name ?? identity).slice(0, 64),
          room,
          canPublish: body.canPublish !== false,
          canSubscribe: body.canSubscribe !== false,
        },
        config.jwtSecret,
        ttl,
      );
      return sendJson(res, 200, { token });
    }
    if (req.method === 'GET' && url.pathname === '/stats') {
      if (!authorized(req)) return sendJson(res, 401, { error: 'missing or wrong API key' });
      const [free, compose, ai] = await Promise.all([
        freeBytes(config.egress.recordingsDir).catch(() => null),
        composeQueue?.status(),
        transcribeQueue?.status(),
      ]);
      return sendJson(res, 200, {
        transcriptsPending: ai?.pending ?? 0,
        recordingsProcessing: compose?.pending ?? 0,
        composeMode: config.egress.composeMode,
        ...rooms.summary(),
        measuredTxMbps: Math.round(currentTxMbps() * 10) / 10,
        recordingsFreeGb: free === null ? null : Math.round(free / 1e8) / 10,
        workers: pool.workers.map((w) => ({
          index: w.index,
          port: w.port,
          alive: w.alive,
          ...samples.get(w.index),
        })),
      });
    }
    if (url.pathname === '/admin/settings') {
      if (!adminAuthorized(req)) {
        return sendJson(res, 401, {
          error: config.adminApiKey
            ? 'missing or wrong admin key'
            : 'ADMIN_API_KEY is not set; admin settings are only reachable from localhost',
        });
      }
      if (req.method === 'GET') {
        return sendJson(res, 200, { settings: settings.public(), status: rooms.summary() });
      }
      if (req.method === 'PUT' || req.method === 'PATCH') {
        const body = await readJson(req);
        await settings.update({
          recordingEnabled: body.recordingEnabled as boolean | undefined,
          ai: body.ai as SettingsPatch['ai'],
        });
        // Logged without keys.
        console.log(`[signaling] admin updated settings: ${JSON.stringify(settings.public())}`);
        transcribeQueue?.kick();
        return sendJson(res, 200, { settings: settings.public(), status: rooms.summary() });
      }
      res.writeHead(405).end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/admin/ai/test') {
      if (!adminAuthorized(req)) return sendJson(res, 401, { error: 'missing or wrong admin key' });
      const body = await readJson(req);
      const kind = body.kind === 'notes' ? 'notes' : 'transcribe';
      try {
        return sendJson(res, 200, { ok: true, detail: await testAi(kind) });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err as Error).message });
      }
    }
    if (req.method === 'GET') return serveStatic(req, res);
    res.writeHead(405).end();
  } catch (err) {
    sendJson(res, 400, { error: (err as Error).message });
  }
}

function handleSocket(ws: WebSocket): void {
  let participantId: string | null = null;
  let joining = false;
  const send = (msg: ServerMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const joinTimer = setTimeout(() => {
    if (!participantId) ws.close(4000, 'join timeout');
  }, 15000);

  ws.on('message', async (data) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(data.toString()) as ClientMessage;
    } catch {
      return send({ type: 'error', code: 'bad_request', message: 'invalid JSON' });
    }
    if (msg.type === 'join') {
      if (participantId || joining) return;
      joining = true;
      try {
        let claims;
        try {
          claims = verifyToken(String(msg.token), config.jwtSecret);
        } catch (err) {
          throw new JoinError('bad_token', (err as Error).message);
        }
        if (!claims.canSubscribe && !claims.canPublish) {
          throw new JoinError('bad_token', 'token grants neither publish nor subscribe');
        }
        participantId = await rooms.join({ send, close: () => ws.close(1000) }, claims, String(msg.sdp));
        clearTimeout(joinTimer);
        if (ws.readyState !== ws.OPEN) await rooms.leave(participantId);
      } catch (err) {
        const code = err instanceof JoinError ? err.code : 'internal';
        send({ type: 'error', code, message: (err as Error).message });
        ws.close(4001, code);
      } finally {
        joining = false;
      }
      return;
    }
    if (!participantId) return;
    if (msg.type === 'prefs') {
      await rooms.setPrefs(participantId, Array.isArray(msg.pins) ? msg.pins : [], Number(msg.page), Boolean(msg.hidden));
    } else if (msg.type === 'camera') {
      rooms.setCamera(participantId, msg.on === true);
    } else if (msg.type === 'mic') {
      rooms.setMic(participantId, msg.on === true);
    } else if (msg.type === 'hand') {
      rooms.setHand(participantId, msg.raised === true);
    } else if (msg.type === 'react') {
      rooms.react(participantId, String(msg.emoji ?? ''));
    } else if (msg.type === 'chat') {
      rooms.chat(participantId, String(msg.text ?? ''));
    } else if (msg.type === 'record') {
      await rooms.setRecording(participantId, msg.on === true);
    } else if (msg.type === 'leave') {
      const id = participantId;
      participantId = null;
      await rooms.leave(id);
      ws.close(1000);
    }
  });

  ws.on('close', () => {
    clearTimeout(joinTimer);
    if (participantId) void rooms.leave(participantId);
    participantId = null;
  });
}

async function pollStats(): Promise<void> {
  for (const w of pool.workers) {
    if (!w.alive) continue;
    try {
      const stats = await w.request('getStats', {});
      const now = Date.now();
      const prev = samples.get(w.index);
      const dt = prev ? (now - prev.at) / 1000 : 0;
      samples.set(w.index, {
        stats,
        at: now,
        txMbps: prev && dt > 0 ? ((stats.txBytes - prev.stats.txBytes) * 8) / 1e6 / dt : 0,
        rxMbps: prev && dt > 0 ? ((stats.rxBytes - prev.stats.rxBytes) * 8) / 1e6 / dt : 0,
        txPps: prev && dt > 0 ? (stats.txPackets - prev.stats.txPackets) / dt : 0,
      });
    } catch {
      /* worker restarting */
    }
  }
}

async function main(): Promise<void> {
  if (config.jwtSecretIsDefault) {
    console.warn('[signaling] JWT_SECRET is not set; using an insecure development secret');
  }
  if (!config.apiKey) {
    console.warn('[signaling] API_KEY is not set; anyone can mint tokens (fine for local development)');
  }

  if (!config.adminApiKey) {
    console.warn('[signaling] ADMIN_API_KEY is not set; /admin is only reachable from localhost');
  }
  await settings.load();
  console.log(`[signaling] recording ${settings.get().recordingEnabled ? 'allowed' : 'turned off'}; participants start it`);

  await mkdir(config.egress.recordingsDir, { recursive: true });
  const startAi = settings.resolvedAi();
  const recovered = await recoverIncompleteRooms(
    config.egress.recordingsDir,
    config.egress.ffmpegPath,
    config.egress.composeMode !== 'off',
    startAi.transcribe ? { notes: Boolean(startAi.notes) } : null,
  );
  if (recovered > 0) console.log(`[signaling] recovered ${recovered} interrupted recording(s)`);

  await pool.start();
  console.log(
    `[signaling] ${pool.workers.length} media worker(s) on UDP ${config.mediaPortBase}-${config.mediaPortBase + pool.workers.length - 1}, announced as ${config.announcedIp}`,
  );

  const egress = config.egress;
  composeQueue = startComposeQueue({
    dir: egress.recordingsDir,
    ffmpegPath: egress.ffmpegPath,
    mode: egress.composeMode,
    nightStart: egress.composeNightStart,
    nightHours: egress.composeNightHours,
    liveRooms: () => rooms.summary().rooms,
  });
  transcribeQueue = startTranscribeQueue({
    dir: egress.recordingsDir,
    ffmpegPath: egress.ffmpegPath,
    ai: () => settings.resolvedAi(),
  });
  rooms.onActivity = () => {
    composeQueue?.kick();
    transcribeQueue?.kick();
  };
  if (startAi.transcribe) {
    console.log(
      `[signaling] recordings are transcribed with ${startAi.transcribe.provider}/${startAi.transcribe.model}` +
        (startAi.notes ? `; notes by ${startAi.notes.provider}/${startAi.notes.model}` : ''),
    );
  }
  const when = {
    idle: 'while no meeting is live',
    night: `between ${egress.composeNightStart} and ${egress.composeNightHours}h later`,
    immediate: 'as soon as a recording stops',
    off: 'never (person files only)',
  }[egress.composeMode];
  console.log(`[signaling] room files are built ${when}`);

  const server = http.createServer((req, res) => void handleHttp(req, res));
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
  wss.on('connection', handleSocket);
  server.listen(config.port, config.host, () => {
    console.log(`[signaling] listening on http://${config.host}:${config.port}`);
  });

  const statsTimer = setInterval(() => void pollStats(), 5000);

  let scheduler: { stop(): void } | null = null;
  const s3 = config.egress.s3;
  if (s3) {
    const uploader = createS3Uploader(s3);
    scheduler = startCleanupScheduler({
      dir: config.egress.recordingsDir,
      cleanupTime: config.egress.cleanupTime,
      watermarkBytes: config.egress.cleanupWatermarkBytes,
      run: () =>
        runCleanup({
          dir: config.egress.recordingsDir,
          uploader,
          prefix: s3.prefix,
          // Uploads only use what live calls leave free, capped by CLEANUP_MAX_MBPS.
          rateBps: () => {
            const spare = config.capacityMbps - currentTxMbps();
            return Math.max(1, Math.min(config.egress.cleanupMaxMbps, spare)) * 1e6;
          },
        }),
    });
    console.log(`[signaling] cleanup scheduled daily at ${config.egress.cleanupTime} and below the disk watermark`);
  } else {
    console.warn('[signaling] S3 is not configured; recordings stay in RECORDINGS_DIR until uploaded manually');
  }

  const shutdown = async () => {
    console.log('[signaling] shutting down');
    clearInterval(statsTimer);
    scheduler?.stop();
    await composeQueue?.stop();
    transcribeQueue?.stop();
    wss.close();
    server.close();
    await rooms.shutdown();
    pool.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

main().catch((err: Error) => {
  console.error(`[signaling] fatal: ${err.message}`);
  process.exit(1);
});
