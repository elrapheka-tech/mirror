// SPDX-License-Identifier: Apache-2.0
// Signaling server: HTTP API, WebSocket signaling, static web client, worker supervision.
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

import { AccountError, AccountStore, SESSION_COOKIE, SESSION_TTL_SEC, type PublicUser } from './accounts.ts';
import { loadConfig } from './config.ts';
import { ROOM_NAME, signToken, verifyToken } from './jwt.ts';
import { JoinError, RoomManager } from './rooms.ts';
import {
  deleteRecording,
  listRecordings,
  recordingDetail,
  RecordingAccessError,
  requestTranscript,
  serveRecordingFile,
} from './recordings.ts';
import { SettingsStore, type SettingsPatch } from './settings.ts';
import { WorkerPool } from './workers.ts';

const config = loadConfig();

/**
 * Signs meeting tokens and session cookies. Without JWT_SECRET, a random secret is made once and
 * kept next to the other server data, so nobody can forge tokens with a well-known default.
 */
function signingSecret(): string {
  if (!config.jwtSecretIsDefault) return config.jwtSecret;
  try {
    const saved = readFileSync(config.secretFile, 'utf8').trim();
    if (saved.length >= 32) return saved;
  } catch {
    /* first start */
  }
  const secret = randomBytes(48).toString('base64url');
  mkdirSync(path.dirname(config.secretFile), { recursive: true });
  writeFileSync(config.secretFile, `${secret}\n`, { mode: 0o600 });
  return secret;
}
const jwtSecret = signingSecret();

/**
 * The secret TURN credentials are signed with. Without TURN_SECRET, one is made on first start
 * and kept in the data volume, where the turn container reads it: a working relay with nothing
 * to configure, and no well-known default anyone could mint credentials with.
 */
function turnSecret(): string {
  if (!config.turn) return '';
  if (config.turn.secret) return config.turn.secret;
  try {
    const saved = readFileSync(config.turn.secretFile, 'utf8').trim();
    if (saved.length >= 32) return saved;
  } catch {
    /* first start */
  }
  const secret = randomBytes(32).toString('hex');
  mkdirSync(path.dirname(config.turn.secretFile), { recursive: true });
  // Readable by the turn container's user; only containers mounting the data volume see it.
  writeFileSync(config.turn.secretFile, `${secret}\n`, { mode: 0o644 });
  return secret;
}
const turnKey = turnSecret();
const accounts = new AccountStore(config.accountsFile, jwtSecret);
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
  '.wasm': 'application/wasm',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function keyMatches(given: string, key: string | null): boolean {
  if (!key) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerIs(req: http.IncomingMessage, key: string | null): boolean {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') && keyMatches(header.slice(7), key);
}

function cookie(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

function currentUser(req: http.IncomingMessage): PublicUser | null {
  return accounts.userForSession(cookie(req, SESSION_COOKIE));
}

function setSession(req: http.IncomingMessage, res: http.ServerResponse, userId: string | null): void {
  // Behind a proxy that ends TLS, the proxy says whether the browser used https.
  const https = req.headers['x-forwarded-proto'] === 'https' || 'encrypted' in req.socket;
  const value = userId ? encodeURIComponent(accounts.sessionFor(userId)) : '';
  const maxAge = userId ? SESSION_TTL_SEC : 0;
  res.setHeader(
    'set-cookie',
    `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${https ? '; Secure' : ''}`,
  );
}

/** Refuses cross-site requests that change state, since the session rides on a cookie. */
function sameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0]!.trim();
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Members are signed-in users, or scripts holding API_KEY. */
function isMember(req: http.IncomingMessage): boolean {
  return Boolean(currentUser(req)) || bearerIs(req, config.apiKey);
}

/** Admins are signed-in admins, or scripts holding ADMIN_API_KEY. */
function isAdmin(req: http.IncomingMessage): boolean {
  return currentUser(req)?.role === 'admin' || bearerIs(req, config.adminApiKey);
}

/**
 * TURN credentials for one browser, valid TURN_TTL_SEC: the TURN REST API scheme coturn checks
 * with use-auth-secret. The username carries the expiry; the password is its HMAC under the
 * secret both servers share, so no long-lived password ever reaches a browser.
 */
function turnServers(): unknown[] {
  if (!config.turn) return [];
  const expires = Math.floor(Date.now() / 1000) + config.turn.ttlSec;
  const username = `${expires}:mirror`;
  const credential = createHmac('sha1', turnKey).update(username).digest('base64');
  return [{ urls: config.turn.urls, username, credential }];
}

/** Meetings a member opened recently; guests may join these even while nobody is in them yet. */
const openedRooms = new Map<string, number>();
const OPEN_FOR_MS = 12 * 3600 * 1000;

function roomOpen(roomId: string): boolean {
  if ((rooms.presence(roomId)?.count ?? 0) > 0) return true;
  const at = openedRooms.get(roomId);
  return at !== undefined && Date.now() - at < OPEN_FOR_MS;
}

function markOpened(roomId: string): void {
  const now = Date.now();
  openedRooms.set(roomId, now);
  if (openedRooms.size > 5000) {
    for (const [id, at] of openedRooms) if (now - at > OPEN_FOR_MS) openedRooms.delete(id);
  }
}

/** Sign-in, invites, and the signed-in user's own account. Returns false for other paths. */
async function handleAuth(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /auth/me') {
    sendJson(res, 200, {
      user: currentUser(req),
      setupNeeded: accounts.setupNeeded,
      setupNeedsKey: accounts.setupNeeded && Boolean(config.adminApiKey),
    });
    return true;
  }
  const invite = /^\/auth\/invites\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname);
  if (req.method === 'GET' && invite) {
    const found = accounts.describeInvite(invite[1]!);
    if (found) sendJson(res, 200, found);
    else sendJson(res, 410, { error: 'This invite link has expired or was already used. Ask your admin for a new one.' });
    return true;
  }
  if (!url.pathname.startsWith('/auth/')) return false;
  if (!sameOrigin(req)) {
    sendJson(res, 403, { error: 'cross-site request refused' });
    return true;
  }
  try {
    if (route === 'POST /auth/setup') {
      const body = await readJson(req);
      // On a server with ADMIN_API_KEY, the first account needs it, so a stranger who finds a
      // fresh deployment first cannot make themselves its admin.
      if (config.adminApiKey && !keyMatches(String(body.setupKey ?? ''), config.adminApiKey)) {
        throw new AccountError('That setup key is wrong. It is the ADMIN_API_KEY this server was started with.', 401);
      }
      const user = await accounts.setup(body as { email: unknown; name: unknown; password: unknown });
      console.log(`[signaling] admin account created for ${user.email}`);
      setSession(req, res, user.id);
      sendJson(res, 200, { user });
      return true;
    }
    if (route === 'POST /auth/login') {
      const body = await readJson(req);
      const user = await accounts.login(body.email, body.password);
      setSession(req, res, user.id);
      sendJson(res, 200, { user });
      return true;
    }
    if (route === 'POST /auth/logout') {
      setSession(req, res, null);
      sendJson(res, 200, { ok: true });
      return true;
    }
    const accept = /^\/auth\/invites\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname);
    if (req.method === 'POST' && accept) {
      const body = await readJson(req);
      const user = await accounts.acceptInvite(accept[1]!, body as { email: unknown; name: unknown; password: unknown });
      console.log(`[signaling] ${user.email} accepted an invite as ${user.role}`);
      setSession(req, res, user.id);
      sendJson(res, 200, { user });
      return true;
    }
    const me = currentUser(req);
    if (!me) {
      sendJson(res, 401, { error: 'Sign in first.' });
      return true;
    }
    if (route === 'PATCH /auth/me') {
      const body = await readJson(req);
      sendJson(res, 200, { user: await accounts.rename(me.id, body.name) });
      return true;
    }
    if (route === 'POST /auth/password') {
      const body = await readJson(req);
      await accounts.changePassword(me.id, body.current, body.next);
      // Other sessions are now invalid; this one gets a fresh cookie.
      setSession(req, res, me.id);
      sendJson(res, 200, { ok: true });
      return true;
    }
    sendJson(res, 404, { error: 'not found' });
    return true;
  } catch (err) {
    if (err instanceof AccountError) sendJson(res, err.status, { error: err.message });
    else throw err;
    return true;
  }
}

/** Past recordings, for members who were in them and for admins. Returns false for other paths. */
async function handleRecordings(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/api/recordings' && !url.pathname.startsWith('/api/recordings/')) return false;
  const me = currentUser(req);
  if (!me) {
    sendJson(res, 401, { error: 'Sign in first.' });
    return true;
  }
  const root = config.egress.recordingsDir;
  const parts = url.pathname.split('/').slice(3).map(decodeURIComponent);
  try {
    const ai = settings.resolvedAi();
    if (req.method === 'GET' && parts.length === 0) {
      sendJson(res, 200, { recordings: await listRecordings(root, me), canDelete: me.role === 'admin' });
    } else if (req.method === 'GET' && parts.length === 1) {
      sendJson(res, 200, {
        recording: await recordingDetail(root, parts[0]!, me),
        canDelete: me.role === 'admin',
        ai: { transcribe: Boolean(ai.transcribe), notes: Boolean(ai.notes) },
      });
    } else if (req.method === 'POST' && parts.length === 2 && parts[1] === 'transcribe') {
      if (!sameOrigin(req)) {
        sendJson(res, 403, { error: 'cross-site request refused' });
        return true;
      }
      await requestTranscript(root, parts[0]!, me, { transcribe: Boolean(ai.transcribe), notes: Boolean(ai.notes) });
      console.log(`[signaling] ${me.email} queued transcription for ${parts[0]}`);
      transcribeQueue?.kick();
      sendJson(res, 200, { recording: await recordingDetail(root, parts[0]!, me) });
    } else if ((req.method === 'GET' || req.method === 'HEAD') && parts.length === 3 && parts[1] === 'files') {
      await serveRecordingFile(req, res, root, parts[0]!, parts[2]!, me, url.searchParams.has('download'));
    } else if (req.method === 'DELETE' && parts.length === 1) {
      if (!sameOrigin(req)) {
        sendJson(res, 403, { error: 'cross-site request refused' });
        return true;
      }
      await deleteRecording(root, parts[0]!, me);
      console.log(`[signaling] ${me.email} deleted recording ${parts[0]}`);
      sendJson(res, 200, { ok: true });
    } else {
      sendJson(res, 404, { error: 'not found' });
    }
  } catch (err) {
    if (err instanceof RecordingAccessError) sendJson(res, err.status, { error: err.message });
    else throw err;
  }
  return true;
}

/** Admin-only account management: members and invites. Returns false for other paths. */
async function handleTeam(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/admin/users') && !url.pathname.startsWith('/admin/invites')) return false;
  const me = currentUser(req);
  if (!me || me.role !== 'admin') {
    sendJson(res, me ? 403 : 401, { error: me ? 'Only admins can manage people.' : 'Sign in first.' });
    return true;
  }
  if (req.method !== 'GET' && !sameOrigin(req)) {
    sendJson(res, 403, { error: 'cross-site request refused' });
    return true;
  }
  try {
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /admin/users') {
      sendJson(res, 200, { users: accounts.users(), invites: accounts.invites() });
      return true;
    }
    if (route === 'POST /admin/invites') {
      const body = await readJson(req);
      const { token, invite } = await accounts.createInvite(me.id, body);
      sendJson(res, 200, { invite, path: `/invite/${token}` });
      return true;
    }
    const inviteId = /^\/admin\/invites\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1];
    if (req.method === 'DELETE' && inviteId) {
      await accounts.revokeInvite(inviteId);
      sendJson(res, 200, { ok: true });
      return true;
    }
    const resetId = /^\/admin\/users\/([0-9a-f-]{36})\/reset$/.exec(url.pathname)?.[1];
    if (req.method === 'POST' && resetId) {
      sendJson(res, 200, { path: `/invite/${await accounts.createReset(me.id, resetId)}` });
      return true;
    }
    const userId = /^\/admin\/users\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1];
    if (req.method === 'PATCH' && userId) {
      const body = await readJson(req);
      sendJson(res, 200, { user: await accounts.setRole(me.id, userId, body.role) });
      return true;
    }
    if (req.method === 'DELETE' && userId) {
      await accounts.remove(me.id, userId);
      sendJson(res, 200, { ok: true });
      return true;
    }
    sendJson(res, 404, { error: 'not found' });
    return true;
  } catch (err) {
    if (err instanceof AccountError) sendJson(res, err.status, { error: err.message });
    else throw err;
    return true;
  }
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
  if (url.pathname === '/admin') {
    res.writeHead(302, { location: '/settings#server' }).end();
    return;
  }
  const aliases: Record<string, string> = { '/': '/index.html' };
  // App pages (/settings, /<meeting-code>, /invite/<token>) are routed in the browser; files
  // always have an extension.
  const page = ROOM_NAME.test(url.pathname.slice(1)) || /^\/(invite|recordings)\/[A-Za-z0-9_-]+$/.test(url.pathname);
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

/** CORS for public read-only endpoints used by the browser SDK from another origin. */
function applyCors(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
  if (req.method !== 'GET' && req.method !== 'OPTIONS') return false;
  const publicGet = url.pathname === '/config' || url.pathname === '/healthz' || /^\/rooms\/[^/]+$/.test(url.pathname);
  if (!publicGet || config.corsOrigins.length === 0) return false;
  const origin = req.headers.origin?.replace(/\/+$/, '');
  if (!origin) return false;
  const wildcard = config.corsOrigins.includes('*');
  if (!wildcard && !config.corsOrigins.includes(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', wildcard ? '*' : origin);
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Max-Age': '600',
    });
    res.end();
    return true;
  }
  return false;
}

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (applyCors(req, res, url)) return;
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const live = pool.workers.filter((w) => w.alive).length;
      sendJson(res, live > 0 ? 200 : 503, { ok: live > 0, workers: live });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/config') {
      res.setHeader('cache-control', 'no-store'); // TURN credentials expire
      sendJson(res, 200, { iceServers: [...config.iceServers, ...turnServers()] });
      return;
    }
    if (await handleAuth(req, res, url)) return;
    if (await handleTeam(req, res, url)) return;
    if (await handleRecordings(req, res, url)) return;
    // Anyone with a meeting link may see who is there, as on the pre-join screen.
    const presence = /^\/rooms\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && presence) {
      const roomId = decodeURIComponent(presence[1]!);
      if (!ROOM_NAME.test(roomId)) return sendJson(res, 400, { error: 'room must match [A-Za-z0-9_-]{1,48}' });
      return sendJson(res, 200, {
        ...(rooms.presence(roomId) ?? { count: 0, names: [], recording: false }),
        open: roomOpen(roomId),
      });
    }
    if (req.method === 'POST' && url.pathname === '/tokens') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' });
      const body = await readJson(req);
      const room = String(body.room ?? '');
      if (!ROOM_NAME.test(room)) {
        return sendJson(res, 400, { error: 'room must match [A-Za-z0-9_-]{1,48}' });
      }
      const user = currentUser(req);
      const machine = !user && bearerIs(req, config.apiKey);
      // Members start meetings; guests join by link once a member has opened the meeting.
      if (!user && !machine && !roomOpen(room)) {
        return sendJson(res, 403, {
          code: 'not_started',
          error: 'This meeting hasn’t started yet. You can join as soon as someone from the team opens it.',
        });
      }
      if (user || machine) markOpened(room);
      const identity = user ? user.id : machine ? String(body.identity ?? '').slice(0, 128) : `guest-${randomUUID()}`;
      if (!identity) return sendJson(res, 400, { error: 'identity is required' });
      const name = String(body.name ?? '').trim().slice(0, 64) || user?.name || identity;
      const ttl = Math.min(Math.max(Number(body.ttlSec) || 3600, 60), 24 * 3600);
      const token = signToken(
        {
          sub: identity,
          name,
          room,
          canPublish: machine ? body.canPublish !== false : true,
          canSubscribe: machine ? body.canSubscribe !== false : true,
          ...(user || machine ? {} : { guest: true }),
        },
        jwtSecret,
        ttl,
      );
      return sendJson(res, 200, { token, guest: !user && !machine });
    }
    if (req.method === 'GET' && url.pathname === '/stats') {
      if (!isMember(req)) return sendJson(res, 401, { error: 'Sign in first.' });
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
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Only admins can change server settings.' });
      if (req.method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' });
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
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Only admins can change server settings.' });
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' });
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
          claims = verifyToken(String(msg.token), jwtSecret);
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
    } else if (msg.type === 'screen') {
      await rooms.setScreen(participantId, msg.on === true);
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
    console.log(`[signaling] JWT_SECRET is not set; signing with the generated secret in ${config.secretFile}`);
  }
  await accounts.load();
  if (accounts.setupNeeded) {
    console.warn(
      '[signaling] no accounts yet: open the site to create the admin account' +
        (config.adminApiKey ? ' (it asks for ADMIN_API_KEY)' : '; set ADMIN_API_KEY first if the site is public'),
    );
  } else {
    console.log(`[signaling] ${accounts.users().length} account(s)`);
  }
  if (config.turn) console.log(`[signaling] TURN relay: ${config.turn.urls.join(', ')}`);
  else console.log('[signaling] TURN_SECRET is not set; no TURN relay (networks that block UDP cannot join)');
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
