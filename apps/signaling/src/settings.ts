// SPDX-License-Identifier: Apache-2.0
// Admin-editable runtime settings, persisted to a JSON file so they survive restarts.
// The file holds AI provider keys, so it is written readable by the server user only.
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_NOTES_MODELS,
  DEFAULT_TRANSCRIBE_MODELS,
  KEYLESS_PROVIDERS,
  NOTES_PROVIDERS,
  TRANSCRIBE_PROVIDERS,
  type AiSettings,
  type NotesProvider,
  type TranscribeProvider,
} from '@mirror/egress';

import { cleanMailerUrl } from './mail-api.ts';

export interface AiProviderSetting {
  provider: string;
  /** Empty means the provider's default model. */
  model: string;
  apiKey: string;
  /** Optional ISO 639-1 hint for transcription. */
  language: string;
  /** Server address for a self-hosted provider; empty otherwise. */
  baseUrl?: string;
}

/** Outgoing mail for meeting invitations. */
export interface EmailSetting {
  /** How a message leaves: an SMTP server, or a Postal mailer's HTTP API. */
  transport: 'smtp' | 'api';
  /** The SMTP server. Kept, but unused, while the transport is "api". */
  host: string;
  port: number;
  /** "tls" connects encrypted (usually 465), "starttls" upgrades (usually 587), "none" never encrypts. */
  security: 'tls' | 'starttls' | 'none';
  username: string;
  password: string;
  /** The mailer's address, e.g. "https://mailer.example.com". Only read when transport is "api". */
  apiUrl: string;
  /** That mail server's API key. Only read when transport is "api". */
  apiKey: string;
  /** The From address, e.g. "Mirror <meetings@example.com>". */
  from: string;
  /**
   * A mailbox Mirror reads over IMAP for accept and decline replies from calendar apps. When set,
   * invitations name it as the organizer's address (with the organizer's name). Null: replies
   * go to the organizer personally and Mirror does not see them.
   */
  replies: ReplyMailbox | null;
}

export interface ReplyMailbox {
  /** The address replies are sent to, e.g. meetings-replies@example.com. */
  address: string;
  host: string;
  port: number;
  /** "tls" connects encrypted (usually 993), "starttls" upgrades (usually 143). */
  security: 'tls' | 'starttls';
  username: string;
  password: string;
}

/** An OAuth app registered with Google or Microsoft, for calendar sync. */
export interface CalendarAppSetting {
  clientId: string;
  clientSecret: string;
}

export interface Settings {
  /** Whether participants may start recording. Recordings already running are not stopped. */
  recordingEnabled: boolean;
  /** Null turns the step off. Notes need transcription. */
  ai: { transcribe: AiProviderSetting | null; notes: AiProviderSetting | null };
  /** Null: no email is sent. */
  email: EmailSetting | null;
  calendarApps: { google: CalendarAppSetting | null; microsoft: CalendarAppSetting | null };
}

/** What browsers see: everything except the keys. */
export interface PublicSettings {
  recordingEnabled: boolean;
  ai: {
    transcribe: (Omit<AiProviderSetting, 'apiKey'> & { hasKey: boolean; hasPassword: boolean }) | null;
    notes: (Omit<AiProviderSetting, 'apiKey'> & { hasKey: boolean; hasPassword: boolean }) | null;
  };
  email:
    | (Omit<EmailSetting, 'password' | 'apiKey' | 'replies'> & {
        hasPassword: boolean;
        hasApiKey: boolean;
        replies: (Omit<ReplyMailbox, 'password'> & { hasPassword: boolean }) | null;
      })
    | null;
  calendarApps: {
    google: { clientId: string; hasSecret: boolean } | null;
    microsoft: { clientId: string; hasSecret: boolean } | null;
  };
}

/** A partial change. For a provider: null turns it off; apiKey left out keeps the saved key. */
export interface SettingsPatch {
  recordingEnabled?: boolean;
  ai?: {
    transcribe?: Partial<AiProviderSetting> | null;
    notes?: Partial<AiProviderSetting> | null;
  };
  /** Null turns email off; a password left out keeps the saved one. */
  email?: (Partial<Omit<EmailSetting, 'replies'>> & { replies?: Partial<ReplyMailbox> | null }) | null;
  /** Per provider: null removes it; a secret left out keeps the saved one. */
  calendarApps?: { google?: Partial<CalendarAppSetting> | null; microsoft?: Partial<CalendarAppSetting> | null };
}

function cleanReplies(next: Partial<ReplyMailbox>, saved: ReplyMailbox | null): ReplyMailbox {
  const address = String(next.address ?? saved?.address ?? '').trim().toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) throw new Error('Enter the reply address, such as meeting-replies@example.com.');
  const host = String(next.host ?? saved?.host ?? '').trim();
  if (!/^[A-Za-z0-9.-]+$/.test(host)) throw new Error('Enter the IMAP server, such as imap.example.com.');
  const security = (next.security ?? saved?.security ?? 'tls') as ReplyMailbox['security'];
  if (!['tls', 'starttls'].includes(security)) throw new Error('IMAP security must be tls or starttls.');
  const port = Number(next.port ?? saved?.port ?? (security === 'tls' ? 993 : 143));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The IMAP port must be a number from 1 to 65535.');
  const username = String(next.username ?? saved?.username ?? address).trim();
  const samePlace = saved && saved.host === host && saved.username === username;
  const password = next.password !== undefined ? String(next.password) : samePlace ? saved.password : '';
  if (!password) throw new Error('Enter the password of the reply mailbox.');
  return { address, host, port, security, username, password };
}

type EmailPatch = Partial<Omit<EmailSetting, 'replies'>> & { replies?: Partial<ReplyMailbox> | null };

/** The SMTP half. Checked only when that is the transport; otherwise what was saved is carried over. */
function cleanSmtp(next: EmailPatch, saved: EmailSetting | null) {
  const host = String(next.host ?? saved?.host ?? '').trim();
  if (!/^[A-Za-z0-9.-]+$/.test(host)) throw new Error('Enter the mail server, such as smtp.example.com.');
  const security = (next.security ?? saved?.security ?? 'starttls') as EmailSetting['security'];
  if (!['tls', 'starttls', 'none'].includes(security)) throw new Error('Security must be tls, starttls, or none.');
  const port = Number(next.port ?? saved?.port ?? (security === 'tls' ? 465 : 587));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port must be a number from 1 to 65535.');
  const username = String(next.username ?? saved?.username ?? '').trim();
  const samePlace = saved && saved.host === host && saved.username === username;
  const password = next.password !== undefined ? String(next.password) : samePlace ? saved.password : '';
  return { host, port, security, username, password };
}

/** The mailer-API half, the same way round. */
function cleanApi(next: EmailPatch, saved: EmailSetting | null) {
  const apiUrl = cleanMailerUrl(String(next.apiUrl ?? saved?.apiUrl ?? ''));
  if (!apiUrl) throw new Error('Enter the mailer address, such as https://mailer.example.com.');
  // The browser never sees the saved key, so an empty field keeps it for the same mailer.
  const typed = next.apiKey !== undefined ? String(next.apiKey).trim() : '';
  const apiKey = typed || (saved?.apiUrl === apiUrl ? (saved?.apiKey ?? '') : '');
  if (!apiKey) throw new Error('Enter the mailer’s server API key.');
  return { apiUrl, apiKey };
}

function cleanEmail(next: EmailPatch, saved: EmailSetting | null): EmailSetting {
  const transport = (next.transport ?? saved?.transport ?? 'smtp') as EmailSetting['transport'];
  if (transport !== 'smtp' && transport !== 'api') throw new Error('Send with either an SMTP server or a mailer API.');
  const from = String(next.from ?? saved?.from ?? '').trim();
  if (!/@/.test(from)) throw new Error('Enter the From address, such as Mirror <meetings@example.com>.');
  const replies =
    next.replies === undefined
      ? (saved?.replies ?? null)
      : next.replies === null
        ? null
        : cleanReplies(next.replies, saved?.replies ?? null);
  // Only the chosen transport is checked; the other one's details are kept so switching back
  // does not mean typing them again.
  return {
    transport,
    ...(transport === 'smtp' ? cleanSmtp(next, saved) : savedSmtp(saved)),
    ...(transport === 'api' ? cleanApi(next, saved) : { apiUrl: saved?.apiUrl ?? '', apiKey: saved?.apiKey ?? '' }),
    from,
    replies,
  };
}

/** The SMTP fields as last saved, or empty ones: what a setting sending through the API carries. */
function savedSmtp(saved: EmailSetting | null) {
  return {
    host: saved?.host ?? '',
    port: saved?.port ?? 587,
    security: saved?.security ?? ('starttls' as const),
    username: saved?.username ?? '',
    password: saved?.password ?? '',
  };
}

/**
 * A setting read back from disk, with the fields added since it was written: before the mailer
 * API every saved setting was SMTP, so that is what an older file means.
 */
function normalizeEmail(saved: Partial<EmailSetting>): EmailSetting {
  return {
    transport: saved.transport === 'api' ? 'api' : 'smtp',
    host: saved.host ?? '',
    port: saved.port ?? 587,
    security: saved.security ?? 'starttls',
    username: saved.username ?? '',
    password: saved.password ?? '',
    apiUrl: saved.apiUrl ?? '',
    apiKey: saved.apiKey ?? '',
    from: saved.from ?? '',
    replies: saved.replies ?? null,
  };
}

/**
 * The mailer an operator set in the environment, used until an admin saves something else. This
 * is how an instance the control plane creates can send invitations with nothing to fill in.
 */
export function emailFromEnv(env: NodeJS.ProcessEnv = process.env): EmailSetting | null {
  const apiUrl = cleanMailerUrl(env.SMTP_API_URL ?? '');
  const apiKey = (env.SMTP_API_KEY ?? '').trim();
  const from = (env.SMTP_FROM ?? '').trim();
  if (!apiUrl || !apiKey) {
    if (env.SMTP_API_URL || env.SMTP_API_KEY) {
      console.warn('[signaling] SMTP_API_URL and SMTP_API_KEY are both needed; email stays off.');
    }
    return null;
  }
  if (!/@/.test(from)) {
    console.warn('[signaling] SMTP_FROM must be an address, such as Mirror <meetings@example.com>; email stays off.');
    return null;
  }
  return normalizeEmail({ transport: 'api', apiUrl, apiKey, from });
}

function cleanCalendarApp(name: string, next: Partial<CalendarAppSetting>, saved: CalendarAppSetting | null): CalendarAppSetting {
  const clientId = String(next.clientId ?? saved?.clientId ?? '').trim();
  if (!clientId) throw new Error(`Enter the ${name} client ID.`);
  const clientSecret =
    next.clientSecret !== undefined ? String(next.clientSecret).trim() : saved?.clientId === clientId ? saved.clientSecret : '';
  if (!clientSecret) throw new Error(`Enter the ${name} client secret.`);
  return { clientId, clientSecret };
}

function hide(p: AiProviderSetting | null) {
  if (!p) return null;
  const { apiKey, ...rest } = p;
  let hasPassword = false;
  if (rest.baseUrl) {
    // A password in the address is as secret as a key; the user name may stay.
    const u = new URL(rest.baseUrl);
    hasPassword = Boolean(u.password);
    u.password = '';
    rest.baseUrl = u.toString().replace(/\/$/, '');
  }
  return { ...rest, hasKey: Boolean(apiKey), hasPassword };
}

function cleanBaseUrl(raw: string, saved: string | undefined): string {
  const value = raw.trim();
  if (!value) throw new Error('enter the address of your Whisper server, such as https://whisper.example.com');
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error('the Whisper server address must be a full URL, such as https://whisper.example.com');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('the Whisper server address must start with https://');
  // The browser never sees a saved password, so an address with the same user and no password keeps it.
  if (saved && u.username && !u.password) {
    const old = new URL(saved);
    if (old.username === u.username && old.host === u.host) u.password = old.password;
  }
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/$/, '');
}

function cleanProvider(
  kind: 'transcription' | 'notes',
  allowed: readonly string[],
  next: Partial<AiProviderSetting>,
  saved: AiProviderSetting | null,
  fallbackKey: (provider: string) => string,
): AiProviderSetting {
  const provider = String(next.provider ?? saved?.provider ?? '');
  if (!allowed.includes(provider)) {
    throw new Error(`${kind} provider must be one of ${allowed.join(', ')}`);
  }
  const sameProvider = saved?.provider === provider;
  const apiKey =
    next.apiKey !== undefined ? String(next.apiKey).trim() : sameProvider ? saved!.apiKey : fallbackKey(provider);
  const keyless = KEYLESS_PROVIDERS.includes(provider);
  if (!apiKey && !keyless) throw new Error(`an API key is required for ${kind} with ${provider}`);
  const baseUrl = keyless
    ? cleanBaseUrl(String(next.baseUrl ?? (sameProvider ? saved!.baseUrl : '') ?? ''), sameProvider ? saved!.baseUrl : undefined)
    : undefined;
  const language = String(next.language ?? (sameProvider ? saved!.language : '') ?? '').trim().toLowerCase();
  if (language && !/^[a-z]{2,3}$/.test(language)) throw new Error('language must be a two-letter code such as "en"');
  return {
    provider,
    model: String(next.model ?? (sameProvider ? saved!.model : '') ?? '').trim(),
    apiKey,
    language,
    ...(baseUrl ? { baseUrl } : {}),
  };
}

export class SettingsStore {
  private file: string;
  private current: Settings;

  constructor(file: string, defaults: Omit<Settings, 'email' | 'calendarApps'> & Partial<Settings>) {
    this.file = file;
    this.current = {
      email: null,
      calendarApps: { google: null, microsoft: null },
      ...structuredClone(defaults),
    };
  }

  /** Loads the saved file; missing file means "use the env defaults". */
  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8')) as Partial<Settings>;
      if (typeof saved.recordingEnabled === 'boolean') this.current.recordingEnabled = saved.recordingEnabled;
      if (saved.ai && typeof saved.ai === 'object') {
        if ('transcribe' in saved.ai) this.current.ai.transcribe = saved.ai.transcribe ?? null;
        if ('notes' in saved.ai) this.current.ai.notes = saved.ai.notes ?? null;
      }
      if ('email' in saved) this.current.email = saved.email ? normalizeEmail(saved.email) : null;
      if (saved.calendarApps && typeof saved.calendarApps === 'object') {
        this.current.calendarApps = {
          google: saved.calendarApps.google ?? null,
          microsoft: saved.calendarApps.microsoft ?? null,
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[signaling] ignoring unreadable settings file ${this.file}: ${(err as Error).message}`);
      }
    }
  }

  get(): Settings {
    return structuredClone(this.current);
  }

  public(): PublicSettings {
    return {
      recordingEnabled: this.current.recordingEnabled,
      ai: { transcribe: hide(this.current.ai.transcribe), notes: hide(this.current.ai.notes) },
      email: this.current.email
        ? (({ password, apiKey, replies, ...rest }) => ({
            ...rest,
            hasPassword: Boolean(password),
            hasApiKey: Boolean(apiKey),
            replies: replies ? (({ password: p, ...r }) => ({ ...r, hasPassword: Boolean(p) }))(replies) : null,
          }))(this.current.email)
        : null,
      calendarApps: {
        google: this.current.calendarApps.google
          ? { clientId: this.current.calendarApps.google.clientId, hasSecret: true }
          : null,
        microsoft: this.current.calendarApps.microsoft
          ? { clientId: this.current.calendarApps.microsoft.clientId, hasSecret: true }
          : null,
      },
    };
  }

  /** Provider settings with default models filled in, as the AI queue uses them. */
  resolvedAi(): AiSettings {
    const { transcribe, notes } = this.current.ai;
    return {
      transcribe: transcribe
        ? {
            provider: transcribe.provider as TranscribeProvider,
            model: transcribe.model || DEFAULT_TRANSCRIBE_MODELS[transcribe.provider as TranscribeProvider],
            apiKey: transcribe.apiKey,
            language: transcribe.language || undefined,
            baseUrl: transcribe.baseUrl || undefined,
          }
        : null,
      // Notes are written from the transcript, so they only run when transcription is on.
      notes:
        transcribe && notes
          ? {
              provider: notes.provider as NotesProvider,
              model: notes.model || DEFAULT_NOTES_MODELS[notes.provider as NotesProvider],
              apiKey: notes.apiKey,
            }
          : null,
    };
  }

  async update(patch: SettingsPatch): Promise<Settings> {
    const next = structuredClone(this.current);
    if (patch.recordingEnabled !== undefined) {
      if (typeof patch.recordingEnabled !== 'boolean') throw new Error('recordingEnabled must be a boolean');
      next.recordingEnabled = patch.recordingEnabled;
    }
    if (patch.ai) {
      if (patch.ai.transcribe !== undefined) {
        next.ai.transcribe =
          patch.ai.transcribe === null
            ? null
            : cleanProvider('transcription', TRANSCRIBE_PROVIDERS, patch.ai.transcribe, this.current.ai.transcribe, () => '');
      }
      if (patch.ai.notes !== undefined) {
        // Notes with the same provider as transcription may reuse its key.
        const transcribeKey = (provider: string) =>
          next.ai.transcribe?.provider === provider ? next.ai.transcribe.apiKey : '';
        next.ai.notes =
          patch.ai.notes === null
            ? null
            : cleanProvider('notes', NOTES_PROVIDERS, patch.ai.notes, this.current.ai.notes, transcribeKey);
      }
    }
    if (patch.email !== undefined) {
      next.email = patch.email === null ? null : cleanEmail(patch.email, this.current.email);
    }
    if (patch.calendarApps) {
      for (const [key, name] of [
        ['google', 'Google'],
        ['microsoft', 'Microsoft'],
      ] as const) {
        const change = patch.calendarApps[key];
        if (change === undefined) continue;
        next.calendarApps[key] = change === null ? null : cleanCalendarApp(name, change, this.current.calendarApps[key]);
      }
    }
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
    await chmod(this.file, 0o600).catch(() => undefined);
    this.current = next;
    return this.get();
  }
}
