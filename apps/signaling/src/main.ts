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
import { CalendarSync, CalendarSyncError, PROVIDERS, type Provider } from './calendar-sync.ts';
import { loadConfig } from './config.ts';
import { sendAccountEmail, sendMeetingEmail, sendTestEmail, type AccountLink, type Recipient } from './mailer.ts';
import {
  addToCalendarLinks,
  describeRecurrence,
  involves,
  meetingLink,
  MeetingError,
  MeetingStore,
  occurrenceStarts,
  toIcs,
  type Meeting,
  type Response as MeetingResponse,
} from './meetings.ts';
import { ROOM_NAME, signToken, verifyToken } from './jwt.ts';
import { ReplyReader, testMailbox } from './replies.ts';
import { JoinError, RoomManager } from './rooms.ts';
import {
  deleteRecording,
  listRecordings,
  recordingDetail,
  RecordingAccessError,
  requestTranscript,
  serveRecordingFile,
} from './recordings.ts';
import { emailFromEnv, SettingsStore, type SettingsPatch } from './settings.ts';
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
const meetings = new MeetingStore(config.meetingsFile);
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
  // A mailer from the environment, until an admin saves something else in Settings > Server.
  email: emailFromEnv(),
});
const calendarSync = new CalendarSync(config.calendarSyncFile, jwtSecret, () => settings.get().calendarApps);
// Calendar apps' accept and decline replies, read from the reply mailbox when one is set up.
const replyReader = new ReplyReader(
  () => settings.get().email?.replies ?? null,
  async (reply, from) => {
    // A reply must come from the address it answers for.
    if (from !== reply.attendee) {
      console.warn(`[replies] ignored a reply for ${reply.attendee} sent from ${from || 'no address'}`);
      return false;
    }
    const m = await meetings.respondByEmail(reply.meetingId, reply.attendee, reply.response);
    if (m) console.log(`[replies] ${reply.attendee} answered ${reply.response} to "${m.title}"`);
    return Boolean(m);
  },
);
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
  // A scheduled meeting is open to guests from shortly before it starts.
  if (meetings.scheduledNow(roomId)) return true;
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
      await meetings.linkAccount(user);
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
      // Meetings this address was invited to before it had an account now show up for it.
      await meetings.linkAccount(user);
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

/** This server's public address, for links in emails, feeds, and calendar files. */
function publicOrigin(req: http.IncomingMessage): string {
  if (config.publicUrl) return config.publicUrl;
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim() || ('encrypted' in req.socket ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0]!.trim();
  return `${proto}://${host}`;
}

function hostName(origin: string): string {
  return new URL(origin).hostname;
}

/** The signature on an invitee's answer link: proves the link was sent to that address. */
function answerSignature(meetingId: string, email: string): string {
  return createHmac('sha256', jwtSecret).update(`answer:${meetingId}:${email}`).digest('base64url').slice(0, 32);
}

function answerLink(origin: string, meetingId: string, email: string): string {
  return `${origin}/answer/${meetingId}/${Buffer.from(email).toString('base64url')}/${answerSignature(meetingId, email)}`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

const ANSWER_LABEL: Record<string, string> = { accepted: 'Yes, going', tentative: 'Maybe', declined: 'Not going' };

/** A small standalone page: guests answer without an account, so it does not load the app. */
function answerPage(res: http.ServerResponse, status: number, title: string, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)} · Mirror</title><link rel="icon" href="/favicon.svg">
<style>:root{color-scheme:light dark;--bg:#f7f7f8;--card:#fff;--text:#19191c;--muted:#5b5b65;--border:#e3e3e8;--accent:#5e6ad2}@media (prefers-color-scheme:dark){:root{--bg:#111113;--card:#1b1b1f;--text:#ececf0;--muted:#a0a0aa;--border:#2c2c33}}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;box-sizing:border-box;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}
main{width:100%;max-width:440px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:24px;box-sizing:border-box}
h1{margin:0 0 4px;font-size:20px}p{margin:0 0 16px;color:var(--muted)}form{display:flex;flex-wrap:wrap;gap:8px}
button{font:inherit;padding:9px 16px;border-radius:9px;border:1px solid var(--border);background:var(--card);color:var(--text);cursor:pointer}
button[aria-pressed=true]{background:var(--accent);border-color:var(--accent);color:#fff}a{color:var(--accent)}</style></head><body><main>${body}</main></body></html>`);
}

/**
 * The answer link in an invitation: GET shows the choice, and only the POST from that page
 * records it, so mail scanners that open links do not answer for people.
 */
async function handleAnswer(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  const match = /^\/answer\/([0-9a-f-]{36})\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]{32})$/.exec(url.pathname);
  if (!match) return false;
  const [, id, encoded, sig] = match as unknown as [string, string, string, string];
  const email = Buffer.from(encoded, 'base64url').toString('utf8').toLowerCase();
  const expected = Buffer.from(answerSignature(id, email));
  const given = Buffer.from(sig);
  const m = meetings.get(id);
  const invitee = m?.invitees.find((i) => i.email === email);
  if (expected.length !== given.length || !timingSafeEqual(expected, given) || !m || !invitee) {
    answerPage(res, 404, 'Link not valid', '<h1>This link does not work</h1><p>It may be from an invitation you were removed from.</p>');
    return true;
  }
  const origin = publicOrigin(req);
  const when = new Intl.DateTimeFormat('en-GB', { timeZone: m.timeZone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(m.startsAt);
  const head = `<h1>${escapeHtml(m.title)}</h1><p>${escapeHtml([describeRecurrence(m), when].filter(Boolean).join(', from '))}<br>Organized by ${escapeHtml(m.organizerName || m.organizerEmail)}</p>`;
  if (m.cancelled) {
    answerPage(res, 200, m.title, `${head}<p>This meeting was cancelled.</p>`);
    return true;
  }
  let current = invitee.response;
  let note = '';
  if (req.method === 'POST') {
    const form = new URLSearchParams(await readBody(req, 1024));
    const answer = form.get('r') ?? '';
    if (!ANSWER_LABEL[answer]) {
      answerPage(res, 400, m.title, `${head}<p>Choose an answer.</p>`);
      return true;
    }
    await meetings.respondByEmail(m.id, email, answer as MeetingResponse);
    current = answer as MeetingResponse;
    note = `<p><strong>Saved: ${escapeHtml(ANSWER_LABEL[answer]!)}.</strong> ${escapeHtml(m.organizerName || 'The organizer')} can see your answer.</p>`;
    console.log(`[meetings] ${email} answered ${answer} to "${m.title}" from the email link`);
  } else if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return true;
  }
  const picked = url.searchParams.get('r') ?? '';
  const buttons = Object.entries(ANSWER_LABEL)
    .map(([value, label]) => `<button name="r" value="${value}" aria-pressed="${value === current}"${value === picked && req.method === 'GET' ? ' autofocus' : ''}>${label}</button>`)
    .join('');
  answerPage(
    res,
    200,
    m.title,
    `${head}${note || (picked && ANSWER_LABEL[picked] && req.method === 'GET' ? `<p>Confirm your answer:</p>` : '<p>Are you going?</p>')}<form method="post">${buttons}</form><p style="margin:18px 0 0"><a href="${escapeHtml(meetingLink(m, origin))}">Meeting link</a></p>`,
  );
  return true;
}

/** Accounts of everyone in a meeting, for calendar sync. */
function involvedUsers(m: Meeting): Set<string> {
  const ids = new Set<string>([m.organizerId]);
  for (const i of m.invitees) {
    const id = i.userId ?? accounts.findByEmail(i.email)?.id;
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * After a meeting changes: write it into connected calendars, and (when asked) email the people
 * it concerns: new invitees an invitation, the others an update, dropped ones a cancellation.
 */
async function announceMeeting(
  kind: 'create' | 'update' | 'cancel',
  before: Meeting | null,
  after: Meeting,
  origin: string,
  email: boolean,
): Promise<{ emailed: number; emailErrors: string[]; syncErrors: string[] }> {
  const syncErrors = await calendarSync
    .syncMeeting(after, after.cancelled ? new Set() : involvedUsers(after), origin)
    .catch((err: Error) => [err.message]);
  let emailed = 0;
  const emailErrors: string[] = [];
  const smtp = settings.get().email;
  if (email && smtp) {
    const host = hostName(origin);
    const groups: [Parameters<typeof sendMeetingEmail>[1], Meeting, Recipient[]][] = [];
    const now = after.invitees.map((i) => ({ email: i.email, name: i.name }));
    if (kind === 'create') groups.push(['invite', after, now]);
    else if (kind === 'cancel') groups.push(['cancel', after, now]);
    else {
      const had = new Set(before?.invitees.map((i) => i.email) ?? []);
      groups.push(['invite', after, now.filter((r) => !had.has(r.email))]);
      groups.push(['update', after, now.filter((r) => had.has(r.email))]);
      const gone = (before?.invitees ?? []).filter((i) => !after.invitees.some((a) => a.email === i.email));
      if (gone.length) groups.push(['cancel', { ...after, invitees: gone }, gone.map((i) => ({ email: i.email, name: i.name }))]);
    }
    for (const [what, meeting, recipients] of groups) {
      const result = await sendMeetingEmail(smtp, what, meeting, recipients, {
        baseUrl: origin,
        host,
        replyAddress: smtp.replies?.address,
        answerLink: (address) => answerLink(origin, meeting.id, address),
      });
      emailed += result.sent.length;
      for (const f of result.failed) emailErrors.push(`${f.email}: ${f.error}`);
    }
  }
  if (emailErrors.length || syncErrors.length) {
    console.warn(`[meetings] ${after.id}: ${[...emailErrors, ...syncErrors].join('; ')}`);
  }
  return { emailed, emailErrors, syncErrors };
}

function meetingSummary(m: Meeting, me: PublicUser) {
  const mine = m.invitees.find((i) => i.userId === me.id || i.email === me.email);
  return {
    id: m.id,
    code: m.code,
    title: m.title,
    startsAt: m.startsAt,
    durationMin: m.durationMin,
    organizerName: m.organizerName || m.organizerEmail,
    isOrganizer: m.organizerId === me.id,
    invitees: m.invitees.length,
    response: mine?.response ?? null,
    cancelled: m.cancelled,
    /** "Every week on Monday", or "" for a one-off meeting. */
    repeats: describeRecurrence(m),
  };
}

/** One occurrence in a list: like a summary, with startsAt that occurrence's start. */
function occurrenceSummary(m: Meeting, start: number, me: PublicUser) {
  return { ...meetingSummary(m, me), startsAt: start, seriesStartsAt: m.startsAt };
}

function meetingDetail(m: Meeting, me: PublicUser, origin: string) {
  return {
    ...meetingSummary(m, me),
    description: m.description,
    timeZone: m.timeZone,
    organizerEmail: m.organizerEmail,
    inviteeList: m.invitees.map(({ email, name, response }) => ({ email, name, response })),
    link: meetingLink(m, origin),
    addToCalendar: addToCalendarLinks(m, origin),
    canEdit: m.organizerId === me.id || me.role === 'admin',
    recurrence: m.recurrence,
    skipped: m.exdates,
    /** The next occurrence that has not ended, or null when the series is over. */
    nextStart: occurrenceStarts(m, Date.now(), Number.MAX_SAFE_INTEGER)[0] ?? null,
  };
}

/** Scheduling: meetings, people to invite, calendar feeds, and Google/Microsoft connections. */
async function handleMeetings(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  const p = url.pathname;
  // The private feed: its token is the credential, so calendar apps can subscribe without signing in.
  const feed = /^\/calendar\/([A-Za-z0-9_-]{20,64})\.ics$/.exec(p);
  if (feed && req.method === 'GET') {
    const user = accounts.userForCalendarToken(feed[1]!);
    if (!user) {
      res.writeHead(404).end('not found');
      return true;
    }
    const origin = publicOrigin(req);
    const list = meetings.forUser(user, Date.now() - 60 * 86_400_000, Date.now() + 400 * 86_400_000);
    res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=300' });
    res.end(toIcs(list, { method: 'PUBLISH', baseUrl: origin, host: hostName(origin), calendarName: 'Mirror meetings' }));
    return true;
  }
  const oauth = /^\/oauth\/(google|microsoft)\/(start|callback)$/.exec(p);
  if (!p.startsWith('/api/meetings') && !p.startsWith('/api/people') && !p.startsWith('/api/calendar') && !oauth) return false;

  const me = currentUser(req);
  if (oauth && oauth[2] === 'callback') {
    const provider = oauth[1] as Provider;
    const back = (q: string) => res.writeHead(302, { location: `/settings?${q}#calendar` }).end();
    if (url.searchParams.get('error')) return back(`calendar_error=${encodeURIComponent(url.searchParams.get('error_description') ?? url.searchParams.get('error')!)}`), true;
    try {
      const redirect = `${publicOrigin(req)}/oauth/${provider}/callback`;
      const userId = await calendarSync.complete(provider, url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? '', redirect);
      // Put the meetings this person already has into the calendar they just connected.
      const user = accounts.findById(userId);
      if (user) {
        const origin = publicOrigin(req);
        void (async () => {
          for (const m of meetings.forUser(user, Date.now(), Date.now() + 400 * 86_400_000)) {
            if (!m.cancelled) await calendarSync.syncMeeting(m, involvedUsers(m), origin).catch(() => undefined);
          }
        })();
      }
      return back(`calendar_connected=${provider}`), true;
    } catch (err) {
      return back(`calendar_error=${encodeURIComponent((err as Error).message)}`), true;
    }
  }
  if (!me) {
    if (oauth) res.writeHead(302, { location: `/signin?next=${encodeURIComponent('/settings#calendar')}` }).end();
    else sendJson(res, 401, { error: 'Sign in first.' });
    return true;
  }
  if (req.method !== 'GET' && !sameOrigin(req)) {
    sendJson(res, 403, { error: 'cross-site request refused' });
    return true;
  }
  const origin = publicOrigin(req);
  try {
    if (oauth) {
      const provider = oauth[1] as Provider;
      res.writeHead(302, { location: calendarSync.authorizeUrl(provider, me.id, `${origin}/oauth/${provider}/callback`) }).end();
      return true;
    }
    if (req.method === 'GET' && p === '/api/people') {
      // Teammates to invite: names and emails only.
      sendJson(res, 200, { people: accounts.users().map(({ name, email }) => ({ name, email })) });
      return true;
    }
    if (req.method === 'GET' && p === '/api/calendar') {
      const token = await accounts.calendarToken(me.id);
      sendJson(res, 200, {
        feedUrl: `${origin}/calendar/${token}.ics`,
        providers: calendarSync.status(me.id),
        emailEnabled: Boolean(settings.get().email),
      });
      return true;
    }
    if (req.method === 'POST' && p === '/api/calendar/feed/reset') {
      const token = await accounts.resetCalendarToken(me.id);
      sendJson(res, 200, { feedUrl: `${origin}/calendar/${token}.ics` });
      return true;
    }
    const disconnect = /^\/api\/calendar\/(google|microsoft)$/.exec(p);
    if (req.method === 'DELETE' && disconnect) {
      await calendarSync.disconnect(me.id, disconnect[1] as Provider);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (req.method === 'GET' && p === '/api/calendar/busy') {
      const from = Number(url.searchParams.get('from')) || Date.now();
      const to = Math.min(Number(url.searchParams.get('to')) || from + 86_400_000, from + 31 * 86_400_000);
      const emails = (url.searchParams.get('emails') ?? me.email).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean).slice(0, 50);
      const out: Record<string, { name: string; busy: { start: number; end: number; title?: string }[] | null }> = {};
      for (const email of emails) {
        const user = accounts.findByEmail(email);
        if (!user) {
          out[email] = { name: '', busy: null }; // not a member: their calendar is unknown
          continue;
        }
        const external = await calendarSync.busy(user.id, from, to);
        // Mirror meetings count as busy whether or not a calendar is connected.
        const own = meetings
          .occurrencesForUser(user, from, to)
          .filter((o) => !o.meeting.cancelled)
          .map((o) => ({ start: o.start, end: o.end, ...(user.id === me.id ? { title: o.meeting.title } : {}) }));
        out[email] = { name: user.name, busy: [...(external ?? []), ...own].sort((a, b) => a.start - b.start) };
      }
      sendJson(res, 200, { busy: out });
      return true;
    }
    if (req.method === 'GET' && p === '/api/meetings') {
      const from = Number(url.searchParams.get('from')) || Date.now() - 86_400_000;
      const to = Math.min(Number(url.searchParams.get('to')) || from + 60 * 86_400_000, from + 400 * 86_400_000);
      // One entry per occurrence: a weekly meeting appears every week.
      sendJson(res, 200, {
        meetings: meetings.occurrencesForUser(me, from, to).map((o) => occurrenceSummary(o.meeting, o.start, me)),
      });
      return true;
    }
    if (req.method === 'POST' && p === '/api/meetings') {
      const body = await readJson(req);
      const m = await meetings.create(me, body, (email) => accounts.findByEmail(email));
      const sent = await announceMeeting('create', null, m, origin, body.notify !== false);
      console.log(`[meetings] ${me.email} scheduled "${m.title}" (${m.invitees.length} invited)`);
      sendJson(res, 200, { meeting: meetingDetail(m, me, origin), ...sent });
      return true;
    }
    const one = /^\/api\/meetings\/([0-9a-f-]{36})(\/ics|\/respond|\/skip)?$/.exec(p);
    if (!one) {
      sendJson(res, 404, { error: 'not found' });
      return true;
    }
    const m = meetings.get(one[1]!);
    if (!m || (!involves(m, me) && me.role !== 'admin')) throw new MeetingError('No such meeting.', 404);
    if (req.method === 'GET' && !one[2]) {
      sendJson(res, 200, { meeting: meetingDetail(m, me, origin) });
    } else if (req.method === 'GET' && one[2] === '/ics') {
      const safe = m.title.replace(/[^\w -]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'meeting';
      res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': `attachment; filename="${safe}.ics"` });
      res.end(toIcs([m], { method: 'PUBLISH', baseUrl: origin, host: hostName(origin) }));
    } else if (req.method === 'POST' && one[2] === '/respond') {
      const body = await readJson(req);
      const answer = String(body.response) as MeetingResponse;
      if (!['accepted', 'declined', 'tentative'].includes(answer)) throw new MeetingError('Answer accepted, declined, or tentative.');
      sendJson(res, 200, { meeting: meetingDetail(await meetings.respond(m.id, me, answer), me, origin) });
    } else if (req.method === 'POST' && one[2] === '/skip') {
      // Calls off one date of a repeating meeting; the rest of the series stays.
      if (m.organizerId !== me.id && me.role !== 'admin') throw new MeetingError('Only the organizer can change this meeting.', 403);
      const body = await readJson(req);
      const { before, after } = await meetings.skip(m.id, Number(body.start));
      const sent = await announceMeeting('update', before, after, origin, body.notify !== false);
      sendJson(res, 200, { meeting: meetingDetail(after, me, origin), ...sent });
    } else if ((req.method === 'PATCH' || req.method === 'DELETE') && !one[2]) {
      if (m.organizerId !== me.id && me.role !== 'admin') throw new MeetingError('Only the organizer can change this meeting.', 403);
      if (req.method === 'DELETE') {
        const notify = url.searchParams.get('notify') !== 'false';
        const after = await meetings.cancel(m.id);
        const sent = await announceMeeting('cancel', m, after, origin, notify);
        sendJson(res, 200, { meeting: meetingDetail(after, me, origin), ...sent });
      } else {
        const body = await readJson(req);
        const { before, after } = await meetings.update(m.id, body, (email) => accounts.findByEmail(email));
        const sent = await announceMeeting('update', before, after, origin, body.notify !== false);
        sendJson(res, 200, { meeting: meetingDetail(after, me, origin), ...sent });
      }
    } else {
      sendJson(res, 404, { error: 'not found' });
    }
  } catch (err) {
    if (err instanceof MeetingError || err instanceof CalendarSyncError || err instanceof AccountError) {
      sendJson(res, err.status, { error: err.message });
    } else throw err;
  }
  return true;
}

/**
 * Emails an invite or reset link, when there is an address to send it to and a mailer set up.
 * A failure is reported back rather than thrown: the link itself was made, and the admin can
 * still copy it, so losing the whole request over a mail server would be the worse answer.
 */
async function emailAccountLink(
  req: http.IncomingMessage,
  to: Recipient | null,
  link: Omit<AccountLink, 'host'>,
): Promise<{ to: string; ok: boolean; error?: string } | null> {
  const email = settings.get().email;
  if (!to || !email) return null;
  try {
    await sendAccountEmail(email, to, { ...link, host: hostName(publicOrigin(req)) });
    console.log(`[signaling] emailed a ${link.kind} link to ${to.email}`);
    return { to: to.email, ok: true };
  } catch (err) {
    console.warn(`[signaling] could not email the ${link.kind} link to ${to.email}: ${(err as Error).message}`);
    return { to: to.email, ok: false, error: (err as Error).message };
  }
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
      const path = `/invite/${token}`;
      const email = await emailAccountLink(
        req,
        invite.email ? { email: invite.email, name: '' } : null,
        { kind: 'invite', by: me.name, url: `${publicOrigin(req)}${path}`, expiresAt: invite.expiresAt, role: invite.role },
      );
      sendJson(res, 200, { invite, path, email });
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
      const reset = await accounts.createReset(me.id, resetId);
      const path = `/invite/${reset.token}`;
      const user = accounts.findById(resetId);
      const email = await emailAccountLink(
        req,
        user ? { email: user.email, name: user.name } : null,
        { kind: 'reset', by: me.name, url: `${publicOrigin(req)}${path}`, expiresAt: reset.expiresAt, role: user?.role ?? 'member' },
      );
      sendJson(res, 200, { path, email });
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
      await calendarSync.forgetUser(userId);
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

async function readBody(req: http.IncomingMessage, limit = 64 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse((await readBody(req)) || '{}');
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
  const page = ROOM_NAME.test(url.pathname.slice(1)) || /^\/(invite|recordings|meetings)\/[A-Za-z0-9_-]+$/.test(url.pathname);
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
    if (await handleMeetings(req, res, url)) return;
    if (await handleAnswer(req, res, url)) return;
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
          email: body.email as SettingsPatch['email'],
          calendarApps: body.calendarApps as SettingsPatch['calendarApps'],
        });
        // Logged without keys.
        console.log(`[signaling] admin updated settings: ${JSON.stringify(settings.public())}`);
        transcribeQueue?.kick();
        return sendJson(res, 200, { settings: settings.public(), status: rooms.summary() });
      }
      res.writeHead(405).end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/admin/email/test') {
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Only admins can change server settings.' });
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' });
      const body = await readJson(req);
      const smtp = settings.get().email;
      const to = String(body.to ?? currentUser(req)?.email ?? '').trim();
      if (!smtp) return sendJson(res, 200, { ok: false, error: 'Email is not set up.' });
      if (!/@/.test(to)) return sendJson(res, 200, { ok: false, error: 'Enter an address to send the test to.' });
      try {
        await sendTestEmail(smtp, to);
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: (err as Error).message });
      }
      if (smtp.replies) {
        try {
          await testMailbox(smtp.replies);
        } catch (err) {
          return sendJson(res, 200, { ok: false, error: `Sent a test message to ${to}, but the reply mailbox did not open: ${(err as Error).message}` });
        }
        void replyReader.check();
        return sendJson(res, 200, { ok: true, detail: `sent a test message to ${to}, and the reply mailbox opens` });
      }
      return sendJson(res, 200, { ok: true, detail: `sent a test message to ${to}` });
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
  await meetings.load();
  await calendarSync.load();
  replyReader.start();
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
