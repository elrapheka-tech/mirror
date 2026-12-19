// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';
import path from 'node:path';

import type { VideoCodec } from '@mirror/protocol';
import { loadEgressConfig, type EgressConfig } from '@mirror/egress';

export interface SignalingConfig {
  host: string;
  port: number;
  publicDir: string;
  apiKey: string | null;
  /** Guards /admin/*. When null, admin endpoints only answer requests from localhost. */
  adminApiKey: string | null;
  settingsFile: string;
  accountsFile: string;
  meetingsFile: string;
  /** Calendar connections (OAuth tokens) for Google and Microsoft sync. */
  calendarSyncFile: string;
  /** This server's public address for links in emails and calendar files, e.g. https://meet.example.com. Empty: taken from each request. */
  publicUrl: string;
  /** Where a generated signing secret is kept when JWT_SECRET is not set. */
  secretFile: string;
  jwtSecret: string;
  jwtSecretIsDefault: boolean;
  iceServers: unknown[];
  /**
   * TURN relay with time-limited credentials (TURN REST API); null when off. On with TURN_SECRET
   * or TURN_ENABLED. An empty secret means "generated": kept in secretFile, which the relay reads.
   */
  turn: { secret: string; secretFile: string; urls: string[]; ttlSec: number } | null;
  /** Browser origins allowed to read public GET endpoints (/config, /rooms/:id). Empty = no CORS. */
  corsOrigins: string[];

  workerBinary: string;
  workerCount: number;
  pinWorkerCpus: boolean;
  mediaBindIp: string;
  mediaPortBase: number;
  announcedIp: string;
  workerArgs: string[];

  videoCodecs: VideoCodec[];
  roomEmptyTimeoutMs: number;

  capacityMbps: number;
  videoTileKbps: number;
  audioKbps: number;
  avgSpeakers: number;

  recordingEnabled: boolean;
  /** Starting AI settings from the environment. Admin changes in Settings are saved over them. */
  aiDefaults: {
    transcribe: { provider: string; model: string; apiKey: string; language: string; baseUrl: string } | null;
    notes: { provider: string; model: string; apiKey: string; language: string } | null;
  };
  egress: EgressConfig;
}

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const DEV_SECRET = 'dev-only-insecure-secret-change-me';

function num(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new Error(`${key} must be a number, got "${raw}"`);
  return v;
}

function bool(env: NodeJS.ProcessEnv, key: string, def: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

function str(env: NodeJS.ProcessEnv, key: string, def: string): string {
  const raw = env[key];
  return raw === undefined || raw === '' ? def : raw;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SignalingConfig {
  const codecs = str(env, 'VIDEO_CODECS', 'vp9,vp8')
    .split(',')
    .map((c) => c.trim().toLowerCase());
  for (const c of codecs) {
    if (c !== 'vp9' && c !== 'vp8') throw new Error(`VIDEO_CODECS: unsupported codec "${c}"`);
  }
  const iceRaw = str(env, 'ICE_SERVERS', '[]');
  let iceServers: unknown[];
  try {
    iceServers = JSON.parse(iceRaw) as unknown[];
    if (!Array.isArray(iceServers)) throw new Error('not an array');
  } catch {
    throw new Error('ICE_SERVERS must be a JSON array of RTCIceServer objects');
  }

  const workerArgs: string[] = [];
  const tuning: [string, string][] = [
    ['AUDIO_LEVEL_THRESHOLD', '--audio-threshold'],
    ['SURFACE_MS', '--surface-ms'],
    ['MIN_TILE_MS', '--min-tile-ms'],
    ['HANGOVER_MS', '--hangover-ms'],
    ['QUEUE_MS', '--queue-ms'],
    ['PUBLISHER_KBPS', '--publisher-kbps'],
    ['SUBSCRIBER_START_KBPS', '--start-kbps'],
    ['SUBSCRIBER_MAX_KBPS', '--max-kbps'],
    ['PARTICIPANT_TIMEOUT_MS', '--timeout-ms'],
  ];
  for (const [key, flag] of tuning) {
    if (env[key]) workerArgs.push(flag, String(num(env, key, 0)));
  }

  const jwtSecret = str(env, 'JWT_SECRET', DEV_SECRET);
  const announcedIp = str(env, 'ANNOUNCED_IP', '127.0.0.1');
  // A wildcard bind answers 127.0.0.1 from the wrong source address on macOS, so Chrome
  // never sees the ICE replies and the worker then drops the participant.
  const loopback = announcedIp === '127.0.0.1' || announcedIp === '::1';
  return {
    host: str(env, 'SIGNALING_HOST', '0.0.0.0'),
    port: num(env, 'SIGNALING_PORT', 7880),
    publicDir: path.resolve(repoRoot, str(env, 'WEB_PUBLIC_DIR', 'apps/web/public')),
    apiKey: env.API_KEY ? env.API_KEY : null,
    adminApiKey: env.ADMIN_API_KEY ? env.ADMIN_API_KEY : null,
    settingsFile: path.resolve(repoRoot, str(env, 'SETTINGS_FILE', 'data/settings.json')),
    accountsFile: path.resolve(repoRoot, str(env, 'ACCOUNTS_FILE', 'data/accounts.json')),
    meetingsFile: path.resolve(repoRoot, str(env, 'MEETINGS_FILE', 'data/meetings.json')),
    calendarSyncFile: path.resolve(repoRoot, str(env, 'CALENDAR_SYNC_FILE', 'data/calendar-sync.json')),
    publicUrl: str(env, 'PUBLIC_URL', '').replace(/\/+$/, ''),
    secretFile: path.resolve(repoRoot, str(env, 'SECRET_FILE', 'data/secret.key')),
    jwtSecret,
    jwtSecretIsDefault: jwtSecret === DEV_SECRET,
    iceServers,
    turn:
      env.TURN_SECRET || bool(env, 'TURN_ENABLED', false)
      ? {
          secret: env.TURN_SECRET ?? '',
          secretFile: path.resolve(repoRoot, str(env, 'TURN_SECRET_FILE', 'data/turn.secret')),
          // Without TURN_URLS, the relay runs next to Mirror on the announced address.
          urls: (env.TURN_URLS ?? '').trim()
            ? env.TURN_URLS!.split(',').map((u) => u.trim()).filter(Boolean)
            : [`turn:${announcedIp}:3478?transport=udp`, `turn:${announcedIp}:3478?transport=tcp`],
          ttlSec: num(env, 'TURN_TTL_SEC', 12 * 3600),
        }
      : null,
    corsOrigins: str(env, 'CORS_ORIGINS', '')
      .split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean),

    workerBinary: path.resolve(repoRoot, str(env, 'WORKER_BINARY', 'build/native/sfu-worker')),
    workerCount: Math.max(1, num(env, 'WORKER_COUNT', Math.max(1, os.availableParallelism() - 1))),
    pinWorkerCpus: bool(env, 'WORKER_PIN_CPUS', true),
    mediaBindIp: str(env, 'MEDIA_BIND_IP', loopback ? announcedIp : '0.0.0.0'),
    mediaPortBase: num(env, 'MEDIA_PORT_BASE', 40000),
    announcedIp,
    workerArgs,

    videoCodecs: codecs as VideoCodec[],
    roomEmptyTimeoutMs: num(env, 'ROOM_EMPTY_TIMEOUT_SEC', 10) * 1000,

    capacityMbps: num(env, 'CAPACITY_MBPS', 900),
    // Tiles now carry every frame (24 fps), not two thirds of them.
    videoTileKbps: num(env, 'VIDEO_TILE_KBPS', 120),
    audioKbps: num(env, 'AUDIO_KBPS', 40),
    avgSpeakers: num(env, 'AVG_SPEAKERS', 1.5),

    recordingEnabled: bool(env, 'RECORDING_ENABLED', true),
    aiDefaults: {
      transcribe: env.TRANSCRIBE_PROVIDER
        ? {
            provider: env.TRANSCRIBE_PROVIDER.toLowerCase(),
            model: str(env, 'TRANSCRIBE_MODEL', ''),
            apiKey: str(env, 'TRANSCRIBE_API_KEY', ''),
            language: str(env, 'TRANSCRIBE_LANGUAGE', ''),
            baseUrl: str(env, 'TRANSCRIBE_BASE_URL', ''),
          }
        : null,
      notes: env.NOTES_PROVIDER
        ? {
            provider: env.NOTES_PROVIDER.toLowerCase(),
            model: str(env, 'NOTES_MODEL', ''),
            // Same provider as transcription may share its key.
            apiKey: str(env, 'NOTES_API_KEY', env.NOTES_PROVIDER === env.TRANSCRIBE_PROVIDER ? str(env, 'TRANSCRIBE_API_KEY', '') : ''),
            language: '',
          }
        : null,
    },
    egress: loadEgressConfig(env),
  };
}
